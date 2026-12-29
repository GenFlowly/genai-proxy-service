package com.genflowly.service

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.ConcurrentHashMap

/**
 * How the save of each durable run's reply ended, for a stream that follows the run a second time
 * (RunActivity): the run's own events don't say it. Known on this instance only, while it runs, and
 * for the last [MAX_LOST] lost replies; any other reply counts as saved.
 */
class ReplySaves(private val saveWaitMillis: Long = SAVE_WAIT_MS) {
    private val running = ConcurrentHashMap<String, CompletableDeferred<Unit>>()

    /** run id -> its conversation */
    private val lost = object : LinkedHashMap<String, String>() {
        override fun removeEldestEntry(eldest: Map.Entry<String, String>) = size > MAX_LOST
    }

    fun started(runId: String) {
        running[runId] = CompletableDeferred()
    }

    /** The reply of [runId] is stored, or nothing will store it any more; [isLost] says whether one that was due is missing. */
    fun ended(runId: String, conversationId: String, isLost: Boolean) {
        if (isLost) synchronized(lost) { lost[runId] = conversationId }
        running.remove(runId)?.complete(Unit)
    }

    /**
     * True when the reply [runId] wrote in [conversationId] could not be saved. A save still going is
     * waited for, [saveWaitMillis] at most, and counts as saved after that.
     */
    suspend fun isLost(runId: String, conversationId: String): Boolean {
        running[runId]?.let { withTimeoutOrNull(saveWaitMillis) { it.await() } }
        return synchronized(lost) { lost[runId] == conversationId }
    }

    companion object {
        const val SAVE_WAIT_MS = 5_000L
        const val MAX_LOST = 1_000
    }
}
