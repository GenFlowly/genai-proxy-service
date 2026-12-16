package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.models.AIVendor
import com.genflowly.models.AIVendorAPIKeyStatus
import com.genflowly.models.APIKeyStatus
import com.genflowly.models.CreateSystemApiKeyRequest
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemApiKeyKindGroup
import com.genflowly.models.SystemApiKeyListResponse
import com.genflowly.models.SystemApiKeyPatch
import com.genflowly.models.SystemApiKeyVendorGroup
import com.genflowly.models.SystemApiKeyView
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.SystemVendorApiKeyInfo
import com.genflowly.models.ValidateSystemApiKeyResponse
import com.genflowly.models.toProviderString
import com.genflowly.models.toView
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemApiKeysRepository.Companion.INVALID_AT
import com.genflowly.repository.SystemApiKeysRepository.Companion.INVALID_REASON
import com.genflowly.repository.SystemApiKeysRepository.Companion.LABEL
import com.genflowly.repository.SystemApiKeysRepository.Companion.LOCKED_MODEL
import com.genflowly.repository.SystemApiKeysRepository.Companion.TIER
import com.genflowly.repository.SystemApiKeysRepository.Companion.UPDATED_AT
import com.genflowly.repository.SystemApiKeysRepository.Companion.UPDATED_BY
import com.genflowly.repository.SystemApiKeysRepository.Companion.VALIDATED_AT
import com.genflowly.repository.SystemKeyTransition
import com.genflowly.repository.SystemVendorApiKeysRepository
import java.time.Clock
import java.time.Duration
import java.util.UUID
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** The vendor refused a key on validation; [detail] is its reason with the key masked. */
class SystemKeyRejectedException(val vendor: String, val detail: String?) : RuntimeException("$vendor rejected the key")

/** The vendor check couldn't run, so nothing is known about the key and nothing changed. */
class KeyValidationUnavailableException : RuntimeException("key validation unavailable")

/** A platform key the model-catalog refresh may use for [vendor]. [apiKey] is plaintext. */
class CatalogKey(val vendor: AIVendor, val keyId: String, val apiKey: String) {
    override fun toString(): String = "CatalogKey(vendor=$vendor, keyId=$keyId)"
}

/**
 * The platform key store: the lifecycle of the SystemApiKeys rows the admin
 * panel manages, any number per vendor and kind. A key is checked against
 * its vendor before it is stored, stored KMS-encrypted with one Encrypt, and
 * shown only by its last four characters. Reads go through [pool]; every
 * write goes to the table with a condition on the status it read, then to
 * [pool] at once and to the SYSTEM_KEYS cache version, which the admin
 * list's ETag and the other instances' pools follow.
 *
 * LLM and EMBEDDING keys are stored today; VECTOR_DB and CONNECTOR keys are
 * refused with UNSUPPORTED_KIND until their tasks land.
 */
