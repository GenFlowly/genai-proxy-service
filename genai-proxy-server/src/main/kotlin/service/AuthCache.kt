package com.genflowly.service

import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CompletableDeferred

/**
 * Who an Auth0 token belongs to: what the auth path needs on every request,
 * read from one CustomerProfile row. [accountClass] and [tier] are null on
 * rows that predate those attributes.
 */
data class AuthIdentity(
    val customerId: String,
    val accountClass: String?,
    val tier: String?,
    val isAdmin: Boolean,
)

/**
 * In-process cache of (Auth0 sub, app client) → [AuthIdentity], so a
 * signed-in customer costs one CustomerProfile read per [ttl] instead of one
 * per request.
 *
 * Only found profiles are cached: a just-onboarded account must resolve on
 * its next request. This process drops an entry when it changes or deletes
 * that profile; other instances see the change when their entry expires.
 * Concurrent misses for one key share a single read. Size is capped at
 * [capacity]: expired entries go first, then arbitrary ones.
 */
class AuthCache(
    ttl: Duration = Duration.ofSeconds(60),
    private val capacity: Int = 50_000,
    private val nanoTime: () -> Long = System::nanoTime,
) {
    private data class Key(val sub: String, val client: String)
    private class Entry(val identity: AuthIdentity, val expiresAt: Long)

    private val ttlNanos = ttl.toNanos()
    private val entries = ConcurrentHashMap<Key, Entry>()
    private val inFlight = ConcurrentHashMap<Key, CompletableDeferred<AuthIdentity?>>()
    private val evicting = AtomicBoolean(false)

    val size: Int get() = entries.size

    fun get(sub: String, client: String): AuthIdentity? {
        val key = Key(sub, client)
        val entry = entries[key] ?: return null
        if (nanoTime() - entry.expiresAt >= 0) {
            entries.remove(key, entry)
            return null
        }
        return entry.identity
    }

    fun put(sub: String, client: String, identity: AuthIdentity) {
        if (entries.size >= capacity) evict()
        entries[Key(sub, client)] = Entry(identity, nanoTime() + ttlNanos)
    }

    /**
     * The cached identity, or the result of [load] (cached when non-null).
     * [cached] tells the caller which, for metrics. A load that fails leaves
     * the concurrent callers waiting on it to load for themselves.
     */
    suspend fun getOrLoad(
        sub: String,
        client: String,
        load: suspend () -> AuthIdentity?,
        cached: (Boolean) -> Unit = {},
    ): AuthIdentity? {
        get(sub, client)?.let {
            cached(true)
            return it
        }
        val key = Key(sub, client)
        val mine = CompletableDeferred<AuthIdentity?>()
        val pending = inFlight.putIfAbsent(key, mine)
        if (pending != null) {
            try {
                val shared = pending.await()
                cached(true)
                return shared
            } catch (e: Throwable) {
                // Still pending means this caller was cancelled, not the load.
                if (!pending.isCompleted) throw e
            }
            cached(false)
            return load()?.also { put(sub, client, it) }
        }
        cached(false)
        try {
            val identity = load()
            if (identity != null) put(sub, client, identity)
            mine.complete(identity)
            return identity
        } catch (e: Throwable) {
            mine.completeExceptionally(e)
            throw e
        } finally {
            inFlight.remove(key, mine)
        }
    }

    /** Drops the entry of [sub] on [client], and its sub-only entry, which may name the same profile. */
    fun invalidate(sub: String, client: String) {
        entries.remove(Key(sub, client))
        entries.remove(Key(sub, ANY_CLIENT))
    }

    private fun evict() {
        if (!evicting.compareAndSet(false, true)) return
        try {
            val now = nanoTime()
            entries.values.removeIf { now - it.expiresAt >= 0 }
            val excess = entries.size - capacity * 9 / 10
            if (excess > 0) entries.keys.asSequence().take(excess).toList().forEach(entries::remove)
        } finally {
            evicting.set(false)
        }
    }

    companion object {
        /** Cache client for tokens whose azp maps to no known app (sub-only resolution). */
        const val ANY_CLIENT = "*"
    }
}
