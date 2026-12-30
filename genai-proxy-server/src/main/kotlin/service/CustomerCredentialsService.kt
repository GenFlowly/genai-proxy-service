package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.VectorDBConfigStatus
import com.genflowly.models.VectorDBConfigStatusValue
import com.genflowly.models.toProviderString
import com.genflowly.di.AppScope
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.observability.Metrics
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.api.GetToolCredentialStatusListResponse
import com.genflowly.models.api.SealedCredential
import com.genflowly.models.api.StoreToolCredentialsResponse
import com.genflowly.models.api.ToolCredentialStatus
import com.genflowly.providers.EncodingServerClient
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyContext
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SealingKey
import com.genflowly.providers.SealingKeyProvider
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.BUILT_IN_TOOL_TYPES
import com.genflowly.DynamoDBConstants.KEY_SET_ON_WEBSITE
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.KeyAddressList
import com.genflowly.repository.KeyPlace
import com.genflowly.repository.KeySave
import com.genflowly.utils.KeyAddress
import com.genflowly.utils.desktopRunnerId
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import java.util.Base64
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

private val logger = KotlinLogging.logger {}

/** Tries to store a vendor's model among the others' when these change at the same time. */
private const val MODEL_SAVE_ATTEMPTS = 5

/**
 * Customer-owned secret configuration: AI vendor API keys, external tool
 * credentials and vector-DB configs. All values are KMS-encrypted
 * before they reach the repository and never decrypted in the proxy: the
 * retrieval server reads them by customer id (UA-508).
 */
/** WEB_SEARCH settings key: hard per-message web-search limit. Name and the
 * 1..20 bounds must stay in sync with the retrieval-server's tool_executor
 * and the react app's WebSearchToolSettings card. */
private const val MAX_SEARCHES_SETTING = "max_searches_per_turn"

