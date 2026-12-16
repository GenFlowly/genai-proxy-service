package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.observability.Metrics
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemKeyTransition
import com.genflowly.utils.SecretRedaction
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/** What a vendor's error says about the key a call ran on. */
enum class KeyFailure {
    /** The vendor refused the key (401): it is marked INVALID. */
    REJECTED,

    /** The key hit a rate limit or quota (429): it sits out a cool-down. */
    RATE_LIMITED,

    /** Anything else: the key is fine. */
    OTHER;

    companion object {
        private val RATE_LIMIT_MARKERS = listOf(
            "ratelimit", "rate limit", "rate_limit", "too many requests", "resource_exhausted", "insufficient_quota", "quota",
        )
        private val REJECTED_MARKERS = listOf(
            "invalid api key", "invalid_api_key", "incorrect api key", "invalid x-api-key", "api key not valid",
            "authentication", "unauthorized", "unauthenticated",
        )
        private val STATUS_429 = Regex("\\b429\\b")
        private val STATUS_401 = Regex("\\b401\\b")

        /**
         * Reads the error text of a failed call, vendor-agnostically, as the
         * retrieval server classifies LLM errors: rate limits first, then
         * rejected keys.
         */
        fun classify(text: String?): KeyFailure {
            val lower = text?.lowercase() ?: return OTHER
            return when {
                RATE_LIMIT_MARKERS.any { it in lower } || STATUS_429.containsMatchIn(lower) -> RATE_LIMITED
                REJECTED_MARKERS.any { it in lower } || STATUS_401.containsMatchIn(lower) -> REJECTED
                else -> OTHER
            }
        }
    }
}

/** A platform key picked for one call. [apiKey] is the plaintext: never log, store or return it. */
class PoolSelection(
    val keyId: String,
    val aiVendor: String,
    val apiKey: String,
    /** The key's locked model when it has one, else the model the caller asked for. */
    val model: String?,
    val tier: SystemKeyTier,
) {
    override fun toString(): String = "PoolSelection(keyId=$keyId, aiVendor=$aiVendor, model=$model, tier=$tier)"
}

/**
 * Every row of SystemApiKeys, held in this process so that picking a
 * platform key costs no DynamoDB and no KMS call.
 *
 * Loads with one kindIndex Query per kind at boot, again every
 * [refreshInterval], and as soon as the SYSTEM_KEYS cache version moves
 * (checked every [versionPollInterval], one GetItem). ACTIVE and RETIRING
 * keys are decrypted as they load, once per ciphertext: a reload reuses the
 * plaintext of a row whose ciphertext didn't change. A write this process
 * makes is applied at once through [upsert] and survives a reload that reads
 * the index before the write reaches it.
 *
 * [select] orders candidates ACTIVE before RETIRING, then least recently
 * picked in this process, so traffic spreads across a vendor's keys.
 */
