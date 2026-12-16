package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.AIVendor
import com.genflowly.models.api.AIVendorModelList
import com.genflowly.models.api.AllowedVendor
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.toProviderString
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.StoredVendorAllowlist
import mu.KotlinLogging
import java.time.Instant

private val logger = KotlinLogging.logger {}

/**
 * The allowlist in force: which vendors customers see and, per vendor, which
 * of its models. [vendorIds] null means every vendor; a vendor without an
 * entry in [models] shows every model its catalog lists, and so does a vendor
 * none of whose listed models the catalog still has (a model list never
 * hides a vendor's every model).
 */
data class VendorAllowlist(
    val vendorIds: Set<String>?,
    val models: Map<String, Set<String>> = emptyMap(),
    val updatedAt: String? = null,
    val updatedBy: String? = null,
) {
    val configured: Boolean get() = vendorIds != null

    fun allowsVendor(providerId: String): Boolean = vendorIds == null || providerId.lowercase() in vendorIds

    /** The models customers may pick from [providerId]; null when every model is allowed. */
    fun modelsOf(providerId: String): Set<String>? = models[providerId.lowercase()]

    /** [catalog] as customers see it: allowed vendors only, each with its allowed models. */
    fun filter(catalog: ProviderCatalogResponse): ProviderCatalogResponse {
        if (vendorIds == null && models.isEmpty()) return catalog
        return catalog.copy(
            providers = catalog.providers
                .filter { allowsVendor(it.id) }
                .map { provider ->
                    val allowed = modelsOf(provider.id) ?: return@map provider
                    val kept = provider.models.filter { it.name in allowed }
                    if (kept.isEmpty()) provider else provider.copy(models = kept)
                }
        )
    }

    /** Each vendor's model list narrowed to its allowed models (as [filter] narrows); vendors are left as they are. */
    fun filterModelLists(lists: List<AIVendorModelList>): List<AIVendorModelList> {
        if (models.isEmpty()) return lists
        return lists.map { list ->
            val allowed = modelsOf(list.aiVendor.toProviderString()) ?: return@map list
            val kept = list.modelsList.filter { it in allowed }
            if (kept.isEmpty()) list else list.copy(modelsList = kept)
        }
    }

    companion object {
        /** Never saved, saved empty, or unreadable: every vendor with every model. */
        val OPEN = VendorAllowlist(vendorIds = null)
    }
}

/**
 * Admin-curated allowlist of AI vendors, and of each vendor's models, that
 * customers may see and use in the react-app (Model API Keys dropdown,
 * key-status cards, sidebar widget, model pickers, agent editor).
 *
 * Semantics: entries are provider catalog ids (LiteLLM ids — "openai",
 * "anthropic", "xai", ...). An allowlist that was never configured, or that
 * is empty, means ALL vendors are allowed — an accidental lockout of every
 * customer must not be one unchecked box away. Likewise a vendor with no
 * model list shows all of its models.
 */