class CustomerCredentialsService(
    private val kmsProvider: KMSProvider,
    private val customerCredentialsRepository: CustomerCredentialsRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val encodingServerClient: EncodingServerClient,
    private val retrievalServerClient: RetrievalServerClient,
    private val vendorAllowlistService: VendorAllowlistService,
    private val appScope: AppScope,
    private val embeddingModelCatalogService: EmbeddingModelCatalogService,
    private val customerEntitlementService: CustomerEntitlementService,
    private val sealingKeys: SealingKeyProvider? = null,
    /**
     * REFUSE_PLAINTEXT_TOOL_CREDENTIALS: a tool key must arrive sealed on the
     * device. Off until `credential_plaintext_received_total` has read zero
     * for 24 h on prod (UA-593); older iOS builds still send plain maps.
     */
    private val refusePlaintextCredentials: Boolean = false,
    /**
     * REFUSE_PLAINTEXT_VENDOR_KEYS: an LLM, embedding or vector-DB key must arrive sealed on
     * the device (UA-635). Off until `key_plaintext_received_total` has read zero for every
     * kind for a week on prod; the Backend Services dashboard charts it per day.
     */
    private val refusePlaintextVendorKeys: Boolean = false,
    /**
     * KEY_ADDRESS_MIGRATION=apply: a connector's key must name the addresses it may be sent to
     * ([KeyAddressMigration]). `connector_key_without_addresses_total` counts those that don't.
     */
    private val requireKeyAddresses: Boolean = false,
    private val keyAddresses: ConnectorKeyAddresses? = null,
    private val accountEmbeddingModel: AccountEmbeddingModelService? = null,
    private val engineVectors: com.genflowly.providers.EngineVectorsClient? = null,
    /** The account's Macs, so a key saved from one is recorded as set on that Mac (UA-634). */
    private val devices: CustomerDeviceRepository? = null,
    /** Resolves a typed vector-DB endpoint's host, which must reach only public addresses (PublicUrls). */
    private val hostResolver: com.genflowly.utils.HostResolver = com.genflowly.utils.HostResolver.SYSTEM,
    /** What the customer's background runs hold back from: a saved key may open it. */
    private val holds: BackgroundRunHolds? = null,
    private val olderItems: OlderItems? = null,
) {

    /**
     * Where a key saved by this caller was set: the Mac's name when the user agent carries a runner
     * id the account registered, else the website. Settings shows it beside the key.
     */
    suspend fun setOnFor(customerId: String, userAgent: String?): String {
        val runnerId = desktopRunnerId(userAgent) ?: return KEY_SET_ON_WEBSITE
        val name = devices?.get(customerId, runnerId)?.device?.name?.trim().orEmpty()
        return name.ifEmpty { KEY_SET_ON_WEBSITE }
    }

    /**
     * An embedding key appeared or changed (UA-637): the account's vectors follow its model, re-embedded by
     * the engine in the background on that key, chats only while the account indexes them (the engine reads the
     * preference itself). Fire-and-forget; a failure only logs, the next change tries again. Where the index embeds,
     * it hears of the key itself, and nothing older is embedded again unless the customer asks ([OlderItems]).
     */
    private fun reembedAsync(customerId: String) {
        val resolver = accountEmbeddingModel ?: return
        val engine = engineVectors ?: return
        if (customerEntitlementService.indexEmbeds) return
        appScope.launch {
            runCatching {
                val model = resolver.resolve(customerId) ?: return@runCatching
                val reply = engine.reembed(customerId, model.id)
                if (!reply.ok) logger.info { "Re-embed for $customerId on ${model.id} not started: ${reply.status}" }
            }.onFailure { logger.warn(it) { "Re-embed after the embedding key change failed for $customerId" } }
        }
    }

    // ─── AI vendor API keys ───────────────────────────────────────────────────

    /**
     * The row of the key [name] as its save left it. Every kind of key is refused here, with the name the sender gave it.
     * @throws com.genflowly.messages.ConflictException KEY_CHANGED_MEANWHILE when another key is stored than the one its sender knew.
     * @throws com.genflowly.messages.InvalidInputException KEY_TYPE_ON_WEBSITE for one that would take the stored key's list away.
     */
    private fun savedRow(saved: KeySave, name: String): Map<String, AttributeValue> = when (saved) {
        is KeySave.Saved -> saved.row
        KeySave.AnotherKey -> conflict(KeyMessage.KEY_CHANGED_MEANWHILE, "name" to name)
        KeySave.Listed -> invalidInput(KeyMessage.KEY_TYPE_ON_WEBSITE)
    }

    /**
     * What a key's row holds. A key [sealed] on the device (UA-635) is stored as it came; one
     * typed into an older client ([apiKey]) is KMS-encrypted here, and counted by [kind] so the
     * owner can see which clients still send one. With [refusePlaintextVendorKeys] on, a plain
     * key is counted and then refused, before anything is encrypted. Exactly one of the two.
     */
    private suspend fun storedKeyValue(
        customerId: String, storedVendor: String, apiKey: String?, sealed: SealedCredential?, kind: String,
    ): String {
        requireInput(sealed == null || apiKey.isNullOrEmpty(), KeyMessage.KEY_SEALED_INVALID, "field" to "apiKey")
        if (sealed != null) return sealedValue(sealed)
        val plain = apiKey?.takeIf { it.isNotBlank() }
        requireInput(plain != null, GeneralMessage.MISSING_PARAMETER, "name" to "apiKey")
        Metrics.count("key_plaintext_received_total", 1.0, "kind" to kind)
        requireInput(!refusePlaintextVendorKeys, KeyMessage.KEY_PLAINTEXT_REFUSED)
        return kmsProvider.encrypt(checkNotNull(plain), KeyContext.customerKey(customerId, storedVendor))
    }

    /**
     * Validates the key against the vendor (one cheap authenticated call via
     * the retrieval-server) and stores it encrypted only when valid. Returns
     * the resulting status either way — invalid keys are never stored, and a
     * refusal carries only its code ([refusalOf]). With [knownSavedAt] a valid
     * key replaces only the one saved then ([StoreToolCredentialsRequest]).
     */
    suspend fun validateAndStoreVendorKey(
        customerId: String,
        vendor: AIVendor,
        apiKey: String?,
        sealed: SealedCredential? = null,
        setOn: String = KEY_SET_ON_WEBSITE,
        knownSavedAt: String? = null,
    ): com.genflowly.models.AIVendorAPIKeyStatus {
        if (vendor.name == com.genflowly.models.EmbeddingVendor.OPENAI.name) olderItems?.noteFamily(customerId)
        val (result, savedAt) = stageAndValidate(customerId, vendor.name, vendor.toProviderString(), apiKey, sealed, "llm", setOn, knownSavedAt)

        return if (result.valid) {
            logger.info { "API Key validated and stored for vendor $vendor" }
            customerEntitlementService.refresh(customerId)
            // An OPENAI chat key doubles as the embedding key, and chat
            // validation (models.list) can pass for a key that cannot embed.
            // Refresh the embedding catalog now so capability — or the lack
            // of it — is known before any embedding picker opens.
            if (vendor.name == com.genflowly.models.EmbeddingVendor.OPENAI.name) {
                embeddingModelCatalogService.probeOnKeyChangeAsync(customerId, com.genflowly.models.EmbeddingVendor.OPENAI)
                reembedAsync(customerId)
            }
            com.genflowly.models.AIVendorAPIKeyStatus(
                aiVendor = vendor,
                isAPIKeyValid = true,
                status = com.genflowly.models.APIKeyStatus.VALID,
                updateSuccessful = true,
                savedAt = savedAt,
            )
        } else {
            logger.warn { "API key for vendor $vendor not saved: ${refusalOf(result).name}" }
            com.genflowly.models.AIVendorAPIKeyStatus(
                aiVendor = vendor,
                isAPIKeyValid = false,
                status = com.genflowly.models.APIKeyStatus.INVALID,
                updateSuccessful = false,
                code = refusalOf(result).name
            )
        }
    }

    /**
     * The key goes in first, under the vendor's staging item (encrypted here,
     * or sealed on the device as it came), and the retrieval server checks it
     * with the vendor by id (UA-507): the proxy never decrypts. A valid key is
     * promoted to the vendor's row; a refused one, or one whose check could
     * not run, is removed again, so nothing ever serves a key the vendor has
     * not taken. A key whose place another save took meanwhile was not checked,
     * unless it is the stored one by now: an app that lost the answer sends the
     * same sealed key again, and the first of the two checks stored it.
     * The verdict, and when the key was saved if it was.
     */
    private suspend fun stageAndValidate(
        customerId: String, storedVendor: String, provider: String, apiKey: String?, sealed: SealedCredential?, kind: String,
        setOn: String, knownSavedAt: String?,
    ): Pair<KeyValidationResult, String?> {
        val encrypted = storedKeyValue(customerId, storedVendor, apiKey, sealed, kind)
        customerCredentialsRepository.saveStagedApiKey(customerId, storedVendor, encrypted)
        val result = try {
            retrievalServerClient.validateStoredKey(provider, customerId = customerId, storedVendor = storedVendor, staged = true)
        } catch (e: Exception) {
            customerCredentialsRepository.deleteStagedApiKey(customerId, storedVendor, encrypted)
            throw e
        }
        suspend fun overtaken(): Pair<KeyValidationResult, String?> {
            val savedAt = customerCredentialsRepository.savedAtOfApiKey(customerId, storedVendor, encrypted)
            return KeyValidationResult(valid = savedAt != null, unavailable = savedAt == null) to savedAt
        }
        if (!result.valid) {
            return if (customerCredentialsRepository.deleteStagedApiKey(customerId, storedVendor, encrypted)) result to null else overtaken()
        }
        val saved = customerCredentialsRepository.promoteStagedApiKey(customerId, storedVendor, encrypted, setOn, knownSavedAt) ?: return overtaken()
        val row = savedRow(saved, storedVendor)
        holds?.forget(customerId)
        return result to KeyPlace.VENDOR.savedAt(row)
    }

    /**
     * Why a key check refused the key, as the code the customer sees: the
     * provider could not be reached, or it rejected the key. The provider's
     * own words never go out or into the log: they can quote the key.
     */
    private fun refusalOf(result: KeyValidationResult): KeyMessage =
        if (result.unavailable) KeyMessage.KEY_VALIDATION_UNAVAILABLE else KeyMessage.KEY_REJECTED

    /**
     * Whether [customerId] has a key stored for [vendor]. Reads the row only:
     * the proxy never decrypts a vendor key; the retrieval server reads it by
     * customer id when a call needs it (UA-508).
     */
    suspend fun hasCustomerApiKey(vendor: AIVendor, customerId: String): Boolean {
        val stored = !customerCredentialsRepository.getCustomerApiKey(vendor.name, customerId).isNullOrBlank()
        if (!stored) logger.info { "No ${vendor.name} key stored for customer $customerId" }
        return stored
    }

    /**
     * Store the customer's selected model + failover priority (1 = primary)
     * for a vendor. Throws ConditionalCheckFailedException when the vendor
     * has no stored key.
     *
     * The model is also mirrored into AIConfigPreferences.preferredModels —
     * the single source of truth for a vendor's default model, shared with
     * the sidebar AI-config widget — so both surfaces read and write the
     * same default.
     */
    suspend fun updateVendorConfig(
        customerId: String,
        vendor: AIVendor,
        model: String,
        priority: Int,
        /** Default reasoning effort for the vendor; null/blank = vendor default. */
        thinkingLevel: String? = null
    ) {
        val normalizedThinking = thinkingLevel?.takeIf { it.isNotBlank() }
        // Read before anything is stored: a request that can't read them leaves all as it was.
        var stored = customerProfileRepository.storedModels(customerId)
        customerCredentialsRepository.updateCustomerVendorConfig(
            customerId = customerId,
            aiVendor = vendor.name,
            selectedModel = model,
            priority = priority,
            thinkingLevel = normalizedThinking
        )
        val config = com.genflowly.models.AIConfig(aiVendor = vendor, model = model, thinkingLevel = normalizedThinking)
        repeat(MODEL_SAVE_ATTEMPTS) {
            if (customerProfileRepository.saveVendorModel(customerId, stored, config)) return
            stored = customerProfileRepository.storedModels(customerId)
        }
        error("The models of $customerId kept changing")
    }

    /**
     * The provider every background task (titles, learning facts, instruction
     * personas) runs on, so their content reaches only the vendor the customer
     * ranked first: the valid key with the lowest priority or, when no key has
     * a priority, the key added first. Null when no valid AI key is stored.
     */
    suspend fun getPrimaryProvider(customerId: String): com.genflowly.models.PrimaryAIProvider? {
        val primary = customerCredentialsRepository.getCustomerVendorItems(customerId).mapNotNull { item ->
            val vendor = item[com.genflowly.DynamoDBConstants.AI_VENDOR_KEY]?.s()
                ?.let { AIVendor.fromStoredNameOrNull(it) }
                ?: return@mapNotNull null
            val encrypted = item["apiKey"]?.s()?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            // Legacy items may lack the validity flag: a stored key counts as valid.
            if (item["isAPIKeyValid"]?.bool() == false) return@mapNotNull null
            StoredAIKey(
                vendor = vendor,
                encryptedKey = encrypted,
                priority = item["priority"]?.n()?.toIntOrNull(),
                createdAt = item["createdAt"]?.s()?.let { runCatching { java.time.Instant.parse(it) }.getOrNull() },
                selectedModel = item["selectedModel"]?.s()
            )
        }.minWithOrNull(
            compareBy<StoredAIKey>(
                { it.priority ?: Int.MAX_VALUE },
                // Legacy rows without createdAt rank after dated ones, then
                // in the stable legacy-vendor order.
                { it.createdAt ?: java.time.Instant.MAX },
                { AIVendor.entries.indexOf(it.vendor).takeIf { i -> i >= 0 } ?: AIVendor.entries.size },
                { it.vendor.name }
            )
        ) ?: return null

        // preferredModels (shared with the AI-config widget) is the source of
        // truth for each vendor's model; the vendor item's selectedModel is a
        // legacy fallback for customers who never saved widget preferences.
        val chatModel = runCatching { customerProfileRepository.getAIConfigPreferences(customerId) }
            .getOrNull()?.preferredModels?.firstOrNull { it.aiVendor == primary.vendor }?.model
            ?: primary.selectedModel
        return com.genflowly.models.PrimaryAIProvider(
            aiVendor = primary.vendor,
            chatModel = chatModel?.takeIf { it.isNotBlank() }
        )
    }

    private data class StoredAIKey(
        val vendor: AIVendor,
        val encryptedKey: String,
        val priority: Int?,
        val createdAt: java.time.Instant?,
        val selectedModel: String?
    )

    suspend fun getAIVendorAPIKeyStatusList(customerId: String): List<com.genflowly.models.AIVendorAPIKeyStatus> {
        val storedKeys = customerCredentialsRepository.getCustomerApiKeys(customerId)
        val storedMap = storedKeys.associateBy { it.aiVendor }

        // Legacy vendors always appear (NOT_SET when keyless); long-tail
        // vendors appear once the customer has stored a key for them.
        val legacy = AIVendor.entries.map { vendor ->
            storedMap[vendor] ?: com.genflowly.models.AIVendorAPIKeyStatus(
                aiVendor = vendor,
                isAPIKeyValid = false,
                status = com.genflowly.models.APIKeyStatus.NOT_SET
            )
        }
        val longTail = storedKeys
            .filter { it.aiVendor !in AIVendor.entries }
            .sortedBy { it.aiVendor.name }
        // Vendors the admin removed from the allowlist disappear from the
        // app entirely — cards, sidebar widget, everything status-driven.
        // Stored keys are kept; the vendor reappears if re-allowed.
        return (legacy + longTail).filter { vendorAllowlistService.isAllowed(it.aiVendor) }
    }

    /** Seeds an INVALID key-status row per vendor for a fresh customer. */
    suspend fun initCustomerApiKeys(customerId: String) {
        AIVendor.entries.forEach { vendor ->
            customerCredentialsRepository.initCustomerApiKey(customerId, vendor.name)
        }
    }

    // ─── Embedding API keys ───────────────────────────────────────────────────
    // Same CustomerVendorApiKeys table, keyed by EmbeddingVendor name. OPENAI
    // shares the text-generation vendor's row (one key for both uses); VOYAGE
    // and HUGGINGFACE get their own rows that the AIVendor-based readers above
    // silently skip. The HUGGINGFACE row's sort key is a contract with the
    // retrieval server, which reads it for Hub tokenizer downloads.

    /**
     * Validates an embedding key against the provider and stores it encrypted
     * only when valid — the embedding twin of [validateAndStoreVendorKey].
     */
    suspend fun validateAndStoreEmbeddingKey(
        customerId: String,
        vendor: com.genflowly.models.EmbeddingVendor,
        apiKey: String?,
        sealed: SealedCredential? = null,
        setOn: String = KEY_SET_ON_WEBSITE,
        knownSavedAt: String? = null,
    ): com.genflowly.models.EmbeddingKeyStatus {
        if (!vendor.embeds) {
            // A Hub token is not an inference key — there is no provider call
            // to validate it against, and nothing to probe. Store as-is.
            val encrypted = storedKeyValue(customerId, vendor.name, apiKey, sealed, "token")
            val row = savedRow(customerCredentialsRepository.saveCustomerApiKey(customerId, vendor.name, encrypted, setOn, knownSavedAt), vendor.name)
            logger.info { "Stored $vendor token without provider validation" }
            customerEntitlementService.refresh(customerId)
            return com.genflowly.models.EmbeddingKeyStatus(
                vendor = vendor,
                isAPIKeyValid = true,
                status = com.genflowly.models.APIKeyStatus.VALID,
                updateSuccessful = true,
                savedAt = KeyPlace.VENDOR.savedAt(row),
            )
        }
        olderItems?.noteFamily(customerId)
        val (result, savedAt) = stageAndValidate(customerId, vendor.name, vendor.toProviderString(), apiKey, sealed, "embedding", setOn, knownSavedAt)

        return if (result.valid) {
            logger.info { "Embedding API key validated and stored for vendor $vendor" }
            customerEntitlementService.refresh(customerId)
            // Discover which models THIS key can actually embed, so the model
            // picker is accurate by the time the customer opens it.
            embeddingModelCatalogService.probeOnKeyChangeAsync(customerId, vendor)
            reembedAsync(customerId)
            com.genflowly.models.EmbeddingKeyStatus(
                vendor = vendor,
                isAPIKeyValid = true,
                status = com.genflowly.models.APIKeyStatus.VALID,
                updateSuccessful = true,
                savedAt = savedAt,
            )
        } else {
            logger.warn { "Embedding key for vendor $vendor not saved: ${refusalOf(result).name}" }
            com.genflowly.models.EmbeddingKeyStatus(
                vendor = vendor,
                isAPIKeyValid = false,
                status = com.genflowly.models.APIKeyStatus.INVALID,
                updateSuccessful = false,
                code = refusalOf(result).name
            )
        }
    }

    /**
     * Embedding models the customer can pick as their default, per provider.
     * Only providers with a stored API key that can actually embed are listed
     * — no key, no models; a key the vendor rejects for embeddings hides the
     * provider exactly as if no key were set.
     */
    suspend fun getEmbeddingModels(customerId: String): List<com.genflowly.models.EmbeddingVendorModels> {
        // The stored ciphertext only tells the catalog which key it probed; the proxy never decrypts it (UA-508).
        val keysByVendor = com.genflowly.models.EmbeddingVendor.entries.filter { it.embeds }.mapNotNull { vendor ->
            customerCredentialsRepository.getCustomerApiKey(vendor.name, customerId)
                ?.takeIf { it.isNotBlank() }?.let { vendor to it }
        }.toMap()
        if (keysByVendor.isEmpty()) return emptyList()

        // Serve the probed list — only models this key actually embeds — never
        // the raw LiteLLM catalog (which lists models the encoder rejects, e.g.
        // voyage-multimodal-*). Undetermined (probe infra down, no cache)
        // surfaces as an empty list rather than reintroducing unvalidated
        // options.
        return keysByVendor.mapNotNull { (vendor, key) ->
            when (val catalog = embeddingModelCatalogService.getCatalog(customerId, vendor, key)) {
                is EmbeddingCatalog.Models ->
                    com.genflowly.models.EmbeddingVendorModels(vendor = vendor, models = catalog.models)
                EmbeddingCatalog.KeyCannotEmbed -> null
                EmbeddingCatalog.Undetermined ->
                    com.genflowly.models.EmbeddingVendorModels(vendor = vendor, models = emptyList())
            }
        }
    }

    /**
     * Throws IllegalArgumentException if [modelName] is set but the customer's
     * key can't embed it — the save-time gate for embedding-model preferences.
     * Delegates to the probe-backed catalog (no hardcoded allowlist).
     */
    suspend fun assertEmbeddingModelSupported(customerId: String, modelName: String?) =
        embeddingModelCatalogService.assertModelSupported(customerId, modelName)

    /** See [EmbeddingModelCatalogService.isModelUnusable]. */
    suspend fun isEmbeddingModelUnusable(customerId: String, modelName: String): Boolean =
        embeddingModelCatalogService.isModelUnusable(customerId, modelName)

    /** Key status per [com.genflowly.models.EmbeddingVendor], NOT_SET when absent. */
    suspend fun getEmbeddingKeyStatuses(customerId: String): List<com.genflowly.models.EmbeddingKeyStatus> {
        val itemsByVendor = customerCredentialsRepository.getCustomerVendorItems(customerId)
            .associateBy { it[com.genflowly.DynamoDBConstants.AI_VENDOR_KEY]?.s() }

        return com.genflowly.models.EmbeddingVendor.entries.map { vendor ->
            val item = itemsByVendor[vendor.name]
            val hasKey = !item?.get("apiKey")?.s().isNullOrBlank()
            // Legacy items may lack the validity flag: a stored key counts as valid.
            val isValid = hasKey && (item?.get("isAPIKeyValid")?.bool() ?: true)
            // A stored, vendor-accepted key can still be unable to EMBED (an
            // OpenAI key passes chat validation but 403s on /v1/embeddings).
            // Fold the probe verdict in so the embedding UI reports such a key
            // as unusable instead of silently offering no models. Non-embedding
            // credentials (the HUGGINGFACE token) are never probed.
            val cannotEmbed = vendor.embeds && isValid &&
                embeddingModelCatalogService.cachedKeyCannotEmbed(customerId, vendor)
            com.genflowly.models.EmbeddingKeyStatus(
                vendor = vendor,
                isAPIKeyValid = isValid && !cannotEmbed,
                status = when {
                    !hasKey -> com.genflowly.models.APIKeyStatus.NOT_SET
                    cannotEmbed -> com.genflowly.models.APIKeyStatus.INVALID
                    isValid -> com.genflowly.models.APIKeyStatus.VALID
                    else -> com.genflowly.models.APIKeyStatus.INVALID
                },
                code = KeyMessage.KEY_EMBEDDING_KEY_CANNOT_EMBED.name.takeIf { cannotEmbed },
                params = mapOf("vendor" to vendor.name).takeIf { cannotEmbed },
                savedAt = item?.let(KeyPlace.VENDOR::savedAt),
            )
        }
    }

    /**
     * Removes a stored embedding-page credential. Restricted to non-embedding
     * tokens (HUGGINGFACE): the OPENAI row doubles as the LLM key, and VOYAGE
     * removal would strand stored embedding-model preferences and collections.
     */
    suspend fun deleteEmbeddingKey(customerId: String, vendor: com.genflowly.models.EmbeddingVendor, knownSavedAt: String? = null) {
        requireInput(
            !vendor.embeds,
            KeyMessage.KEY_EMBEDDING_KEY_NOT_DELETABLE,
            "vendor" to com.genflowly.models.EmbeddingVendor.HUGGINGFACE.name
        )
        if (knownSavedAt == null) customerCredentialsRepository.deleteCustomerApiKey(customerId, vendor.name)
        else removeKnownKey(KeyPlace.VENDOR, customerId, vendor.name, knownSavedAt)
        customerEntitlementService.refresh(customerId)
    }

    // ─── Vector DB config ─────────────────────────────────────────────────────

    /**
     * The connection as typed ([endpoint] and [token], each KMS-encrypted here) or [sealed] on the
     * device (UA-635) as one blob over the `{"endpoint","token"}` document, kept under the row's
     * endpoint attribute as it came, so the readers' "has a connection" checks hold. A typed
     * endpoint must be https on a public host name, port 443 or 19530 (PublicUrls); a sealed one
     * the proxy can't read is checked by the engine when it connects. [knownSavedAt] as in
     * [StoreToolCredentialsRequest]; the address is part of what is saved, so another one is another key.
     */
    suspend fun storeCustomerVectorDBConfig(
        customerId: String,
        vendor: String,
        endpoint: String?,
        token: String?,
        sealed: SealedCredential? = null,
        setOn: String = KEY_SET_ON_WEBSITE,
        knownSavedAt: String? = null,
    ): VectorDBConfigStatus {
        requireInput(sealed == null || (endpoint.isNullOrEmpty() && token.isNullOrEmpty()), KeyMessage.KEY_SEALED_INVALID, "field" to "endpoint")
        val saved = if (sealed != null) {
            customerCredentialsRepository.saveCustomerVectorDBConfig(
                customerId, vendor, sealedValue(sealed), encryptedToken = null, setOn = setOn, known = knownSavedAt,
            )
        } else {
            requireInput(!endpoint.isNullOrBlank(), GeneralMessage.MISSING_PARAMETER, "name" to "endpoint")
            requireInput(!token.isNullOrBlank(), GeneralMessage.MISSING_PARAMETER, "name" to "token")
            Metrics.count("key_plaintext_received_total", 1.0, "kind" to "vector_db")
            requireInput(!refusePlaintextVendorKeys, KeyMessage.KEY_PLAINTEXT_REFUSED)
            val refusal = com.genflowly.utils.PublicUrls.check(checkNotNull(endpoint).trim(), VECTOR_DB_PORTS, hostResolver)
            requireInput(refusal == null, KeyMessage.KEY_VECTOR_DB_ENDPOINT_REFUSED, "reason" to refusal?.code)
            val encryptedEndpoint = kmsProvider.encrypt(checkNotNull(endpoint), KeyContext.UNBOUND)
            val encryptedToken = kmsProvider.encrypt(checkNotNull(token), KeyContext.UNBOUND)
            customerCredentialsRepository.saveCustomerVectorDBConfig(customerId, vendor, encryptedEndpoint, encryptedToken, setOn, knownSavedAt)
        }
        val row = savedRow(saved, vendor)
        customerEntitlementService.refresh(customerId)
        return VectorDBConfigStatus(
            vendor, isConfigValid = true, VectorDBConfigStatusValue.PRESENT, updateSuccessful = true, savedAt = KeyPlace.VECTOR_DB.savedAt(row),
        )
    }

    suspend fun getCustomerVectorDBConfigStatusList(customerId: String): List<VectorDBConfigStatus> {
        return customerCredentialsRepository.getCustomerVectorDBConfigStatusList(customerId)
    }

    /**
     * Fire-and-forget check that the customer's vector collections exist on the
     * encoding server. A best-effort onboarding enhancement — requires the
     * caller's auth header, skipped when none is available.
     */
    fun ensureCollectionsExistAsync(customerId: String, authHeader: String?) {
        if (authHeader != null) {
            appScope.launch {
                if (!customerEntitlementService.embedsIntoCollections(customerId)) return@launch
                val prefs = runCatching { customerProfileRepository.getAIConfigPreferences(customerId) }.getOrNull()
                encodingServerClient.ensureCollections(customerId, authHeader, prefs?.embeddingModel)
            }
        }
    }

    // ─── Tool credentials ─────────────────────────────────────────────────────

    /** The public key the apps seal connector keys with. @throws SealingUnavailableException */
    suspend fun sealingKey(): SealingKey = (sealingKeys ?: throw SealingUnavailableException()).current()

    /**
     * Stores [credentials] KMS-encrypted, or a key [sealed] on the device as it came ([sealedValue]).
     * A connector's key may be sent to [addresses] and nowhere else ([ConnectorKeyAddresses]); they
     * replace those of the key before it. A Mac app that names no addresses sends its own copy of a key
     * by itself wherever the stored one doesn't go to a connector's address, so without them a key
     * [fromMac] never replaces one that has a list. [fromMac] is what the client says of itself: it keeps
     * an app from mixing up two keys. A caller without it replaces the stored key only by one it has.
     * With [knownSavedAt] the key replaces only the one saved then ([StoreToolCredentialsRequest.knownSavedAt]).
     * @throws com.genflowly.messages.InvalidInputException KEY_SEALED_INVALID for a sealed key of the wrong shape,
     *   KEY_ADDRESS_INVALID for an address that isn't public or in its exact form, KEY_TYPE_ON_WEBSITE for a key
     *   [fromMac] that would take the stored one's list away.
     * @throws com.genflowly.messages.ConflictException KEY_SEALING_KEY_CHANGED for one sealed with a key that isn't the current one,
     *   KEY_CHANGED_MEANWHILE when the stored key isn't the one [knownSavedAt] names.
     * @throws SealingUnavailableException when the current sealing key can't be read.
     */
    suspend fun storeToolCredentials(
        customerId: String,
        toolType: String,
        authType: String,
        credentials: Map<String, String>?,
        settings: Map<String, String>? = null,
        sealed: SealedCredential? = null,
        addresses: List<String>? = null,
        fromMac: Boolean = false,
        knownSavedAt: String? = null,
        setOn: String = KEY_SET_ON_WEBSITE,
    ): StoreToolCredentialsResponse {
        requireInput(!credentials.isNullOrEmpty() || sealed != null || settings != null, KeyMessage.KEY_TOOL_CREDENTIALS_EMPTY)
        requireInput(sealed == null || credentials.isNullOrEmpty(), KeyMessage.KEY_SEALED_INVALID, "field" to "credentials")
        if (!credentials.isNullOrEmpty()) {
            Metrics.count("credential_plaintext_received_total", 1.0, "result" to if (refusePlaintextCredentials) "refused" else "accepted")
            requireInput(!refusePlaintextCredentials, KeyMessage.KEY_PLAINTEXT_REFUSED)
        }
        val hasKey = sealed != null || !credentials.isNullOrEmpty()
        requireInput(hasKey || knownSavedAt == null, KeyMessage.KEY_TOOL_CREDENTIALS_EMPTY)
        requireAddresses(toolType, hasKey, addresses)
        settings?.let { validateToolSettings(it) }
        val encrypted = when {
            sealed != null -> sealedValue(sealed)
            !credentials.isNullOrEmpty() -> kmsProvider.encrypt(Json.encodeToString(credentials), KeyContext.UNBOUND)
            else -> null
        }
        val settingsJson = settings?.let { Json.encodeToString(it) }
        val unlisted = hasKey && addresses == null && toolType !in BUILT_IN_TOOL_TYPES
        val saved = customerCredentialsRepository.saveCustomerToolCredentials(
            customerId, toolType, authType, encrypted, settingsJson, setOn, addresses = addresses?.distinct(), unlessListed = unlisted && fromMac,
            knownSavedAt = knownSavedAt,
        )
        if (unlisted) countUnlisted(refused = saved !is KeySave.Saved)
        val row = savedRow(saved, toolType)
        customerEntitlementService.refresh(customerId)
        // From the row, not from the request: settings saved where no key is stored are not connected.
        return StoreToolCredentialsResponse(statusOf(toolType, row, authType))
    }

    private fun statusOf(toolType: String, row: Map<String, AttributeValue>, authType: String = "api_key", works: Boolean = true) = ToolCredentialStatus(
        toolType = toolType,
        authType = row[DynamoDBConstants.TOOL_AUTH_TYPE_KEY]?.s() ?: authType,
        connected = works && isConnected(toolType, row),
        connectedAt = row["createdAt"]?.s(),
        settings = parseToolSettings(row[DynamoDBConstants.TOOL_SETTINGS_KEY]?.s()),
        addresses = addressesShown(toolType, row),
        savedAt = KeyPlace.TOOL.savedAt(row),
    )

    private suspend fun requireAddresses(toolType: String, hasKey: Boolean, addresses: List<String>?) {
        if (addresses != null) {
            requireInput(hasKey, KeyMessage.KEY_TOOL_CREDENTIALS_EMPTY)
            ConnectorKeyAddresses.requireOwnName(toolType)
            requireInput(addresses.size in 1..KeyAddress.MAX_PER_KEY, KeyMessage.KEY_ADDRESS_INVALID, "address" to "${addresses.size}")
            addresses.forEach { address ->
                requireInput(KeyAddress.isListable(address, hostResolver), KeyMessage.KEY_ADDRESS_INVALID, "address" to address.take(200))
            }
        } else if (hasKey && toolType !in BUILT_IN_TOOL_TYPES) {
            ConnectorKeyAddresses.requireOwnName(toolType)
            // Once every key has its list the engine sends one without it nowhere, whatever the switch says now.
            val refused = requireKeyAddresses || customerCredentialsRepository.isKeyAddressMigrationDone()
            if (refused) countUnlisted(refused = true)
            requireInput(!refused, KeyMessage.KEY_PLAINTEXT_REFUSED)
        }
    }

    private fun countUnlisted(refused: Boolean) =
        Metrics.count("connector_key_without_addresses_total", 1.0, "result" to if (refused) "refused" else "accepted")

    /** Whether a key is stored that goes anywhere: one with an empty list has to be typed again. */
    private fun isConnected(toolType: String, row: Map<String, AttributeValue>): Boolean =
        KeyPlace.TOOL.holdsKey(row) && addressesShown(toolType, row)?.isEmpty() != true

    private fun addressesShown(toolType: String, row: Map<String, AttributeValue>): List<String>? =
        if (toolType in BUILT_IN_TOOL_TYPES) null else KeyAddressList.read(row)

    /**
     * What a sealed key is stored as: [SealedCredential.STORED_PREFIX] and base64 of its JSON,
     * after its version, sizes and key are checked. Nothing here can or does decrypt it.
     */
    private suspend fun sealedValue(sealed: SealedCredential): String {
        requireInput(sealed.v == SealedCredential.VERSION, KeyMessage.KEY_SEALED_INVALID, "field" to "v")
        requireSize(sealed.wrappedKey, "wrappedKey", SealedCredential.WRAPPED_KEY_BYTES..SealedCredential.WRAPPED_KEY_BYTES)
        requireSize(sealed.iv, "iv", SealedCredential.IV_BYTES..SealedCredential.IV_BYTES)
        requireSize(sealed.ciphertext, "ciphertext", SealedCredential.CIPHERTEXT_BYTES)
        if (sealed.keyId != sealingKey().keyId) conflict(KeyMessage.KEY_SEALING_KEY_CHANGED)
        return SealedCredential.STORED_PREFIX + Base64.getEncoder().encodeToString(Json.encodeToString(sealed).toByteArray())
    }

    /** [value] is standard base64 of [bytes] bytes; the text is measured first, so a huge one is never decoded. */
    private fun requireSize(value: String, field: String, bytes: IntRange) {
        val decoded = value.takeIf { it.length <= (bytes.last + 2) / 3 * 4 }
            ?.let { runCatching { Base64.getDecoder().decode(it) }.getOrNull() }
        requireInput(decoded != null && decoded.size in bytes, KeyMessage.KEY_SEALED_INVALID, "field" to field)
    }

    /**
     * Plain non-secret per-tool config. Only known keys are validated;
     * unknown keys pass through so a newer client is never rejected by an
     * older server. Bounds must stay in sync with the retrieval-server's
     * tool_executor (_HARD_CAP_BOUNDS) and the Settings → Tools card.
     */
    private fun validateToolSettings(settings: Map<String, String>) {
        settings[MAX_SEARCHES_SETTING]?.let { raw ->
            val n = raw.toIntOrNull()
            requireInput(
                n != null && n in 1..20,
                KeyMessage.KEY_TOOL_SETTING_OUT_OF_RANGE,
                "setting" to MAX_SEARCHES_SETTING
            )
        }
    }

    private fun parseToolSettings(json: String?): Map<String, String>? =
        json?.takeIf { it.isNotBlank() }?.let {
            runCatching { Json.decodeFromString<Map<String, String>>(it) }.getOrNull()
        }

    /** The keys stored, each [ToolCredentialStatus.connected] while a connector or tool that uses it can use it. */
    suspend fun listToolCredentialStatuses(customerId: String): GetToolCredentialStatusListResponse {
        val items = customerCredentialsRepository.listCustomerToolCredentials(customerId)
        val worksSomewhere = keyAddresses?.worksSomewhere(customerId, items) ?: { true }
        val statuses = items.map { item ->
            val toolType = item[DynamoDBConstants.TOOL_TYPE_KEY]?.s() ?: ""
            statusOf(toolType, item, works = worksSomewhere(toolType))
        }
        return GetToolCredentialStatusListResponse(toolCredentialStatuses = statuses)
    }

    suspend fun removeToolCredentials(customerId: String, toolType: String, knownSavedAt: String? = null) {
        if (knownSavedAt == null) customerCredentialsRepository.deleteCustomerToolCredentials(customerId, toolType)
        else removeKnownKey(KeyPlace.TOOL, customerId, toolType, knownSavedAt)
        customerEntitlementService.refresh(customerId)
    }

    /** @throws com.genflowly.messages.ConflictException KEY_CHANGED_NOT_REMOVED when another key is stored than the one [known] names. */
    private suspend fun removeKnownKey(place: KeyPlace, customerId: String, name: String, known: String) {
        if (!customerCredentialsRepository.removeKnownKey(place, customerId, name, known)) conflict(KeyMessage.KEY_CHANGED_NOT_REMOVED, "name" to name)
    }

    /**
     * Removes every key and credential the customer stored: AI and embedding
     * keys, the vector DB connection, and tool and connector credentials.
     * Tools keep their non-secret settings. Vectors already in the customer's
     * vector DB stay there. Returns how many credentials were removed.
     */
    suspend fun deleteAllCredentials(customerId: String): Int {
        olderItems?.noteFamily(customerId)
        val keys = customerCredentialsRepository.deleteAllCustomerApiKeys(customerId)
        val vectorDb = if (customerCredentialsRepository.deleteCustomerVectorDBConfig(customerId)) 1 else 0
        val tools = customerCredentialsRepository.removeAllToolCredentials(customerId)
        customerEntitlementService.refresh(customerId)
        val removed = keys + vectorDb + tools
        logger.info { "Removed $removed credential(s) for customer $customerId" }
        return removed
    }
}

/** The ports a typed vector-DB endpoint may name: https and Milvus/Zilliz's gRPC port. */
private val VECTOR_DB_PORTS = setOf(443, 19530)