class PlatformKeyPool(
    private val repository: SystemApiKeysRepository,
    private val kmsProvider: KMSProvider,
    private val appScope: AppScope,
    private val cacheVersionService: CacheVersionService? = null,
    private val clock: Clock = Clock.systemUTC(),
    private val nanoTime: () -> Long = System::nanoTime,
    private val refreshInterval: Duration = Duration.ofSeconds(60),
    private val versionPollInterval: Duration = Duration.ofSeconds(10),
    private val coolDown: Duration = Duration.ofSeconds(30),
    private val lastUsedWriteInterval: Duration = Duration.ofSeconds(60),
) {
    private class Entry(val row: SystemApiKey, val plaintext: String?) {
        val retireAt: Instant? = row.retireAt?.let { runCatching { Instant.parse(it) }.getOrNull() }

        override fun toString(): String = "Entry(${row.keyId}, ${row.status})"
    }

    @Volatile
    private var entries: Map<String, Entry> = emptyMap()

    @Volatile
    private var loadedVersion: Long? = null

    private val firstLoad = CompletableDeferred<Unit>()
    private val refreshLock = Mutex()
    private val writeLock = Any()
    private val pickLock = Any()
    private val recentWrites = ConcurrentHashMap<String, Pair<Entry, Long>>()
    private val lastPicked = ConcurrentHashMap<String, Long>()
    private val pickSequence = AtomicLong()
    private val coolingUntil = ConcurrentHashMap<String, Long>()
    private val lastUsedWritten = ConcurrentHashMap<String, Long>()

    /**
     * Loads the pool in the background and keeps it fresh; never delays
     * startup. [beforeFirstLoad] (the boot migration) runs first, and its
     * failure only logs.
     */
    fun start(beforeFirstLoad: (suspend () -> Unit)? = null): Job = appScope.launch {
        Metrics.gauge("platform_key_pool_keys", this@PlatformKeyPool) { pool ->
            pool.entries.values.count { it.plaintext != null }.toDouble()
        }
        beforeFirstLoad?.let { step ->
            try {
                step()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn { "Platform key pool: the step before the first load failed (${e.javaClass.simpleName})" }
            }
        }
        var lastFullLoad = Long.MIN_VALUE
        while (isActive) {
            try {
                val now = nanoTime()
                val due = lastFullLoad == Long.MIN_VALUE || now - lastFullLoad >= refreshInterval.toNanos()
                if (due || versionMoved()) {
                    refresh()
                    lastFullLoad = now
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Metrics.count("platform_key_pool_refresh_total", 1.0, "status" to "error")
                logger.warn { "Platform key pool refresh failed (${e.javaClass.simpleName}); keeping the last load" }
            }
            delay(versionPollInterval.toMillis())
        }
    }

    /** Waits for the first load, at most [timeout]; false when it hasn't happened by then. */
    suspend fun awaitLoaded(timeout: Duration = Duration.ofSeconds(30)): Boolean =
        withTimeoutOrNull(timeout.toMillis()) { firstLoad.await() } != null

    /** Reloads every kind now: one kindIndex Query per kind, run in parallel. */
    suspend fun refresh() = refreshLock.withLock {
        val version = cacheVersionService?.systemVersion(CacheVersionRepository.Resource.SYSTEM_KEYS)
        val rows = coroutineScope {
            SystemKeyKind.entries.map { kind -> async { repository.queryKind(kind) } }.awaitAll().flatten()
        }
        val previous = entries
        val loaded = coroutineScope {
            rows.map { row -> async { row.keyId to Entry(row, plaintextFor(row, previous[row.keyId])) } }.awaitAll()
        }.toMap(HashMap())
        synchronized(writeLock) {
            mergeRecentWrites(loaded)
            entries = loaded
        }
        loadedVersion = version
        firstLoad.complete(Unit)
        Metrics.count("platform_key_pool_refresh_total", 1.0, "status" to "ok")
    }

    /**
     * Applies a row this process just wrote, at once: the next reload may
     * read kindIndex before the write reaches it. [plaintext], when the
     * caller has it, spares a decrypt.
     */
    suspend fun upsert(row: SystemApiKey, plaintext: String? = null) {
        val text = when {
            !row.status.selectable -> null
            plaintext != null -> plaintext
            else -> plaintextFor(row, entries[row.keyId])
        }
        val entry = Entry(row, text)
        synchronized(writeLock) {
            recentWrites[row.keyId] = entry to nanoTime()
            entries = entries + (row.keyId to entry)
        }
    }

    /** Every row of [kind] (all kinds when null), sorted by vendor, then label. */
    fun keys(kind: SystemKeyKind? = null): List<SystemApiKey> =
        entries.values.map { it.row }
            .filter { kind == null || it.kind == kind }
            .sortedWith(compareBy({ it.kind }, { it.aiVendor }, { it.label }, { it.keyId }))

    fun get(keyId: String): SystemApiKey? = entries[keyId]?.row

    /**
     * The plaintext of [row]: the pool's copy when it holds this ciphertext,
     * else one decrypt through the secrets cache. For admin actions on keys
     * the pool doesn't decrypt (STANDBY, INVALID).
     */
    suspend fun secretOf(row: SystemApiKey): String =
        entries[row.keyId]?.takeIf { it.row.encryptedKey == row.encryptedKey }?.plaintext
            ?: kmsProvider.decrypt(row.encryptedKey)

    /**
     * The vendors of [kind] with at least one key a customer on [tier] may
     * use, ACTIVE or RETIRING.
     */
    fun vendors(kind: SystemKeyKind, tier: SystemKeyTier): List<String> {
        val now = clock.instant()
        return entries.values.asSequence()
            .filter { it.usable(now) && it.row.kind == kind && tier.mayUse(it.row.tier) }
            .map { it.row.aiVendor }
            .distinct()
            .sorted()
            .toList()
    }

    /**
     * Picks a key of [kind] and [aiVendor] for a customer on [tier]: ACTIVE
     * before RETIRING, then the one this process picked least recently,
     * skipping [exclude] and keys in a rate-limit cool-down. A key locked to
     * a model runs that model whatever [model] asks; a key without a lock
     * needs [model]. Null when no key fits. In memory; the key's lastUsedAt
     * is written in the background at most once a minute.
     */
    fun select(
        kind: SystemKeyKind,
        aiVendor: String,
        tier: SystemKeyTier,
        model: String?,
        exclude: Set<String> = emptySet(),
    ): PoolSelection? {
        val now = clock.instant()
        val nowNanos = nanoTime()
        val candidates = entries.values.filter { entry ->
            val row = entry.row
            row.kind == kind && row.aiVendor == aiVendor && tier.mayUse(row.tier) && row.keyId !in exclude &&
                entry.usable(now) && (row.lockedModel ?: model) != null && !coolingDown(row.keyId, nowNanos)
        }
        if (candidates.isEmpty()) return null
        val picked = synchronized(pickLock) {
            candidates.minWith(
                compareBy<Entry>(
                    { if (it.row.status == SystemKeyStatus.ACTIVE) 0 else 1 },
                    { lastPicked[it.row.keyId] ?: 0L },
                    { it.row.keyId },
                )
            ).also { lastPicked[it.row.keyId] = pickSequence.incrementAndGet() }
        }
        val row = picked.row
        noteUse(row.keyId, nowNanos)
        return PoolSelection(row.keyId, row.aiVendor, picked.plaintext!!, row.lockedModel ?: model, row.tier)
    }

    /** [keyId] hit a rate limit (429): no pick in this process hands it out for the cool-down. */
    fun coolDown(keyId: String) {
        coolingUntil[keyId] = nanoTime() + coolDown.toNanos()
        Metrics.count("platform_key_rate_limited_total", 1.0)
    }

    /**
     * The vendor rejected [keyId] during a call (401): it stops being picked
     * here at once, and [markInvalid] runs in the background, off the
     * caller's path.
     */
    fun reportRejected(keyId: String, reason: String): Job {
        markLocallyInvalid(keyId)
        return appScope.launch {
            try {
                markInvalid(keyId, reason)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn { "Platform key $keyId not marked INVALID (${e.javaClass.simpleName}); the pool skips it until the next load" }
            }
        }
    }

    /**
     * Any ACTIVE key of [kind] and [aiVendor], without counting as a pick:
     * for the model-catalog refresh and the admin panel's model list.
     */
    fun peek(kind: SystemKeyKind, aiVendor: String): PoolSelection? {
        val now = clock.instant()
        val entry = entries.values
            .filter { it.row.kind == kind && it.row.aiVendor == aiVendor && it.row.status == SystemKeyStatus.ACTIVE && it.usable(now) }
            .minByOrNull { it.row.keyId } ?: return null
        val row = entry.row
        return PoolSelection(row.keyId, row.aiVendor, entry.plaintext!!, row.lockedModel, row.tier)
    }

    /**
     * The vendor rejected [keyId] (401): it stops being picked here at once,
     * and the row moves to INVALID with [reason], redacted as it may quote
     * vendor text, conditional on it still being ACTIVE or RETIRING, so a
     * key an admin changed meanwhile keeps that change. False when the row
     * wasn't in one of those states.
     */
    suspend fun markInvalid(keyId: String, reason: String): Boolean {
        val entry = entries[keyId] ?: return false
        val now = clock.instant().toString()
        val safeReason = SecretRedaction.redact(reason, maxLength = MAX_REASON_LENGTH) ?: DEFAULT_REASON
        markLocallyInvalid(keyId)
        val updated = repository.transition(
            keyId, entry.row.aiVendor,
            SystemKeyTransition(
                from = setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.RETIRING),
                to = SystemKeyStatus.INVALID,
                set = mapOf(
                    SystemApiKeysRepository.INVALID_AT to now,
                    SystemApiKeysRepository.INVALID_REASON to safeReason,
                    SystemApiKeysRepository.UPDATED_AT to now,
                    SystemApiKeysRepository.UPDATED_BY to SYSTEM_ACTOR,
                ),
            ),
        ) ?: return false
        upsert(updated)
        logger.warn { "Platform key ${updated.keyId} (${updated.aiVendor}) marked INVALID: $safeReason" }
        Metrics.count("platform_key_invalidated_total", 1.0, "kind" to updated.kind.name.lowercase())
        cacheVersionService?.bumpSystem(CacheVersionRepository.Resource.SYSTEM_KEYS)
        return true
    }

    private fun markLocallyInvalid(keyId: String) {
        synchronized(writeLock) {
            val current = entries[keyId] ?: return
            entries = entries + (keyId to Entry(current.row.copy(status = SystemKeyStatus.INVALID), null))
        }
    }

    private fun coolingDown(keyId: String, nowNanos: Long): Boolean {
        val until = coolingUntil[keyId] ?: return false
        if (nowNanos - until < 0) return true
        coolingUntil.remove(keyId, until)
        return false
    }

    /** Writes [keyId]'s lastUsedAt in the background, at most once per [lastUsedWriteInterval] per process. */
    private fun noteUse(keyId: String, nowNanos: Long) {
        var due = false
        lastUsedWritten.compute(keyId) { _, last ->
            if (last == null || nowNanos - last >= lastUsedWriteInterval.toNanos()) {
                due = true
                nowNanos
            } else last
        }
        if (!due) return
        appScope.launch {
            try {
                repository.touchLastUsed(keyId, clock.instant().toString())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.debug { "lastUsedAt of platform key $keyId not written (${e.javaClass.simpleName})" }
            }
        }
    }

    private fun Entry.usable(now: Instant): Boolean =
        plaintext != null && row.status.selectable &&
            !(row.status == SystemKeyStatus.RETIRING && retireAt != null && !retireAt.isAfter(now))

    private suspend fun versionMoved(): Boolean {
        val versions = cacheVersionService ?: return false
        val current = versions.systemVersion(CacheVersionRepository.Resource.SYSTEM_KEYS) ?: return false
        return current != loadedVersion
    }

    private suspend fun plaintextFor(row: SystemApiKey, previous: Entry?): String? {
        if (!row.status.selectable) return null
        previous?.plaintext?.takeIf { previous.row.encryptedKey == row.encryptedKey }?.let { return it }
        return try {
            kmsProvider.decrypt(row.encryptedKey)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn { "Platform key ${row.keyId} could not be decrypted (${e.javaClass.simpleName}); it is not used" }
            null
        }
    }

    private fun mergeRecentWrites(loaded: MutableMap<String, Entry>) {
        val now = nanoTime()
        recentWrites.entries.removeIf { (_, written) -> now - written.second > RECENT_WRITE_WINDOW.toNanos() }
        recentWrites.forEach { (keyId, written) ->
            val mine = written.first
            val read = loaded[keyId]
            if (read == null || (mine.row.updatedAt ?: "") > (read.row.updatedAt ?: "")) loaded[keyId] = mine
        }
    }

    companion object {
        /** How long a write of this process outranks an older read of kindIndex. */
        private val RECENT_WRITE_WINDOW: Duration = Duration.ofSeconds(30)

        /** updatedBy on changes the server makes by itself. */
        const val SYSTEM_ACTOR = "system"

        const val MAX_REASON_LENGTH = 300

        /** invalidReason when the reason given is empty once redacted. */
        private const val DEFAULT_REASON = "Rejected by the vendor"
    }
}
