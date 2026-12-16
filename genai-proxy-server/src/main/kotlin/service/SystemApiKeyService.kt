package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.notFound
import com.genflowly.models.AIVendor
import com.genflowly.models.AIVendorAPIKeyStatus
import com.genflowly.models.APIKeyStatus
import com.genflowly.models.CreateSystemApiKeyRequest
import com.genflowly.models.RetireSystemApiKeyRequest
import com.genflowly.models.RotateSystemApiKeyRequest
import com.genflowly.models.RotateSystemApiKeyResponse
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemApiKeyKindGroup
import com.genflowly.models.SystemApiKeyListResponse
import com.genflowly.models.SystemApiKeyModelUsage
import com.genflowly.models.SystemApiKeyPatch
import com.genflowly.models.SystemApiKeyUsageDay
import com.genflowly.models.SystemApiKeyUsageResponse
import com.genflowly.models.SystemApiKeyUsageSummary
import com.genflowly.models.SystemApiKeyUsageTotals
import com.genflowly.models.SystemApiKeyVendorGroup
import com.genflowly.models.SystemApiKeyView
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.SystemVendorApiKeyInfo
import com.genflowly.models.ValidateSystemApiKeyResponse
import com.genflowly.models.toProviderString
import com.genflowly.models.toView
import com.genflowly.di.AppScope
import com.genflowly.observability.Metrics
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.ZillizRestClient
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.SystemApiKeyUsageRepository
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemApiKeysRepository.Companion.COLLECTION_COUNT
import com.genflowly.repository.SystemApiKeysRepository.Companion.ENCRYPTED_KEY
import com.genflowly.repository.SystemApiKeysRepository.Companion.INVALID_AT
import com.genflowly.repository.SystemApiKeysRepository.Companion.INVALID_REASON
import com.genflowly.repository.SystemApiKeysRepository.Companion.KEY_LAST4
import com.genflowly.repository.SystemApiKeysRepository.Companion.LABEL
import com.genflowly.repository.SystemApiKeysRepository.Companion.LOCKED_MODEL
import com.genflowly.repository.SystemApiKeysRepository.Companion.RETIRE_AT
import com.genflowly.repository.SystemApiKeysRepository.Companion.TIER
import com.genflowly.repository.SystemApiKeysRepository.Companion.UPDATED_AT
import com.genflowly.repository.SystemApiKeysRepository.Companion.UPDATED_BY
import com.genflowly.repository.SystemApiKeysRepository.Companion.VALIDATED_AT
import com.genflowly.repository.SystemKeyTransition
import com.genflowly.repository.SystemVendorApiKeysRepository
import com.genflowly.utils.SecretRedaction
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** The vendor refused a key on validation; [detail] is its reason, passed through [SecretRedaction]. */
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
 * LLM and EMBEDDING keys are stored today, and VECTOR_DB clusters (see
 * "Vector DB clusters" below); CONNECTOR keys are refused with
 * UNSUPPORTED_KIND until their task lands.
 */
