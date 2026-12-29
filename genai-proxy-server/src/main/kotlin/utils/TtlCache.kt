package com.genflowly.utils

import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CompletableDeferred

/**
 * A bounded in-process cache whose entries expire [ttl] after they are
 * stored. Concurrent misses for one key share a single load; a load that
 * returns null is not cached. Over [capacity], expired entries go first,
 * then arbitrary ones.
 */
class TtlCache<K : Any, V : Any>(
    ttl: Duration,
    private val capacity: Int,
    private val nanoTime: () -> Long = System::nanoTime,
) {
    private class Entry<V>(val value: V, val expiresAt: Long)

    private val ttlNanos = ttl.toNanos()
    private val entries = ConcurrentHashMap<K, Entry<V>>()
    private val inFlight = ConcurrentHashMap<K, CompletableDeferred<V?>>()
    private val evicting = AtomicBoolean(false)

    val size: Int get() = entries.size

    fun get(key: K): V? {
        val entry = entries[key] ?: return null
        if (nanoTime() - entry.expiresAt >= 0) {
            entries.remove(key, entry)
            return null
        }
        return entry.value
    }

    fun put(key: K, value: V) {
        if (entries.size >= capacity) evict()
        entries[key] = Entry(value, nanoTime() + ttlNanos)
    }

    fun invalidate(key: K) {
        entries.remove(key)
    }

    /** Drops every entry whose key [matches]; walks them all. */
    fun invalidateIf(matches: (K) -> Boolean) {
        entries.keys.removeIf(matches)
    }

    /**
     * The cached value, or the result of [load] (cached when non-null).
     * [cached] tells the caller which, for metrics. A load that fails leaves
     * the concurrent callers waiting on it to load for themselves.
     */
    suspend fun getOrLoad(key: K, cached: (Boolean) -> Unit = {}, load: suspend () -> V?): V? {
        get(key)?.let {
            cached(true)
            return it
        }
        val mine = CompletableDeferred<V?>()
        val pending = inFlight.putIfAbsent(key, mine)
        if (pending != null) {
            try {
                val shared = pending.await()
                cached(true)
                return shared
            } catch (e: Throwable) {
                if (!pending.isCompleted) throw e
            }
            cached(false)
            return load()?.also { put(key, it) }
        }
        cached(false)
        try {
            val value = load()
            if (value != null) put(key, value)
            mine.complete(value)
            return value
        } catch (e: Throwable) {
            mine.completeExceptionally(e)
            throw e
        } finally {
            inFlight.remove(key, mine)
        }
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
}