class VendorAllowlistService(
    private val customerProfileRepository: CustomerProfileRepository,
    /** Bumps VENDOR_ALLOWLIST on save, so the admin panel's cached list goes stale. */
    private val cacheVersionService: CacheVersionService? = null,
    private val clock: () -> Instant = Instant::now,
) {
    @Volatile
    private var cache: Pair<Long, VendorAllowlist>? = null

    /** The allowlist in force, read at most once per [CACHE_TTL_MS] per process. */
    suspend fun current(): VendorAllowlist {
        val now = System.currentTimeMillis()
        cache?.let { (fetchedAt, allowlist) -> if (now - fetchedAt < CACHE_TTL_MS) return allowlist }
        val allowlist = runCatching { customerProfileRepository.getVendorAllowlist() }
            .onFailure { logger.warn(it) { "Vendor allowlist read failed — treating as all-allowed" } }
            .getOrNull()
            ?.let(::toAllowlist)
            ?: VendorAllowlist.OPEN
        cache = now to allowlist
        return allowlist
    }

    /**
     * The stored allowlist read now, for the admin page: its ETag is the
     * VENDOR_ALLOWLIST version, so the body must not be another instance's
     * cached copy from before the last save. A failed read throws rather than
     * showing the admin "everything allowed". Refreshes the cache too.
     */
    suspend fun fresh(): VendorAllowlist {
        val allowlist = customerProfileRepository.getVendorAllowlist()?.let(::toAllowlist) ?: VendorAllowlist.OPEN
        cache = System.currentTimeMillis() to allowlist
        return allowlist
    }

    /**
     * Saves [allowed] after checking every vendor and model against
     * [catalog]: an unknown vendor is ADMIN_VENDOR_IDS_UNKNOWN, a model its
     * vendor doesn't list is ADMIN_VENDOR_MODELS_UNKNOWN. Ids are lowercased,
     * names trimmed and both deduplicated; a vendor named twice keeps the
     * models of both. Returns what was stored.
     */
    suspend fun save(allowed: List<AllowedVendor>, catalog: ProviderCatalogResponse, updatedBy: String): VendorAllowlist {
        val catalogModels = catalog.providers.associate { provider -> provider.id to provider.models.map { it.name }.toSet() }
        val merged = linkedMapOf<String, LinkedHashSet<String>>()
        allowed.forEach { vendor ->
            val id = vendor.id.trim().lowercase()
            if (id.isEmpty()) return@forEach
            merged.getOrPut(id) { linkedSetOf() } += vendor.models.map { it.trim() }.filter { it.isNotEmpty() }
        }

        val unknownVendors = merged.keys.filter { it !in catalogModels }
        if (unknownVendors.isNotEmpty()) {
            invalidInput(AdminMessage.ADMIN_VENDOR_IDS_UNKNOWN, "vendorIds" to quoted(unknownVendors))
        }
        merged.forEach { (id, models) ->
            val unknownModels = models.filter { it !in catalogModels.getValue(id) }
            if (unknownModels.isNotEmpty()) {
                invalidInput(AdminMessage.ADMIN_VENDOR_MODELS_UNKNOWN, "vendor" to id, "models" to quoted(unknownModels))
            }
        }

        val vendorModels = merged.filterValues { it.isNotEmpty() }.mapValues { (_, models) -> models.toList() }
        val now = clock()
        customerProfileRepository.saveVendorAllowlist(merged.keys.toList(), vendorModels, updatedBy, now)
        cache = null
        cacheVersionService?.bumpSystem(CacheVersionRepository.Resource.VENDOR_ALLOWLIST)
        return toAllowlist(StoredVendorAllowlist(merged.keys.toList(), vendorModels, now.toString(), updatedBy))
    }

    /** Whether a vendor (by AIVendor id or catalog id) is visible to customers. */
    suspend fun isAllowed(vendor: AIVendor): Boolean = current().allowsVendor(vendor.toProviderString())

    private fun toAllowlist(stored: StoredVendorAllowlist): VendorAllowlist {
        val ids = stored.allowedVendors.map { it.lowercase() }.filter { it.isNotEmpty() }.toSet()
        if (ids.isEmpty()) return VendorAllowlist(null, updatedAt = stored.updatedAt, updatedBy = stored.updatedBy)
        return VendorAllowlist(
            vendorIds = ids,
            models = stored.vendorModels
                .mapKeys { it.key.lowercase() }
                .filterKeys { it in ids }
                .mapValues { it.value.toSet() }
                .filterValues { it.isNotEmpty() },
            updatedAt = stored.updatedAt,
            updatedBy = stored.updatedBy,
        )
    }

    /** At most [MAX_NAMED] of [values], each cut to [MAX_NAME_LENGTH], for an error message. */
    private fun quoted(values: List<String>): String {
        val named = values.take(MAX_NAMED).joinToString(", ") { it.take(MAX_NAME_LENGTH) }
        return if (values.size > MAX_NAMED) "$named, …" else named
    }

    companion object {
        // Admin saves must show up promptly without a DDB read per request
        private const val CACHE_TTL_MS = 30_000L
        private const val MAX_NAMED = 10
        private const val MAX_NAME_LENGTH = 64
    }
}
