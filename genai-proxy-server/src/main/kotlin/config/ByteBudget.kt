package com.genflowly.config

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Bytes held by the calls in flight on this instance: at most [capacity] in all and [perClient] for
 * one client, so one account or address can't fill the budget for everyone.
 */
open class ByteBudget(private val capacity: Long, private val perClient: Long) {
    private val used = AtomicLong()
    private val byClient = ConcurrentHashMap<String, Long>()

    val inUse: Long get() = used.get()

    fun inUseBy(client: String): Long = byClient[client] ?: 0L

    /** Whether [client]'s own share has no room for [bytes] more, whatever the others hold. */
    fun isOwnShareFull(client: String, bytes: Long): Boolean = inUseBy(client) + bytes > perClient

    /** Takes [bytes] for [client] when they fit both its share and the first [most] of the whole; false otherwise. */
    fun tryReserve(client: String, bytes: Long, most: Long = capacity): Boolean {
        var taken = false
        byClient.compute(client) { _, current ->
            val mine = current ?: 0L
            if (mine + bytes <= perClient) {
                taken = true
                mine + bytes
            } else current
        }
        if (!taken) return false
        while (true) {
            val total = used.get()
            if (total + bytes > minOf(most, capacity)) {
                releaseClient(client, bytes)
                return false
            }
            if (used.compareAndSet(total, total + bytes)) return true
        }
    }

    fun release(client: String, bytes: Long) {
        used.addAndGet(-bytes)
        releaseClient(client, bytes)
    }

    private fun releaseClient(client: String, bytes: Long) {
        byClient.compute(client) { _, current -> ((current ?: 0L) - bytes).takeIf { it > 0 } }
    }
}
