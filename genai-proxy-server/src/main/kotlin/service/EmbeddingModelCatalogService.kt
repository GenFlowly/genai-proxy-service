package com.genflowly.service

import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.EmbeddingVendor
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.EmbeddingModelCatalogRepository
import com.genflowly.repository.ProbedModels
import java.security.MessageDigest
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * The source of truth for "which embedding models can this customer's key
 * actually embed?" — replacing the old hardcoded allowlist, which could drift
 * from the vendor SDKs the encoding pipeline uses.
 *
 * The list is discovered by probing (retrieval-server /probe-embedding-models
 * makes a one-token embed per candidate against the same vendor endpoint the
 * encoder uses), cached per (customer, vendor) in DDB, and refreshed:
 *   - on key add (fire-and-forget from CustomerCredentialsService),
 *   - lazily when read and stale (stale-while-revalidate),
 *   - and by a weekly sweep ([startWeeklyRefresh]) that catches a vendor
 *     deprecating a model a customer already selected.
 *
 * Callers get the probed list, never the raw LiteLLM catalog — that catalog is
 * only the candidate universe fed to the probe.
 */
/** Outcome of asking which embedding models a vendor key can use. */
sealed interface EmbeddingCatalog {
    /** The probed list of embeddable models (possibly empty). */
    data class Models(val models: List<String>) : EmbeddingCatalog

    /** The vendor rejected the key itself (auth) — it cannot embed at all. */
    object KeyCannotEmbed : EmbeddingCatalog

    /** Probe infra down and no cache — callers must not draw conclusions. */
    object Undetermined : EmbeddingCatalog
}

