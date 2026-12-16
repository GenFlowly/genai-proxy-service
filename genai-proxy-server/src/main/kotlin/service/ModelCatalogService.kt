package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.EmbeddingVendor
import com.genflowly.repository.ModelCatalogRepository
import com.genflowly.providers.RetrievalServerClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.VendorCatalogModel
import com.genflowly.models.api.VendorCatalogModelsResponse
import mu.KotlinLogging
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

private val logger = KotlinLogging.logger {}

/**
 * Keeps the AIModelCatalog DDB table in sync with the vendors' model APIs and
 * answers "what is this model's real output-token cap?" at request time.
 *
 * Refresh path (daily + on startup): for every vendor with an ACTIVE
 * platform LLM key in the key pool, ask the retrieval-server's
 * /models/metadata endpoint (which calls the vendor's own model-listing API)
 * and upsert the per-model token limits into DDB. Lookup path (hot): in-memory cache -> DDB GetItem, with negative
 * caching so unknown models don't hit DDB on every request.
 */
class ModelCatalogService(
    private val systemApiKeyService: SystemApiKeyService,
    private val modelCatalogRepository: ModelCatalogRepository,
    private val retrievalServerClient: RetrievalServerClient,
    private val clock: () -> Instant = Instant::now,
) {
    companion object {
        /** Used when the catalog has no entry for a model — safe across all vendors. */
        const val FALLBACK_MAX_TOKENS = 4096

        /**
         * Ceilings applied to the model's cap when the caller didn't ask for a
         * specific budget. Non-streaming requests risk vendor/HTTP timeouts on
         * very long generations, so they get a tighter ceiling.
         */
        const val STREAMING_DEFAULT_CEILING = 64_000
        const val NON_STREAMING_DEFAULT_CEILING = 16_384

        private const val CACHE_TTL_MS = 6 * 60 * 60 * 1000L
        private const val REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000L
    }

    private data class CacheEntry(val entry: ModelCatalogEntry?, val fetchedAt: Long)

    // Key "<vendor>#<model>"; a null entry is a cached "not in catalog"
    private val cache = ConcurrentHashMap<String, CacheEntry>()

    /** Refresh once at startup, then daily. Call from Application.module. */
    fun startDailyRefresh(scope: CoroutineScope) {
        scope.launch {
            while (true) {
                try {
                    refreshCatalog()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.error(e) { "Model catalog refresh failed — retrying at next interval" }
                }
                delay(REFRESH_INTERVAL_MS)
            }
        }
    }

    /**
     * Fetches per-model metadata for every vendor with an ACTIVE platform LLM
     * key and upserts it into the AIModelCatalog table, then prices every
     * other cataloged vendor from the provider catalog. With [only], just
     * that vendor: its key's metadata when it has one, else its catalog
     * prices; the embedding catalog is left alone.
     * Returns each vendor that stored models, with the count and the time
     * its rows carry.
     */
    suspend fun refreshCatalog(only: AIVendor? = null): List<VendorCatalogRefresh> {
        val catalogKeys = systemApiKeyService.catalogKeys().filter { only == null || it.vendor == only }
        if (catalogKeys.isEmpty() && only == null) {
            logger.warn { "Model catalog refresh: no ACTIVE platform LLM keys — vendor metadata skipped" }
        }
        val keysByVendor = catalogKeys.associateBy { it.vendor }

        val refreshed = linkedMapOf<AIVendor, VendorCatalogRefresh>()
        for (vendorMetadata in retrievalServerClient.fetchModelMetadata(catalogKeys.map { it.vendor to it.apiKey })) {
            val vendor = vendorMetadata.vendor
            if (vendorMetadata.error != null) {
                if (vendorMetadata.authFailed) {
                    flagRejectedSystemKey(vendor, keysByVendor[vendor], vendorMetadata.error)
                } else {
                    logger.warn {
                        "Model metadata fetch failed for ${vendor.name}: ${vendorMetadata.error} — keeping existing catalog rows"
                    }
                }
                continue
            }
            val entries = vendorMetadata.models
            if (entries.isEmpty()) continue
            val at = clock()
            modelCatalogRepository.saveModelCatalogEntries(vendor.name, entries, at)
            entries.forEach { entry ->
                cache[cacheKey(vendor, entry.model)] =
                    CacheEntry(entry, System.currentTimeMillis())
            }
            refreshed[vendor] = VendorCatalogRefresh(vendor, entries.size, at)
        }

        // Universal pricing floor: every cataloged vendor gets pricing rows
        // from the LiteLLM price map — no vendor API key needed. Vendors the
        // system-key sync covered THIS round are skipped so their richer rows
        // (live limits straight from the vendor's model API) are not
        // overwritten; a legacy vendor without a system key (e.g. GEMINI in
        // dev) falls back to the price map like everyone else.
        for (provider in retrievalServerClient.getProviderCatalog().providers) {
            val vendor = AIVendor.of(provider.id)
            if (only != null && vendor != only) continue
            if (vendor in refreshed) continue
            val entries = provider.models.mapNotNull { m ->
                if (m.inputCostPerMTok == null && m.outputCostPerMTok == null) return@mapNotNull null
                ModelCatalogEntry(
                    model = m.name,
                    maxOutputTokens = m.maxOutputTokens,
                    maxInputTokens = m.maxInputTokens,
                    inputCostPerMTok = m.inputCostPerMTok,
                    outputCostPerMTok = m.outputCostPerMTok,
                    cacheReadCostPerMTok = m.cacheReadCostPerMTok,
                    cacheWriteCostPerMTok = m.cacheWriteCostPerMTok,
                    inputAudioCostPerMTok = m.inputAudioCostPerMTok,
                    outputAudioCostPerMTok = m.outputAudioCostPerMTok,
                    cacheReadAudioCostPerMTok = m.cacheReadAudioCostPerMTok
                )
            }
            if (entries.isEmpty()) continue
            // BatchWriteItem rejects duplicate keys outright — dedupe defensively
            val deduped = entries.distinctBy { it.model }
            val at = clock()
            try {
                modelCatalogRepository.saveModelCatalogEntries(vendor.name, deduped, at)
            } catch (e: Exception) {
                // One provider's bad batch must not abort the other ~50
                logger.warn(e) { "Catalog pricing save failed for ${vendor.name} — skipping" }
                continue
            }
            deduped.forEach { entry ->
                cache[cacheKey(vendor, entry.model)] =
                    CacheEntry(entry, System.currentTimeMillis())
            }
            refreshed[vendor] = VendorCatalogRefresh(vendor, deduped.size, at)
        }

        if (only == null) refreshEmbeddingCatalog()

        logger.info { "Model catalog refreshed${only?.let { " for ${it.name}" }.orEmpty()}: ${refreshed.values.associate { it.vendor.name to it.modelsStored }}" }
        return refreshed.values.toList()
    }

    /**
     * Every chat model the provider catalog lists for [provider], with the
     * context and rates the AIModelCatalog holds for it (one Query on the
     * vendor's rows), falling back to the provider catalog's own figures for
     * a model without a row. `ratesAsOf` is the newest row's refresh time.
     */
    suspend fun vendorModels(provider: ProviderInfo): VendorCatalogModelsResponse {
        val rows = modelCatalogRepository.listVendorRates(AIVendor.of(provider.id).name).associateBy { it.model }
        val models = provider.models.map { model ->
            val row = rows[model.name]
            VendorCatalogModel(
                name = model.name,
                supportsTools = model.supportsTools,
                supportsVision = model.supportsVision,
                supportsPdfInput = model.supportsPdfInput,
                maxInputTokens = row?.maxInputTokens ?: model.maxInputTokens,
                inputCostPerMTok = row?.inputCostPerMTok ?: model.inputCostPerMTok,
                outputCostPerMTok = row?.outputCostPerMTok ?: model.outputCostPerMTok,
            )
        }
        val ratesAsOf = provider.models
            .mapNotNull { model -> rows[model.name]?.updatedAt?.let { runCatching { Instant.parse(it) }.getOrNull() } }
            .maxOrNull()
        return VendorCatalogModelsResponse(vendor = provider.id, models = models, ratesAsOf = ratesAsOf?.toString())
    }

    /**
     * The vendor rejected a platform key outright. Flag it INVALID so the
     * admin panel shows it needs rotating and the pool stops handing it out.
     */
    private suspend fun flagRejectedSystemKey(vendor: AIVendor, key: CatalogKey?, error: String) {
        val flagged = key != null && try {
            systemApiKeyService.markRejected(key.keyId, "Rejected by the vendor during the model catalog refresh")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn(e) { "Could not mark the ${vendor.name} system API key invalid" }
            false
        }
        logger.error {
            "Platform ${vendor.name} key ${key?.keyId} rejected by the vendor: $error" +
                    if (flagged) " — marked INVALID, rotate it in the admin panel" else ""
        }
    }

    // Provider-id (retrieval-server /embedding-providers, LiteLLM-shaped) ->
    // the EmbeddingVendor this codebase keys embedding rows/credentials under.
    // AIVendor.of() is NOT used here: it lowercases to "voyage", inconsistent
    // with AIVendor.EMBEDDING_ONLY_NAMES and every other place Voyage is keyed
    // (CustomerVendorApiKeys, CustomerEmbeddingModels).
    private val embeddingProviderToVendor = mapOf(
        "voyage" to EmbeddingVendor.VOYAGE,
        "openai" to EmbeddingVendor.OPENAI
    )

    /**
     * Seeds AIModelCatalog with embedding-model pricing (Voyage/OpenAI) from
     * the retrieval server's /embedding-providers, the embedding-mode
     * counterpart of the chat-model sync above. Own failure boundary: an
     * embedding-pricing fetch failure must not abort the (unrelated) chat
     * catalog refresh this is called from.
     */
    private suspend fun refreshEmbeddingCatalog() {
        try {
            val catalog = retrievalServerClient.getEmbeddingProviderCatalog()
            var stored = 0
            for (provider in catalog.providers) {
                val vendor = embeddingProviderToVendor[provider.id]
                if (vendor == null) {
                    logger.debug { "Skipping unmapped embedding provider: ${provider.id}" }
                    continue
                }
                val entries = provider.models.mapNotNull { m ->
                    if (m.inputCostPerMTok == null) return@mapNotNull null
                    ModelCatalogEntry(
                        model = m.name,
                        maxOutputTokens = null,
                        maxInputTokens = null,
                        inputCostPerMTok = m.inputCostPerMTok
                    )
                }
                if (entries.isEmpty()) continue
                modelCatalogRepository.saveModelCatalogEntries(vendor.name, entries)
                stored += entries.size
            }
            logger.info { "Embedding model catalog refreshed: $stored entries" }
        } catch (e: Exception) {
            logger.warn(e) { "Embedding model catalog refresh failed — keeping existing catalog rows" }
        }
    }

    /**
     * The catalog row for a model (limits + pricing), or null when unknown.
     * Serves from the in-memory cache, falling back to a DDB GetItem.
     */
    suspend fun getCatalogEntry(vendor: AIVendor, model: String): ModelCatalogEntry? {
        val key = cacheKey(vendor, model)
        val cached = cache[key]
        if (cached != null && System.currentTimeMillis() - cached.fetchedAt < CACHE_TTL_MS) {
            return cached.entry
        }
        val entry = try {
            // Alias model ids (e.g. "claude-opus-4-5") often aren't in the
            // LiteLLM-sourced catalog, which lists dated snapshots — fall back
            // to the newest dated variant (identical limits and pricing).
            modelCatalogRepository.getModelCatalogEntry(vendor.name, model)
                ?: modelCatalogRepository.findLatestDatedVariant(vendor.name, model)?.also {
                    logger.info { "Catalog: alias ${vendor.name}/$model resolved to dated variant ${it.model}" }
                }
        } catch (e: Exception) {
            logger.warn(e) { "Model catalog lookup failed for ${vendor.name}/$model" }
            // Don't poison the negative cache on transient DDB errors
            return cached?.entry
        }
        cache[key] = CacheEntry(entry, System.currentTimeMillis())
        return entry
    }

    /** The model's output-token cap from the catalog, or null when unknown. */
    suspend fun getMaxOutputTokens(vendor: AIVendor, model: String): Int? =
        getCatalogEntry(vendor, model)?.maxOutputTokens

    /**
     * The max_tokens value to send to the vendor for this request.
     *
     * - Explicit [requested] budgets are honored but clamped to the model's
     *   real cap so oversized requests don't 400 at the vendor.
     * - Without a request, the model's cap is used, bounded by a
     *   streaming/non-streaming ceiling (very long non-streaming generations
     *   risk HTTP timeouts).
     * - Unknown models fall back to [FALLBACK_MAX_TOKENS].
     */
    suspend fun resolveMaxTokens(
        vendor: AIVendor,
        model: String,
        requested: Int?,
        streaming: Boolean
    ): Int {
        val cap = getMaxOutputTokens(vendor, model)
        val resolved = when {
            requested != null -> cap?.coerceAtMost(requested) ?: requested
            cap != null -> cap.coerceAtMost(
                if (streaming) STREAMING_DEFAULT_CEILING else NON_STREAMING_DEFAULT_CEILING
            )
            else -> FALLBACK_MAX_TOKENS
        }
        logger.debug {
            "Resolved maxTokens for ${vendor.name}/$model: requested=$requested cap=$cap streaming=$streaming -> $resolved"
        }
        return resolved
    }

    private fun cacheKey(vendor: AIVendor, model: String) = "${vendor.name}#$model"
}

/** One vendor of a catalog refresh: how many models it stored and the time its rows carry. */
data class VendorCatalogRefresh(val vendor: AIVendor, val modelsStored: Int, val refreshedAt: Instant)
