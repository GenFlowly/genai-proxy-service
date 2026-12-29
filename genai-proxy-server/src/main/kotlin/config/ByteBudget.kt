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

    /**
     * Takes [bytes] for [client] when they fit both its share and the part of the whole that is open to a client who holds as much as
     * [openTo] is told, these bytes included; false otherwise.
     */
    fun tryReserve(client: String, bytes: Long, openTo: (Long) -> Long = { capacity }): Boolean {
        var held: Long? = null
        byClient.compute(client) { _, current ->
            val mine = (current ?: 0L) + bytes
            if (mine <= perClient) mine.also { held = it } else current
        }
        val most = minOf(openTo(held ?: return false), capacity)
        while (true) {
            val total = used.get()
            if (total + bytes > most) {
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