class SystemApiKeyService(
    private val kmsProvider: KMSProvider,
    private val repository: SystemApiKeysRepository,
    private val legacyRepository: SystemVendorApiKeysRepository,
    private val pool: PlatformKeyPool,
    private val retrievalServerClient: RetrievalServerClient,
    private val cacheVersionService: CacheVersionService? = null,
    private val clock: Clock = Clock.systemUTC(),
    /** Per-key usage for the list and the usage endpoint; without it keys list with no usage. */
    private val usageRepository: SystemApiKeyUsageRepository? = null,
    private val newKeyId: () -> String = { KEY_ID_PREFIX + UUID.randomUUID().toString().replace("-", "").take(24) },
    /** Checks VECTOR_DB clusters; without it they are refused with UNSUPPORTED_KIND. */
    private val zilliz: ZillizRestClient? = null,
) {
    private class CachedUsage<T>(val window: Long, val value: T)

    private val summaryCache = ConcurrentHashMap<String, CachedUsage<SystemApiKeyUsageSummary>>()
    private val reportCache = ConcurrentHashMap<String, CachedUsage<SystemApiKeyUsageResponse>>()

    // ─── Admin list ──────────────────────────────────────────────────────────

    /**
     * Every key of [kind] (all kinds when null), grouped by kind then vendor,
     * each with its last-30-days and month-to-date usage. Reads the pool,
     * plus one SystemApiKeyUsage Query per key, run in parallel and cached
     * for the current [usageWindow].
     */
    suspend fun listKeys(kind: SystemKeyKind?): SystemApiKeyListResponse {
        pool.awaitLoaded(LIST_LOAD_WAIT)
        val kinds = kind?.let(::listOf) ?: SystemKeyKind.entries
        val rows = pool.keys(kind)
        val usage = usageSummaries(rows)
        val groups = kinds.map { k ->
            SystemApiKeyKindGroup(
                kind = k,
                vendors = rows.filter { it.kind == k }
                    .groupBy { it.aiVendor }
                    .toSortedMap()
                    .map { (vendor, keys) ->
                        SystemApiKeyVendorGroup(vendor, keys.sortedWith(LIST_ORDER).map { it.toView(usage[it.keyId]) })
                    },
            )
        }
        return SystemApiKeyListResponse(
            kinds = groups,
            apiKeyStatuses = if (kind == null) getSystemApiKeyStatusList() else null,
        )
    }

    /**
     * The usage cache's current window: usage read in it is served until it
     * ends ([USAGE_CACHE_TTL]). Part of the list's ETag, so a repeat request
     * in the same window is a 304 and the next window brings fresh numbers.
     */
    fun usageWindow(): Long = clock.millis() / USAGE_CACHE_TTL.toMillis()

    /**
     * [keyId]'s usage over the last [days] UTC days, today included: one row
     * per day (zeros included) and the split by model. One Query on
     * SystemApiKeyUsage, cached for the current [usageWindow].
     */
    suspend fun usage(keyId: String, days: Int): SystemApiKeyUsageResponse {
        if (days !in 1..MAX_USAGE_DAYS) invalidInput(AdminMessage.ADMIN_KEY_USAGE_DAYS_INVALID, "max" to MAX_USAGE_DAYS)
        if (!KEY_ID_PATTERN.matches(keyId)) notFound(AdminMessage.ADMIN_KEY_NOT_FOUND, "keyId" to keyId.take(MAX_ECHO))
        pool.awaitLoaded(LIST_LOAD_WAIT)
        if (pool.get(keyId) == null && repository.get(keyId, consistent = false) == null) {
            notFound(AdminMessage.ADMIN_KEY_NOT_FOUND, "keyId" to keyId)
        }
        val window = usageWindow()
        val cacheKey = "$keyId#$days"
        reportCache[cacheKey]?.takeIf { it.window == window }?.let { return it.value }

        val today = LocalDate.ofInstant(clock.instant(), ZoneOffset.UTC)
        val from = today.minusDays(days - 1L)
        val rows = usageRepository?.queryDays(keyId, from.toString(), today.toString()).orEmpty().associateBy { it.day }
        val daily = (0 until days).map { offset ->
            val date = from.plusDays(offset.toLong()).toString()
            SystemApiKeyUsageDay(date, rows[date]?.totals ?: SystemApiKeyUsageTotals())
        }
        val byModel = rows.values.flatMap { it.byModel.entries }
            .groupBy({ it.key }, { it.value })
            .map { (model, totals) -> SystemApiKeyModelUsage(model, totals.reduce(SystemApiKeyUsageTotals::plus)) }
            .sortedWith(compareByDescending<SystemApiKeyModelUsage> { it.totals.costUsd }.thenBy { it.model })
        val report = SystemApiKeyUsageResponse(
            keyId = keyId,
            days = days,
            from = from.toString(),
            to = today.toString(),
            totals = daily.map { it.totals }.fold(SystemApiKeyUsageTotals(), SystemApiKeyUsageTotals::plus),
            daily = daily,
            byModel = byModel,
        )
        if (reportCache.size >= MAX_CACHED_REPORTS) reportCache.clear()
        reportCache[cacheKey] = CachedUsage(window, report)
        return report
    }

    /**
     * Last-30-days and month-to-date usage per key: one Query per key over the
     * longer of the two windows, at most [USAGE_QUERY_PARALLELISM] at a time,
     * cached for the current [usageWindow]. A key whose read fails lists
     * without usage.
     */
    private suspend fun usageSummaries(keys: List<SystemApiKey>): Map<String, SystemApiKeyUsageSummary> {
        val usage = usageRepository ?: return emptyMap()
        val window = usageWindow()
        val today = LocalDate.ofInstant(clock.instant(), ZoneOffset.UTC)
        val last30From = today.minusDays(29)
        val monthFrom = today.withDayOfMonth(1)
        val from = minOf(last30From, monthFrom)
        val gate = Semaphore(USAGE_QUERY_PARALLELISM)
        val summaries = coroutineScope {
            keys.map { key ->
                async {
                    summaryCache[key.keyId]?.takeIf { it.window == window }?.let { return@async key.keyId to it.value }
                    try {
                        val days = gate.withPermit { usage.queryTotals(key.keyId, from.toString(), today.toString()) }
                        fun sum(since: LocalDate) = days.filter { (day, _) -> day >= since.toString() }
                            .map { it.second }.fold(SystemApiKeyUsageTotals(), SystemApiKeyUsageTotals::plus)
                        val summary = SystemApiKeyUsageSummary(last30Days = sum(last30From), monthToDate = sum(monthFrom))
                        summaryCache[key.keyId] = CachedUsage(window, summary)
                        key.keyId to summary
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        logger.warn { "Usage of platform key ${key.keyId} not read (${e.javaClass.simpleName})" }
                        null
                    }
                }
            }.awaitAll()
        }
        return summaries.filterNotNull().toMap()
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
        if (kind == SystemKeyKind.VECTOR_DB) return createCluster(request, adminId)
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
        if (row.kind == SystemKeyKind.VECTOR_DB) return validateCluster(row, adminId)
        val apiKey = pool.secretOf(row)
        val result = retrievalServerClient.validateProviderKeyDetailed(row.aiVendor, apiKey)
        if (result.unavailable) throw KeyValidationUnavailableException()
        val detail = SecretRedaction.redact(result.error, apiKey)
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

    // ─── Rotation and retirement ─────────────────────────────────────────────

    /**
     * Replaces [keyId] with a new key: the new one is checked against the
     * vendor, then stored ACTIVE with the old key's kind, vendor, tier and
     * lock and the next "-nn" label, while the old one becomes RETIRING for
     * [RotateSystemApiKeyRequest.graceDays] (default 7), so traffic moves to
     * the new key at once and calls already running on the old one finish.
     * A STANDBY or INVALID key, or a grace period of 0, is RETIRED at once.
     * Both writes happen in one transaction.
     */
    suspend fun rotate(keyId: String, request: RotateSystemApiKeyRequest, adminId: String): RotateSystemApiKeyResponse {
        val graceDays = graceDays(request.graceDays)
        val apiKey = cleanApiKey(request.apiKey)
        val old = load(keyId)
        requireStorable(old.kind)
        if (old.status !in ROTATABLE) conflict(AdminMessage.ADMIN_KEY_NOT_ROTATABLE, "status" to old.status.name)
        if (old.kind == SystemKeyKind.VECTOR_DB) return rotateClusterToken(old, apiKey, adminId)
        checkWithVendor(old.aiVendor, apiKey)

        val now = clock.instant()
        val newRow = SystemApiKey(
            keyId = newKeyId(),
            kind = old.kind,
            aiVendor = old.aiVendor,
            label = nextLabel(old.kind, old.aiVendor, old.label.replace(NUMBERED_LABEL, "")),
            keyLast4 = apiKey.takeLast(4),
            encryptedKey = kmsProvider.encrypt(apiKey),
            tier = old.tier,
            status = SystemKeyStatus.ACTIVE,
            lockedModel = old.lockedModel,
            validatedAt = now.toString(),
            createdAt = now.toString(),
            createdBy = adminId,
            updatedAt = now.toString(),
            updatedBy = adminId,
        )
        val retirement = retirement(old, graceDays, immediately = false, now, adminId)
        if (!repository.rotate(newRow, old.keyId, old.aiVendor, retirement)) conflict(AdminMessage.ADMIN_KEY_CHANGED)
        val previous = old.copy(
            status = retirement.to,
            retireAt = retirement.set[RETIRE_AT],
            updatedAt = now.toString(),
            updatedBy = adminId,
        )
        pool.upsert(newRow, apiKey)
        pool.upsert(previous)
        bump()
        logger.info { "Admin $adminId rotated platform key ${old.keyId} to ${newRow.keyId} (${previous.status})" }
        return RotateSystemApiKeyResponse(newRow.toView(), previous.toView())
    }

    /**
     * Retires [keyId]: an ACTIVE key becomes RETIRING for the grace period
     * (default 7 days) and keeps serving until the sweep retires it; with
     * [RetireSystemApiKeyRequest.now], a grace period of 0, or a key that
     * serves nothing (STANDBY, INVALID), it is RETIRED at once. Retiring a
     * retired key, or a RETIRING one without `now`, changes nothing. A
     * VECTOR_DB cluster is refused while customers are assigned to it or it
     * holds rows, and its status change is conditional on no customer
     * having been assigned meanwhile.
     */
    suspend fun retire(keyId: String, request: RetireSystemApiKeyRequest, adminId: String): SystemApiKeyView {
        val graceDays = graceDays(request.graceDays)
        val row = load(keyId)
        if (row.status == SystemKeyStatus.RETIRED) return row.toView()
        if (row.status == SystemKeyStatus.RETIRING && !request.now) return row.toView()
        val cluster = row.kind == SystemKeyKind.VECTOR_DB
        if (cluster) requireClusterRetirable(row)
        val change = retirement(row, graceDays, immediately = request.now, clock.instant(), adminId)
            .copy(requireNoAssignedCustomers = cluster)
        val updated = repository.transition(keyId, row.aiVendor, change) ?: run {
            val assigned = if (cluster) repository.get(keyId)?.assignedCustomers ?: 0 else 0
            if (assigned > 0) conflict(AdminMessage.ADMIN_VECTOR_DB_CLUSTER_IN_USE, "customers" to assigned)
            conflict(AdminMessage.ADMIN_KEY_CHANGED)
        }
        pool.upsert(updated)
        bump()
        return updated.toView()
    }

    /**
     * Moves every RETIRING key past its retireAt to RETIRED: one kindIndex
     * Query per kind, then one conditional write per due key. Returns how
     * many it retired. Until it runs, the pool already skips such keys.
     */
    suspend fun sweepRetired(): Int {
        val now = clock.instant().toString()
        var retired = 0
        for (kind in SystemKeyKind.entries) {
            for ((keyId, vendor) in repository.queryRetiringDue(kind, now)) {
                val updated = repository.transition(
                    keyId, vendor,
                    SystemKeyTransition(
                        from = setOf(SystemKeyStatus.RETIRING),
                        to = SystemKeyStatus.RETIRED,
                        set = mapOf(UPDATED_AT to now, UPDATED_BY to PlatformKeyPool.SYSTEM_ACTOR),
                    ),
                ) ?: continue
                pool.upsert(updated)
                retired++
            }
        }
        if (retired > 0) {
            bump()
            logger.info { "Retirement sweep: $retired platform key(s) RETIRED" }
        }
        Metrics.count("platform_key_retired_total", retired.toDouble())
        return retired
    }

    /** Runs [sweepRetired] a few minutes after boot, then every [interval]. A failed run only logs. */
    fun startRetirementSweep(
        appScope: AppScope,
        interval: Duration = Duration.ofHours(24),
        firstRunAfter: Duration = Duration.ofMinutes(5),
    ): Job = appScope.launch {
        delay(firstRunAfter.toMillis())
        while (isActive) {
            try {
                sweepRetired()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn { "Retirement sweep failed (${e.javaClass.simpleName}); the next run tries again" }
            }
            delay(interval.toMillis())
        }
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

    // ─── Vector DB clusters ──────────────────────────────────────────────────
    // A VECTOR_DB row is a platform Zilliz cluster shared by PAYGO customers
    // (encoding_library.utils.platform_vector_db assigns them): the token is
    // encryptedKey, the endpoint encryptedEndpoint, both secrets; endpointHint
    // is all the panel shows of the endpoint. Customers stay on the cluster
    // they were assigned to, so a cluster's token rotates in place and a
    // cluster with customers or rows is never retired.

    /** Checks [request]'s endpoint and token against the cluster, then stores it ACTIVE. */
    private suspend fun createCluster(request: CreateSystemApiKeyRequest, adminId: String): SystemApiKeyView {
        val client = zilliz ?: invalidInput(AdminMessage.UNSUPPORTED_KIND, "kind" to SystemKeyKind.VECTOR_DB.name)
        val vendor = normalizeVendor(SystemKeyKind.VECTOR_DB, request.aiVendor)
        val tier = parseTier(request.tier)
        val token = cleanApiKey(request.apiKey)
        val label = request.label?.let(::cleanLabel)
        request.lockedModel?.trim()?.takeIf { it.isNotEmpty() }?.let { requireListedModel(SystemKeyKind.VECTOR_DB, vendor, it) }
        val endpoint = request.endpoint?.let(client::normalizeEndpoint)
            ?: invalidInput(AdminMessage.ADMIN_VECTOR_DB_ENDPOINT_INVALID)
        requireNewEndpoint(endpoint)
        val collections = checkCluster(vendor, endpoint, token)

        val now = clock.instant().toString()
        val row = SystemApiKey(
            keyId = newKeyId(),
            kind = SystemKeyKind.VECTOR_DB,
            aiVendor = vendor,
            label = label ?: nextLabel(SystemKeyKind.VECTOR_DB, vendor, "$vendor-${tier.name.lowercase()}"),
            keyLast4 = token.takeLast(4),
            encryptedKey = kmsProvider.encrypt(token),
            tier = tier,
            status = SystemKeyStatus.ACTIVE,
            validatedAt = now,
            createdAt = now,
            createdBy = adminId,
            updatedAt = now,
            updatedBy = adminId,
            encryptedEndpoint = kmsProvider.encrypt(endpoint),
            endpointHint = endpointHint(endpoint),
            collectionCount = collections.size.toLong(),
        )
        check(repository.putIfAbsent(row)) { "SystemApiKeys already holds ${row.keyId}" }
        pool.upsert(row, token)
        bump()
        logger.info { "Admin $adminId stored platform vector DB cluster ${row.keyId} (${row.tier})" }
        return row.toView()
    }

    /**
     * Lists the cluster's collections with its stored endpoint and token. A
     * refusal makes it INVALID (it keeps serving the customers on it; new
     * ones skip it); an INVALID cluster that answers again becomes ACTIVE.
     */
    private suspend fun validateCluster(row: SystemApiKey, adminId: String): ValidateSystemApiKeyResponse {
        val client = zilliz ?: invalidInput(AdminMessage.UNSUPPORTED_KIND, "kind" to SystemKeyKind.VECTOR_DB.name)
        val token = pool.secretOf(row)
        val endpoint = clusterEndpoint(row)
        val result = client.listCollections(endpoint, token)
        if (result.outcome == ZillizRestClient.Outcome.UNAVAILABLE) throw KeyValidationUnavailableException()
        val valid = result.outcome == ZillizRestClient.Outcome.OK
        val now = clock.instant().toString()
        val change = if (valid) {
            SystemKeyTransition(
                from = setOf(row.status),
                to = if (row.status == SystemKeyStatus.INVALID) SystemKeyStatus.ACTIVE else row.status,
                set = mapOf(VALIDATED_AT to now, UPDATED_AT to now, UPDATED_BY to adminId),
                setNumbers = mapOf(COLLECTION_COUNT to result.value.orEmpty().size.toLong()),
                remove = if (row.status == SystemKeyStatus.INVALID) setOf(INVALID_AT, INVALID_REASON) else emptySet(),
            )
        } else {
            SystemKeyTransition(
                from = setOf(row.status),
                to = SystemKeyStatus.INVALID,
                set = mapOf(
                    INVALID_AT to now,
                    INVALID_REASON to "Rejected by the cluster on validation: ${result.reason}".take(PlatformKeyPool.MAX_REASON_LENGTH),
                    UPDATED_AT to now,
                    UPDATED_BY to adminId,
                ),
            )
        }
        val updated = repository.transition(row.keyId, row.aiVendor, change) ?: conflict(AdminMessage.ADMIN_KEY_CHANGED)
        pool.upsert(updated, token.takeIf { valid })
        bump()
        return ValidateSystemApiKeyResponse(updated.toView(), valid, if (valid) null else result.reason)
    }

    /**
     * Replaces the cluster's token on the same row, once the cluster accepts
     * it: the customers assigned to it stay, and every process picks the new
     * token up with its next pool load. An INVALID cluster becomes ACTIVE.
     */
    private suspend fun rotateClusterToken(old: SystemApiKey, token: String, adminId: String): RotateSystemApiKeyResponse {
        if (zilliz == null) invalidInput(AdminMessage.UNSUPPORTED_KIND, "kind" to SystemKeyKind.VECTOR_DB.name)
        val collections = checkCluster(old.aiVendor, clusterEndpoint(old), token)
        val now = clock.instant().toString()
        val updated = repository.transition(
            old.keyId, old.aiVendor,
            SystemKeyTransition(
                from = setOf(old.status),
                to = if (old.status == SystemKeyStatus.INVALID) SystemKeyStatus.ACTIVE else old.status,
                set = mapOf(
                    ENCRYPTED_KEY to kmsProvider.encrypt(token),
                    KEY_LAST4 to token.takeLast(4),
                    VALIDATED_AT to now,
                    UPDATED_AT to now,
                    UPDATED_BY to adminId,
                ),
                setNumbers = mapOf(COLLECTION_COUNT to collections.size.toLong()),
                remove = if (old.status == SystemKeyStatus.INVALID) setOf(INVALID_AT, INVALID_REASON) else emptySet(),
            ),
        ) ?: conflict(AdminMessage.ADMIN_KEY_CHANGED)
        pool.upsert(updated, token)
        bump()
        logger.info { "Admin $adminId rotated the token of platform vector DB cluster ${old.keyId}" }
        return RotateSystemApiKeyResponse(updated.toView(), old.toView())
    }

    /**
     * Refuses to retire a cluster that customers are assigned to (from the
     * row's consistent read) or that holds rows: counted live, collection by
     * collection, or when the cluster can't be reached, from the last count
     * the heartbeat recorded; with neither, it is refused too.
     */
    private suspend fun requireClusterRetirable(row: SystemApiKey) {
        if (row.assignedCustomers > 0) {
            conflict(AdminMessage.ADMIN_VECTOR_DB_CLUSTER_IN_USE, "customers" to row.assignedCustomers)
        }
        val rows = liveRowCount(row) ?: row.rowCount ?: conflict(AdminMessage.ADMIN_VECTOR_DB_CLUSTER_UNCHECKED)
        if (rows > 0) conflict(AdminMessage.ADMIN_VECTOR_DB_CLUSTER_NOT_EMPTY, "rows" to rows)
    }

    /** The cluster's rows across its collections, or null when it can't be counted. */
    private suspend fun liveRowCount(row: SystemApiKey): Long? {
        val client = zilliz ?: return null
        val token = pool.secretOf(row)
        val endpoint = clusterEndpoint(row)
        val collections = client.listCollections(endpoint, token)
            .takeIf { it.outcome == ZillizRestClient.Outcome.OK }?.value ?: return null
        var total = 0L
        for (collection in collections) {
            total += client.rowCount(endpoint, token, collection)
                .takeIf { it.outcome == ZillizRestClient.Outcome.OK }?.value ?: return null
        }
        return total
    }

    /**
     * One call to the cluster with [token]; its collection names when it
     * accepts it. Throws [SystemKeyRejectedException] when it refuses and
     * [KeyValidationUnavailableException] when it can't be reached.
     */
    private suspend fun checkCluster(vendor: String, endpoint: String, token: String): List<String> {
        val client = zilliz ?: invalidInput(AdminMessage.UNSUPPORTED_KIND, "kind" to SystemKeyKind.VECTOR_DB.name)
        val result = client.listCollections(endpoint, token)
        return when (result.outcome) {
            ZillizRestClient.Outcome.OK -> result.value.orEmpty()
            ZillizRestClient.Outcome.REJECTED -> throw SystemKeyRejectedException(vendor, result.reason)
            ZillizRestClient.Outcome.UNAVAILABLE -> throw KeyValidationUnavailableException()
        }
    }

    private suspend fun clusterEndpoint(row: SystemApiKey): String =
        kmsProvider.decrypt(checkNotNull(row.encryptedEndpoint) { "Cluster ${row.keyId} has no endpoint" })

    /** One cluster per endpoint: an endpoint a live cluster row already has is refused. */
    private suspend fun requireNewEndpoint(endpoint: String) {
        pool.awaitLoaded(LIST_LOAD_WAIT)
        pool.keys(SystemKeyKind.VECTOR_DB)
            .filter { it.status != SystemKeyStatus.RETIRED && it.encryptedEndpoint != null }
            .firstOrNull { runCatching { clusterEndpoint(it) }.getOrNull() == endpoint }
            ?.let { conflict(AdminMessage.ADMIN_VECTOR_DB_ENDPOINT_EXISTS, "keyId" to it.keyId) }
    }

    // ─── Shared steps ────────────────────────────────────────────────────────

    /** Moves [keyId] to RETIRED from whatever live status it has; null when it was retired already. */
    private suspend fun retireNow(keyId: String, adminId: String): SystemApiKey? {
        val row = repository.get(keyId) ?: return null
        if (row.status == SystemKeyStatus.RETIRED) return null
        val change = retirement(row, graceDays = 0, immediately = true, clock.instant(), adminId)
        val updated = repository.transition(keyId, row.aiVendor, change) ?: conflict(AdminMessage.ADMIN_KEY_CHANGED)
        pool.upsert(updated)
        bump()
        return updated
    }

    /**
     * How [row] leaves service: an ACTIVE key with a grace period becomes
     * RETIRING until now + [graceDays]; anything else is RETIRED now. retireAt
     * records when it retires or retired.
     */
    private fun retirement(
        row: SystemApiKey,
        graceDays: Int,
        immediately: Boolean,
        now: Instant,
        adminId: String,
    ): SystemKeyTransition {
        val grace = !immediately && graceDays > 0 && row.status == SystemKeyStatus.ACTIVE
        val retireAt = if (grace) now.plus(Duration.ofDays(graceDays.toLong())) else now
        return SystemKeyTransition(
            from = setOf(row.status),
            to = if (grace) SystemKeyStatus.RETIRING else SystemKeyStatus.RETIRED,
            set = mapOf(RETIRE_AT to retireAt.toString(), UPDATED_AT to now.toString(), UPDATED_BY to adminId),
        )
    }

    private fun graceDays(value: Int?): Int {
        val days = value ?: DEFAULT_GRACE_DAYS
        if (days !in 0..MAX_GRACE_DAYS) invalidInput(AdminMessage.ADMIN_KEY_GRACE_DAYS_INVALID, "max" to MAX_GRACE_DAYS)
        return days
    }

    private suspend fun load(keyId: String): SystemApiKey {
        if (!KEY_ID_PATTERN.matches(keyId)) notFound(AdminMessage.ADMIN_KEY_NOT_FOUND, "keyId" to keyId.take(64))
        return repository.get(keyId) ?: notFound(AdminMessage.ADMIN_KEY_NOT_FOUND, "keyId" to keyId)
    }

    /** One vendor call through the retrieval server's /validate-key, the check customer keys get too. */
    private suspend fun checkWithVendor(vendor: String, apiKey: String) {
        val result = retrievalServerClient.validateProviderKeyDetailed(vendor, apiKey)
        if (result.unavailable) throw KeyValidationUnavailableException()
        if (!result.valid) throw SystemKeyRejectedException(vendor, SecretRedaction.redact(result.error, apiKey))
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
            SystemKeyKind.VECTOR_DB -> raw.lowercase().takeIf { it in VECTOR_DB_VENDORS } ?: unknown()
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

    /**
     * "<stem>-<nn>", one past the highest number the vendor's keys of [kind]
     * use with [stem]; a key labelled [stem] alone counts as 01.
     */
    private fun nextLabel(kind: SystemKeyKind, vendor: String, stem: String): String {
        val pattern = Regex("^${Regex.escape(stem)}-(\\d{1,4})$")
        val labels = pool.keys(kind).filter { it.aiVendor == vendor }.map { it.label }
        val highest = maxOf(
            labels.mapNotNull { pattern.find(it)?.groupValues?.get(1)?.toIntOrNull() }.maxOrNull() ?: 0,
            if (stem in labels) 1 else 0,
        )
        return "%s-%02d".format(stem, highest + 1).take(MAX_LABEL_LENGTH)
    }

    private suspend fun bump() {
        cacheVersionService?.bumpSystem(CacheVersionRepository.Resource.SYSTEM_KEYS)
    }

    companion object {
        const val KEY_ID_PREFIX = "SAK"
        const val MIN_KEY_LENGTH = 8
        const val MAX_KEY_LENGTH = 1024
        const val MAX_LABEL_LENGTH = 64
        const val DEFAULT_GRACE_DAYS = 7
        const val MAX_GRACE_DAYS = 90
        const val MAX_USAGE_DAYS = 366
        private const val USAGE_QUERY_PARALLELISM = 16
        private const val MAX_CACHED_REPORTS = 1_000
        val USAGE_CACHE_TTL: Duration = Duration.ofSeconds(60)
        private const val MAX_MODEL_LENGTH = 200
        private const val MAX_ECHO = 64

        private val KEY_ID_PATTERN = Regex("^$KEY_ID_PREFIX[0-9a-f]{12,32}$")
        private val VENDOR_PATTERN = Regex("^[a-z0-9_.-]{1,64}$")
        val EMBEDDING_VENDORS = setOf("voyage", "openai", "gemini")
        val VECTOR_DB_VENDORS = setOf("zilliz")
        private val STORABLE_KINDS = setOf(SystemKeyKind.LLM, SystemKeyKind.EMBEDDING, SystemKeyKind.VECTOR_DB)
        private val SETTABLE = setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.STANDBY)
        private val REPLACEABLE = setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.STANDBY, SystemKeyStatus.INVALID)
        private val ROTATABLE = REPLACEABLE
        private val NUMBERED_LABEL = Regex("-\\d{1,4}$")

        private val LIST_LOAD_WAIT: Duration = Duration.ofSeconds(5)
        private val CATALOG_LOAD_WAIT: Duration = Duration.ofSeconds(30)

        private val STATUS_ORDER = listOf(
            SystemKeyStatus.ACTIVE, SystemKeyStatus.STANDBY, SystemKeyStatus.RETIRING,
            SystemKeyStatus.INVALID, SystemKeyStatus.RETIRED,
        )
        private val LIST_ORDER = compareBy<SystemApiKey>({ STATUS_ORDER.indexOf(it.status) }, { it.label }, { it.keyId })

        /**
         * The endpoint's host with its middle elided ("in03-a…cloud.zilliz.com"):
         * enough to tell clusters apart, not enough to reach one.
         */
        fun endpointHint(endpoint: String): String {
            val host = runCatching { java.net.URI(endpoint).host }.getOrNull().orEmpty()
            return if (host.length > HINT_MIN_ELIDED) "${host.take(HINT_HEAD)}…${host.takeLast(HINT_TAIL)}" else "${host.take(3)}…"
        }

        private const val HINT_HEAD = 6
        private const val HINT_TAIL = 16
        private const val HINT_MIN_ELIDED = 28
    }
}