class EmbeddingModelCatalogService(
    private val customerCredentialsRepository: CustomerCredentialsRepository,
    private val embeddingModelCatalogRepository: EmbeddingModelCatalogRepository,
    private val retrievalServerClient: RetrievalServerClient,
    private val appScope: CoroutineScope,
    private val customerEntitlementService: CustomerEntitlementService
) {
    companion object {
        private val STALE_AFTER: Duration = Duration.ofDays(7)
        private const val REFRESH_INTERVAL_MS = 7L * 24 * 60 * 60 * 1000
        // Short mutual-exclusion lease during a run; self-heals if the holder crashes.
        private const val SWEEP_LEASE_MS = 60L * 60 * 1000
        // After a successful sweep, block the next one for ~a week.
        private const val SWEEP_COOLDOWN_MS = REFRESH_INTERVAL_MS
        // Vendor-level error string the retrieval server's probe returns when the
        // key fails auth (routes/probe_models.py) — the one failure that means
        // "this key can't embed at all" rather than "the probe infra is down".
        private const val AUTH_FAILED_PROBE_ERROR = "authentication failed"
        // An auth failure can be fixed vendor-side (key permissions) without
        // rotating the key, so retry the verdict after minutes, not weekly.
        private val AUTH_RETRY_AFTER: Duration = Duration.ofMinutes(5)
        private const val KEY_VERSION_PREFIX = "c:"
    }

    /**
     * Which stored key a cached verdict was probed for: a digest of the key's
     * KMS ciphertext, so saving a key (a new ciphertext) invalidates the
     * cache. The proxy never decrypts the key itself (UA-508).
     */
    fun keyVersion(storedKey: String): String =
        KEY_VERSION_PREFIX + MessageDigest.getInstance("SHA-256")
            .digest(storedKey.toByteArray())
            .joinToString("") { "%02x".format(it) }
            .take(16)

    /**
     * A verdict cached before [keyVersion]: its fingerprint came from the key
     * itself, which the proxy no longer reads. It is served and re-probed in
     * the background, so the move doesn't probe every customer at once.
     */
    private fun isLegacy(fingerprint: String?): Boolean = fingerprint?.startsWith(KEY_VERSION_PREFIX) == false

    /** voyage-* -> VOYAGE, text-embedding-* -> OPENAI, else null (bogus name). */
    fun vendorForModel(modelName: String): EmbeddingVendor? = when {
        modelName.startsWith("voyage") -> EmbeddingVendor.VOYAGE
        modelName.startsWith("text-embedding") -> EmbeddingVendor.OPENAI
        else -> null
    }

    /**
     * What [vendor]'s key can embed for this customer; [storedKey] is the
     * key's ciphertext as stored. Serves the cache when the key is unchanged
     * (refreshing in the background if stale); otherwise (cold start or
     * rotated key) probes inline. A cached auth-failed verdict is retried
     * inline after [AUTH_RETRY_AFTER] so a permissions fix on the vendor side
     * heals without a key rotation.
     */
    suspend fun getCatalog(
        customerId: String,
        vendor: EmbeddingVendor,
        storedKey: String
    ): EmbeddingCatalog {
        val version = keyVersion(storedKey)
        val existing = runCatching { embeddingModelCatalogRepository.getProbed(customerId, vendor.name) }.getOrNull()
        val legacy = isLegacy(existing?.keyFingerprint)

        if (existing != null && (existing.keyFingerprint == version || legacy)) {
            if (existing.authFailed) {
                return if (isOlderThan(existing.lastProbedAt, AUTH_RETRY_AFTER)) {
                    // A failed retry keeps the standing verdict: the key was
                    // rejected outright and nothing has shown otherwise.
                    probeAndStore(customerId, vendor, storedKey, existing)
                        ?: EmbeddingCatalog.KeyCannotEmbed
                } else {
                    EmbeddingCatalog.KeyCannotEmbed
                }
            }
            if (legacy || isStale(existing.lastProbedAt)) {
                // stale-while-revalidate: serve now, refresh out of band.
                appScope.launch {
                    runCatching { probeAndStore(customerId, vendor, storedKey, existing) }
                        .onFailure { logger.warn(it) { "Background embedding re-probe failed for $customerId/$vendor" } }
                }
            }
            return EmbeddingCatalog.Models(existing.models)
        }

        // Cold start or rotated key: probe now. On an indeterminate failure fall
        // back to any prior usable list (soft — old models are likely still
        // valid for the same vendor); Undetermined only when nothing is known.
        return probeAndStore(customerId, vendor, storedKey, existing)
            ?: existing?.takeIf { !it.authFailed }?.let { EmbeddingCatalog.Models(it.models) }
            ?: EmbeddingCatalog.Undetermined
    }

    /**
     * True when the stored probe verdict says this vendor's key was rejected
     * outright. Cache-only (no KMS, no probe) so key-status reads stay cheap;
     * the verdict is rewritten within seconds of a key save (probe-on-key-
     * change) or the next model listing, so a rotated key self-corrects.
     */
    suspend fun cachedKeyCannotEmbed(customerId: String, vendor: EmbeddingVendor): Boolean =
        runCatching { embeddingModelCatalogRepository.getProbed(customerId, vendor.name) }
            .getOrNull()?.authFailed == true

    /**
     * Probe [vendor] with the customer's stored key (the retrieval server
     * reads it; [storedKey], its ciphertext, versions the verdict), persist
     * the result, and return the outcome. An auth rejection persists as a [EmbeddingCatalog.KeyCannotEmbed]
     * verdict (so status endpoints can report the unusable key); transport
     * failures and other vendor-level errors return null and leave the prior
     * row untouched.
     */
    suspend fun probeAndStore(
        customerId: String,
        vendor: EmbeddingVendor,
        storedKey: String,
        existing: ProbedModels?
    ): EmbeddingCatalog? {
        val provider = vendor.toProviderString()
        val result = retrievalServerClient
            .probeEmbeddingModels(listOf(provider), customerId)
            .firstOrNull { it.provider == provider }
            ?: run {
                logger.warn { "Embedding probe returned no result for $customerId/$vendor — keeping prior list" }
                return null
            }
        if (result.error == AUTH_FAILED_PROBE_ERROR) {
            logger.warn { "Embedding probe for $customerId/$vendor: the key failed authentication" }
            runCatching {
                embeddingModelCatalogRepository.putProbed(
                    customerId, vendor.name, emptyList(), keyVersion(storedKey), authFailed = true
                )
            }.onFailure { logger.warn(it) { "Failed to persist auth-failed verdict for $customerId/$vendor" } }
            refreshEntitlementsOnFlip(customerId, existing, authFailed = true)
            return EmbeddingCatalog.KeyCannotEmbed
        }
        if (result.error != null) {
            logger.warn { "Embedding probe for $customerId/$vendor errored — keeping prior list" }
            return null
        }

        // supported ∪ (previouslyValid ∩ inconclusive): keep models that only
        // failed transiently this round so a rate-limit blip can't drop them.
        val prev = existing?.takeIf { !it.authFailed }?.models.orEmpty().toSet()
        val merged = (result.supported.toSet() + result.inconclusive.filter { it in prev }).sorted()

        runCatching {
            embeddingModelCatalogRepository.putProbed(
                customerId, vendor.name, merged, keyVersion(storedKey), authFailed = false
            )
        }.onFailure { logger.warn(it) { "Failed to persist probed embedding models for $customerId/$vendor" } }
        refreshEntitlementsOnFlip(customerId, existing, authFailed = false)

        logger.info { "Probed ${merged.size} embedding models for $customerId/$vendor" }
        return EmbeddingCatalog.Models(merged)
    }

    /**
     * Whether a key can embed feeds the customer's embedding entitlement, so a
     * verdict that changed re-derives it. A refresh that fails leaves the flag
     * for the next credential change or probe.
     */
    private suspend fun refreshEntitlementsOnFlip(customerId: String, existing: ProbedModels?, authFailed: Boolean) {
        if ((existing?.authFailed ?: false) == authFailed) return
        try {
            customerEntitlementService.refresh(customerId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "Failed to refresh entitlements for $customerId after the embedding probe" }
        }
    }

    /** The customer's stored key for [vendor] as its ciphertext, or null when unset; never decrypted here. */
    suspend fun storedKeyFor(customerId: String, vendor: EmbeddingVendor): String? =
        customerCredentialsRepository.getCustomerApiKey(vendor.name, customerId)?.takeIf { it.isNotBlank() }

    /**
     * Fire-and-forget probe after a key is added/rotated, so the dropdown is
     * accurate by the time the customer opens the model picker.
     */
    fun probeOnKeyChangeAsync(customerId: String, vendor: EmbeddingVendor) {
        appScope.launch {
            runCatching {
                val storedKey = storedKeyFor(customerId, vendor) ?: return@runCatching
                val existing = embeddingModelCatalogRepository.getProbed(customerId, vendor.name)
                probeAndStore(customerId, vendor, storedKey, existing)
            }.onFailure { logger.warn(it) { "Post-key-add embedding probe failed for $customerId/$vendor" } }
        }
    }

    /**
     * Throws IllegalArgumentException if [modelName] is set but not embeddable by
     * this customer's key — the save-time gate. Blank clears/leaves a preference
     * and is always allowed. When the valid set can't be determined (probe infra
     * down, no cache) the save is allowed rather than blocked.
     */
    suspend fun assertModelSupported(customerId: String, modelName: String?) {
        if (modelName.isNullOrBlank()) return
        val vendor = vendorForModel(modelName)
            ?: invalidInput(KeyMessage.KEY_EMBEDDING_MODEL_UNKNOWN, "model" to modelName)
        val key = storedKeyFor(customerId, vendor)
            ?: invalidInput(KeyMessage.KEY_EMBEDDING_KEY_MISSING, "vendor" to vendor.name)
        val valid = when (val catalog = getCatalog(customerId, vendor, key)) {
            is EmbeddingCatalog.Models -> catalog.models
            EmbeddingCatalog.KeyCannotEmbed -> invalidInput(KeyMessage.KEY_EMBEDDING_KEY_CANNOT_EMBED, "vendor" to vendor.name)
            EmbeddingCatalog.Undetermined -> return // undetermined -> don't block
        }
        if (modelName !in valid) {
            invalidInput(
                KeyMessage.KEY_EMBEDDING_MODEL_UNSUPPORTED,
                "model" to modelName,
                "vendor" to vendor.name,
                "supported" to valid.joinToString(", ")
            )
        }
    }

    /**
     * True only when [modelName] can never work for this customer as things
     * stand: an unknown name, or a name the key's probed catalog doesn't
     * offer. A missing key, a key that can't embed, or an undetermined
     * catalog are fixable on the customer's side, so they return false.
     */
    suspend fun isModelUnusable(customerId: String, modelName: String): Boolean {
        val vendor = vendorForModel(modelName) ?: return true
        val key = storedKeyFor(customerId, vendor) ?: return false
        return when (val catalog = getCatalog(customerId, vendor, key)) {
            is EmbeddingCatalog.Models -> modelName !in catalog.models
            EmbeddingCatalog.KeyCannotEmbed, EmbeddingCatalog.Undetermined -> false
        }
    }

    /**
     * Re-probe every customer/vendor that has an embedding key. Lease-guarded so
     * only one proxy instance sweeps, and rate-limited to ~weekly via the lease
     * cooldown. Best-effort per row — one failure never aborts the rest.
     */
    suspend fun refreshAll() {
        if (!embeddingModelCatalogRepository.tryAcquireSweepLease(SWEEP_LEASE_MS)) {
            logger.info { "Embedding model sweep skipped: lease held (another instance, or <1 week since last sweep)" }
            return
        }
        var completed = false
        try {
            val vendorNames = EmbeddingVendor.entries.filter { it.embeds }.map { it.name }.toSet()
            val items = customerCredentialsRepository.scanEmbeddingKeyItems(vendorNames)
            logger.info { "Embedding model sweep starting: ${items.size} key row(s) to probe" }

            var probed = 0
            var skipped = 0
            for (item in items) {
                val customerId = item[CUSTOMER_ID_KEY]?.s()
                val vendorName = item[AI_VENDOR_KEY]?.s()
                val encrypted = item["apiKey"]?.s()
                val vendor = vendorName?.let { name -> EmbeddingVendor.entries.firstOrNull { it.name == name } }
                if (customerId == null || vendor == null || encrypted.isNullOrBlank()) {
                    skipped++; continue
                }
                val existing = runCatching { embeddingModelCatalogRepository.getProbed(customerId, vendor.name) }.getOrNull()
                val res = runCatching { probeAndStore(customerId, vendor, encrypted, existing) }.getOrNull()
                if (res != null) probed++ else skipped++
            }
            logger.info { "Embedding model sweep complete: $probed probed, $skipped skipped/failed" }
            completed = true
        } finally {
            // Only start the weekly cooldown when the sweep actually finished; a
            // crash leaves the short lease to expire so another instance retries.
            if (completed) embeddingModelCatalogRepository.markSweepComplete(SWEEP_COOLDOWN_MS)
        }
    }

    /** Sweep once at startup (if due), then weekly. Call from Application.module. */
    fun startWeeklyRefresh() {
        appScope.launch {
            while (true) {
                try {
                    refreshAll()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.error(e) { "Embedding model sweep failed — retrying at next interval" }
                }
                delay(REFRESH_INTERVAL_MS)
            }
        }
    }

    private fun isStale(lastProbedAt: Instant?): Boolean = isOlderThan(lastProbedAt, STALE_AFTER)

    private fun isOlderThan(at: Instant?, age: Duration): Boolean =
        at == null || Duration.between(at, Instant.now()) >= age
}