class SystemApiKeyService(
    private val kmsProvider: KMSProvider,
    private val repository: SystemApiKeysRepository,
    private val legacyRepository: SystemVendorApiKeysRepository,
    private val pool: PlatformKeyPool,
    private val retrievalServerClient: RetrievalServerClient,
    private val cacheVersionService: CacheVersionService? = null,
    private val clock: Clock = Clock.systemUTC(),
    private val newKeyId: () -> String = { KEY_ID_PREFIX + UUID.randomUUID().toString().replace("-", "").take(24) },
) {

    // ─── Admin list ──────────────────────────────────────────────────────────

    /** Every key of [kind] (all kinds when null), grouped by kind then vendor. Reads the pool. */
    suspend fun listKeys(kind: SystemKeyKind?): SystemApiKeyListResponse {
        pool.awaitLoaded(LIST_LOAD_WAIT)
        val kinds = kind?.let(::listOf) ?: SystemKeyKind.entries
        val rows = pool.keys(kind)
        val groups = kinds.map { k ->
            SystemApiKeyKindGroup(
                kind = k,
                vendors = rows.filter { it.kind == k }
                    .groupBy { it.aiVendor }
                    .toSortedMap()
                    .map { (vendor, keys) ->
                        SystemApiKeyVendorGroup(vendor, keys.sortedWith(LIST_ORDER).map { it.toView() })
                    },
            )
        }
        return SystemApiKeyListResponse(
            kinds = groups,
            apiKeyStatuses = if (kind == null) getSystemApiKeyStatusList() else null,
        )
    }

    // ─── Create, change, validate ────────────────────────────────────────────

    /**
     * Checks [request]'s key against its vendor, then stores it ACTIVE.
     * Throws [SystemKeyRejectedException] when the vendor refuses it and
     * [KeyValidationUnavailableException] when the check can't run; nothing
     * is stored either way.
     */
    suspend fun create(request: CreateSystemApiKeyRequest, adminId: String): SystemApiKeyView {
        val kind = parseKind(request.kind)
        requireStorable(kind)
        val vendor = normalizeVendor(kind, request.aiVendor)
        val tier = parseTier(request.tier)
        val apiKey = cleanApiKey(request.apiKey)
        val label = request.label?.let(::cleanLabel)
        val lock = request.lockedModel?.trim()?.takeIf { it.isNotEmpty() }
        lock?.let { requireListedModel(kind, vendor, it) }
        checkWithVendor(vendor, apiKey)

        val now = clock.instant().toString()
        val row = SystemApiKey(
            keyId = newKeyId(),
            kind = kind,
            aiVendor = vendor,
            label = label ?: nextLabel(kind, vendor, "$vendor-${tier.name.lowercase()}"),
            keyLast4 = apiKey.takeLast(4),
            encryptedKey = kmsProvider.encrypt(apiKey),
            tier = tier,
            status = SystemKeyStatus.ACTIVE,
            lockedModel = lock,
            validatedAt = now,
            createdAt = now,
            createdBy = adminId,
            updatedAt = now,
            updatedBy = adminId,
        )
        check(repository.putIfAbsent(row)) { "SystemApiKeys already holds ${row.keyId}" }
        pool.upsert(row, apiKey)
        bump()
        logger.info { "Admin $adminId stored platform key ${row.keyId} (${row.kind} ${row.aiVendor}, ${row.tier})" }
        return row.toView()
    }

    /**
     * Changes a key's label, tier, lock or status in one conditional write.
     * Status moves only between ACTIVE and STANDBY; a RETIRED key can't be
     * changed.
     */
    suspend fun patch(keyId: String, patch: SystemApiKeyPatch, adminId: String): SystemApiKeyView {
        if (patch.isEmpty) invalidInput(AdminMessage.ADMIN_KEY_PATCH_EMPTY)
        val label = patch.label?.let(::cleanLabel)
        val tier = patch.tier?.let(::parseTier)
        val target = patch.status?.let { value ->
            SystemKeyStatus.entries.firstOrNull { it.name.equals(value.trim(), ignoreCase = true) }
                ?.takeIf { it == SystemKeyStatus.ACTIVE || it == SystemKeyStatus.STANDBY }
                ?: invalidInput(AdminMessage.ADMIN_KEY_STATUS_NOT_SETTABLE)
        }
        val row = load(keyId)
        if (row.status == SystemKeyStatus.RETIRED) conflict(AdminMessage.ADMIN_KEY_RETIRED, "keyId" to keyId)
        val lock = if (patch.lockedModelSet) patch.lockedModel?.trim()?.takeIf { it.isNotEmpty() } else null
        if (patch.lockedModelSet) {
            requireStorable(row.kind)
            lock?.let { requireListedModel(row.kind, row.aiVendor, it) }
        }
        val newStatus = target ?: row.status
        if (newStatus != row.status && row.status !in SETTABLE) {
            conflict(AdminMessage.ADMIN_KEY_STATUS_CHANGE_INVALID, "status" to row.status.name, "target" to newStatus.name)
        }
        val now = clock.instant().toString()
        val updated = repository.transition(
            keyId, row.aiVendor,
            SystemKeyTransition(
                from = setOf(row.status),
                to = newStatus,
                set = buildMap {
                    label?.let { put(LABEL, it) }
                    tier?.let { put(TIER, it.name) }
                    lock?.let { put(LOCKED_MODEL, it) }
                    put(UPDATED_AT, now)
                    put(UPDATED_BY, adminId)
                },
                remove = if (patch.lockedModelSet && lock == null) setOf(LOCKED_MODEL) else emptySet(),
            ),
        ) ?: conflict(AdminMessage.ADMIN_KEY_CHANGED)
        pool.upsert(updated)
        bump()
        return updated.toView()
    }

    /**
     * Checks a stored key against its vendor again. A rejected key becomes
     * INVALID; an INVALID key the vendor accepts again becomes ACTIVE. Throws
     * [KeyValidationUnavailableException] when the check can't run, leaving
     * the key as it was.
     */
    suspend fun validate(keyId: String, adminId: String): ValidateSystemApiKeyResponse {
        val row = load(keyId)
        if (row.status == SystemKeyStatus.RETIRED) conflict(AdminMessage.ADMIN_KEY_RETIRED, "keyId" to keyId)
        requireStorable(row.kind)
        val apiKey = pool.secretOf(row)
        val result = retrievalServerClient.validateProviderKeyDetailed(row.aiVendor, apiKey)
        if (result.unavailable) throw KeyValidationUnavailableException()
        val detail = redact(result.error, apiKey)
        val now = clock.instant().toString()
        val change = if (result.valid) {
            SystemKeyTransition(
                from = setOf(row.status),
                to = if (row.status == SystemKeyStatus.INVALID) SystemKeyStatus.ACTIVE else row.status,
                set = mapOf(VALIDATED_AT to now, UPDATED_AT to now, UPDATED_BY to adminId),
                remove = if (row.status == SystemKeyStatus.INVALID) setOf(INVALID_AT, INVALID_REASON) else emptySet(),
            )
        } else {
            SystemKeyTransition(
                from = setOf(row.status),
                to = SystemKeyStatus.INVALID,
                set = mapOf(
                    INVALID_AT to now,
                    INVALID_REASON to listOfNotNull("Rejected by the vendor on validation", detail).joinToString(": ")
                        .take(PlatformKeyPool.MAX_REASON_LENGTH),
                    UPDATED_AT to now,
                    UPDATED_BY to adminId,
                ),
            )
        }
        val updated = repository.transition(keyId, row.aiVendor, change) ?: conflict(AdminMessage.ADMIN_KEY_CHANGED)
        pool.upsert(updated, apiKey.takeIf { result.valid })
        bump()
        return ValidateSystemApiKeyResponse(updated.toView(), result.valid, if (result.valid) null else detail)
    }

    // ─── Model catalog ───────────────────────────────────────────────────────

    /**
     * One ACTIVE LLM key per vendor in the pool, for the model-catalog
     * refresh. Waits for the pool's first load, which may still be running
     * at boot.
     */
    suspend fun catalogKeys(): List<CatalogKey> {
        if (!pool.awaitLoaded(CATALOG_LOAD_WAIT)) logger.warn { "Platform key pool not loaded yet; the catalog refresh sees no keys" }
        return pool.vendors(SystemKeyKind.LLM, SystemKeyTier.ANY).mapNotNull { provider ->
            pool.peek(SystemKeyKind.LLM, provider)?.let { CatalogKey(AIVendor.of(provider), it.keyId, it.apiKey) }
        }
    }

    /** The vendor refused [keyId] during the catalog refresh: it becomes INVALID. */
    suspend fun markRejected(keyId: String, reason: String): Boolean = pool.markInvalid(keyId, reason)

    // ─── The old one-key-per-vendor page ─────────────────────────────────────
    // GET /admin/system-api-keys (apiKeyStatuses), POST with {aiVendor, apiKey},
    // /config, /models and DELETE /{aiVendor} serve the old System API keys page
    // until the new pages ship; they go with it.

    /**
     * Per legacy vendor: VALID when it has an ACTIVE LLM key, INVALID when it
     * has keys but none ACTIVE, NOT_SET without keys; plus the model and
     * priority the old page saved (one BatchGetItem on SystemVendorApiKeys).
     */
    suspend fun getSystemApiKeyStatusList(): List<SystemVendorApiKeyInfo> {
        pool.awaitLoaded(LIST_LOAD_WAIT)
        val configs = try {
            legacyRepository.getConfigs(AIVendor.entries.map { it.name })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn { "SystemVendorApiKeys model and priority not read (${e.javaClass.simpleName})" }
            emptyMap()
        }
        val llmKeys = pool.keys(SystemKeyKind.LLM)
        return AIVendor.entries.map { vendor ->
            val keys = llmKeys.filter { it.aiVendor == vendor.toProviderString() && it.status != SystemKeyStatus.RETIRED }
            val status = when {
                keys.isEmpty() -> APIKeyStatus.NOT_SET
                keys.any { it.status == SystemKeyStatus.ACTIVE } -> APIKeyStatus.VALID
                else -> APIKeyStatus.INVALID
            }
            SystemVendorApiKeyInfo(
                aiVendor = vendor,
                isAPIKeyValid = status == APIKeyStatus.VALID,
                status = status,
                selectedModel = configs[vendor.name]?.selectedModel,
                priority = configs[vendor.name]?.priority,
            )
        }
    }

    /**
     * The old page's "save key": stores [apiKey] as the vendor's LLM key on
     * tier ANY and retires the key it replaces at once, as the old store kept
     * one key per vendor.
     */
    suspend fun validateAndStoreSystemKey(vendor: AIVendor, apiKey: String, updatedBy: String): AIVendorAPIKeyStatus {
        val provider = vendor.toProviderString()
        val replaced = pool.keys(SystemKeyKind.LLM)
            .filter { it.aiVendor == provider && it.status in REPLACEABLE }
            .maxByOrNull { it.createdAt.orEmpty() }
        try {
            create(CreateSystemApiKeyRequest(SystemKeyKind.LLM.name, provider, apiKey), updatedBy)
        } catch (e: SystemKeyRejectedException) {
            logger.warn { "Invalid system API key provided for vendor $vendor. Not saving." }
            return AIVendorAPIKeyStatus(vendor, isAPIKeyValid = false, status = APIKeyStatus.INVALID, updateSuccessful = false)
        }
        replaced?.let { retireNow(it.keyId, updatedBy) }
        return AIVendorAPIKeyStatus(vendor, isAPIKeyValid = true, status = APIKeyStatus.VALID, updateSuccessful = true)
    }

    /** Any ACTIVE LLM key of [vendor], plaintext, for the old page's model list. */
    suspend fun getSystemApiKeyForVendor(vendor: AIVendor): String? {
        pool.awaitLoaded(LIST_LOAD_WAIT)
        return pool.peek(SystemKeyKind.LLM, vendor.toProviderString())?.apiKey
    }

    /**
     * Saves the old page's model and priority for [aiVendor], which nothing
     * reads any more. Refused with 409 when the vendor has no key.
     */
    suspend fun updateSystemVendorConfig(aiVendor: String, model: String, priority: Int) {
        val provider = AIVendor.of(aiVendor).toProviderString()
        val hasKey = pool.keys(SystemKeyKind.LLM).any { it.aiVendor == provider && it.status != SystemKeyStatus.RETIRED }
        if (!hasKey) conflict(AdminMessage.ADMIN_SYSTEM_API_KEY_NOT_FOUND, "vendor" to aiVendor)
        legacyRepository.updateConfig(aiVendor, model, priority)
        bump()
    }

    /** The old page's "remove key": retires every LLM key of [aiVendor] at once. */
    suspend fun deleteSystemApiKey(aiVendor: String, adminId: String) {
        val provider = AIVendor.of(aiVendor).toProviderString()
        pool.keys(SystemKeyKind.LLM)
            .filter { it.aiVendor == provider && it.status != SystemKeyStatus.RETIRED }
            .forEach { retireNow(it.keyId, adminId) }
    }

    // ─── Shared steps ────────────────────────────────────────────────────────

    /** Moves [keyId] to RETIRED from whatever live status it has; null when it was retired already. */
    private suspend fun retireNow(keyId: String, adminId: String): SystemApiKey? {
        val row = repository.get(keyId) ?: return null
        if (row.status == SystemKeyStatus.RETIRED) return null
        val now = clock.instant().toString()
        val updated = repository.transition(
            keyId, row.aiVendor,
            SystemKeyTransition(
                from = setOf(row.status),
                to = SystemKeyStatus.RETIRED,
                set = mapOf(UPDATED_AT to now, UPDATED_BY to adminId),
            ),
        ) ?: conflict(AdminMessage.ADMIN_KEY_CHANGED)
        pool.upsert(updated)
        bump()
        return updated
    }

    private suspend fun load(keyId: String): SystemApiKey {
        if (!KEY_ID_PATTERN.matches(keyId)) notFound(AdminMessage.ADMIN_KEY_NOT_FOUND, "keyId" to keyId.take(64))
        return repository.get(keyId) ?: notFound(AdminMessage.ADMIN_KEY_NOT_FOUND, "keyId" to keyId)
    }

    /** One vendor call through the retrieval server's /validate-key, the check customer keys get too. */
    private suspend fun checkWithVendor(vendor: String, apiKey: String) {
        val result = retrievalServerClient.validateProviderKeyDetailed(vendor, apiKey)
        if (result.unavailable) throw KeyValidationUnavailableException()
        if (!result.valid) throw SystemKeyRejectedException(vendor, redact(result.error, apiKey))
    }

    private fun parseKind(value: String): SystemKeyKind =
        SystemKeyKind.parse(value)
            ?: invalidInput(
                AdminMessage.ADMIN_KEY_KIND_UNKNOWN,
                "kind" to value.take(MAX_ECHO), "validKinds" to SystemKeyKind.entries.joinToString(", "),
            )

    private fun parseTier(value: String): SystemKeyTier =
        SystemKeyTier.parse(value)
            ?: invalidInput(
                AdminMessage.ADMIN_KEY_TIER_UNKNOWN,
                "tier" to value.take(MAX_ECHO), "validTiers" to SystemKeyTier.entries.joinToString(", "),
            )

    private fun requireStorable(kind: SystemKeyKind) {
        if (kind !in STORABLE_KINDS) invalidInput(AdminMessage.UNSUPPORTED_KIND, "kind" to kind.name)
    }

    /**
     * The provider id SystemApiKeys stores: lowercase, as the retrieval
     * server names it. LLM vendors must be in its provider catalog (or be
     * one of the first-class three); embedding vendors are voyage, openai
     * and gemini.
     */
    private suspend fun normalizeVendor(kind: SystemKeyKind, value: String): String {
        val raw = value.trim()
        val unknown = { invalidInput(AdminMessage.ADMIN_AI_VENDOR_UNKNOWN, "vendor" to raw.take(MAX_ECHO)) }
        if (!VENDOR_PATTERN.matches(raw.lowercase())) unknown()
        return when (kind) {
            SystemKeyKind.EMBEDDING -> raw.lowercase().takeIf { it in EMBEDDING_VENDORS } ?: unknown()
            else -> {
                val vendor = AIVendor.of(raw)
                val provider = vendor.toProviderString()
                val listed = vendor in AIVendor.entries ||
                    retrievalServerClient.getProviderCatalog().providers.any { it.id == provider }
                if (!listed) unknown()
                provider
            }
        }
    }

    /** A lock must name a model the vendor lists: the provider catalog for LLM, the embedding catalog for EMBEDDING. */
    private suspend fun requireListedModel(kind: SystemKeyKind, vendor: String, model: String) {
        val listed = model.length <= MAX_MODEL_LENGTH && when (kind) {
            SystemKeyKind.LLM -> retrievalServerClient.getProviderCatalog().providers
                .firstOrNull { it.id == vendor }?.models?.any { it.name == model } == true
            SystemKeyKind.EMBEDDING -> retrievalServerClient.getEmbeddingProviderCatalog().providers
                .firstOrNull { it.id == vendor }?.models?.any { it.name == model } == true
            else -> false
        }
        if (!listed) invalidInput(AdminMessage.ADMIN_KEY_MODEL_UNKNOWN, "vendor" to vendor, "model" to model.take(MAX_ECHO))
    }

    private fun cleanApiKey(value: String): String {
        val key = value.trim()
        if (key.length !in MIN_KEY_LENGTH..MAX_KEY_LENGTH || key.any { it.isWhitespace() }) {
            invalidInput(AdminMessage.ADMIN_KEY_API_KEY_INVALID, "min" to MIN_KEY_LENGTH, "max" to MAX_KEY_LENGTH)
        }
        return key
    }

    private fun cleanLabel(value: String): String {
        val label = value.trim()
        if (label.isEmpty() || label.length > MAX_LABEL_LENGTH || label.any { it.isISOControl() }) {
            invalidInput(AdminMessage.ADMIN_KEY_LABEL_INVALID, "max" to MAX_LABEL_LENGTH)
        }
        return label
    }

    /** "<stem>-<nn>", one past the highest number the vendor's keys of [kind] use with [stem]. */
    private fun nextLabel(kind: SystemKeyKind, vendor: String, stem: String): String {
        val pattern = Regex("^${Regex.escape(stem)}-(\\d{1,4})$")
        val highest = pool.keys(kind)
            .filter { it.aiVendor == vendor }
            .mapNotNull { pattern.find(it.label)?.groupValues?.get(1)?.toIntOrNull() }
            .maxOrNull() ?: 0
        return "%s-%02d".format(stem, highest + 1)
    }

    /** The vendor's message with the key masked, trimmed to one short line. */
    private fun redact(text: String?, apiKey: String): String? =
        text?.replace(apiKey, "***")?.replace(Regex("\\s+"), " ")?.trim()?.take(MAX_DETAIL_LENGTH)?.takeIf { it.isNotEmpty() }

    private suspend fun bump() {
        cacheVersionService?.bumpSystem(CacheVersionRepository.Resource.SYSTEM_KEYS)
    }

    companion object {
        const val KEY_ID_PREFIX = "SAK"
        const val MIN_KEY_LENGTH = 8
        const val MAX_KEY_LENGTH = 1024
        const val MAX_LABEL_LENGTH = 64
        private const val MAX_MODEL_LENGTH = 200
        private const val MAX_DETAIL_LENGTH = 200
        private const val MAX_ECHO = 64

        private val KEY_ID_PATTERN = Regex("^$KEY_ID_PREFIX[0-9a-f]{12,32}$")
        private val VENDOR_PATTERN = Regex("^[a-z0-9_.-]{1,64}$")
        val EMBEDDING_VENDORS = setOf("voyage", "openai", "gemini")
        private val STORABLE_KINDS = setOf(SystemKeyKind.LLM, SystemKeyKind.EMBEDDING)
        private val SETTABLE = setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.STANDBY)
        private val REPLACEABLE = setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.STANDBY, SystemKeyStatus.INVALID)

        private val LIST_LOAD_WAIT: Duration = Duration.ofSeconds(5)
        private val CATALOG_LOAD_WAIT: Duration = Duration.ofSeconds(30)

        private val STATUS_ORDER = listOf(
            SystemKeyStatus.ACTIVE, SystemKeyStatus.STANDBY, SystemKeyStatus.RETIRING,
            SystemKeyStatus.INVALID, SystemKeyStatus.RETIRED,
        )
        private val LIST_ORDER = compareBy<SystemApiKey>({ STATUS_ORDER.indexOf(it.status) }, { it.label }, { it.keyId })
    }
}
