package com.genflowly.service

import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

/**
 * The ids of a turn whose caller gave it one (`generationId`). They come from the customer, that id and the whole
 * [of] request, so the same request sent again has the same ones: it opens no second chat, stores no second prompt
 * and starts no second run. Another request under the same id is another turn.
 */
class SentTurn private constructor(private val name: String) {
    val conversationId: String = uuid("chat")
    val promptId: String = uuid("prompt")
    /** Of a chat's run: it names no customer, since whoever reads a shared chat sees it. */
    val runId: String = "run_${hex("run").take(RUN_ID_DIGITS)}"

    fun engineRunId(customerId: String): String = EngineRuns.runId(customerId, hex("run").take(RUN_ID_DIGITS))

    fun replyId(index: Int): String = uuid("reply-$index")

    override fun equals(other: Any?) = other is SentTurn && other.name == name
    override fun hashCode() = name.hashCode()

    private fun hex(what: String) = sha256("$name/$what")
    private fun uuid(what: String) = UUID.nameUUIDFromBytes(hex(what).toByteArray()).toString()

    companion object {
        private const val RUN_ID_DIGITS = 32

        /** Null when the caller gave no id: then nothing tells a repeat from the same words sent twice on purpose. */
        fun of(customerId: String, generationId: String?, request: String): SentTurn? =
            generationId?.takeIf { it.isNotBlank() }?.let { SentTurn(sha256("${customerId.length}:$customerId${it.length}:$it$request")) }

        private fun sha256(text: String) =
            MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}

/** What the last [most] turns with an id came to, on this instance: the first request makes it, a repeat gets the same. */
class SentTurns<T : Any>(private val most: Int = MOST) {
    private val turns = object : LinkedHashMap<SentTurn, CompletableDeferred<T>>() {
        override fun removeEldestEntry(eldest: Map.Entry<SentTurn, CompletableDeferred<T>>) = size > most
    }

    /** [start]'s result, and whether an earlier request made it. One that failed is forgotten, and the next one starts again. */
    suspend fun once(turn: SentTurn, start: suspend () -> T): Pair<T, Boolean> {
        while (true) {
            val mine = CompletableDeferred<T>()
            val first = synchronized(turns) { turns[turn] ?: mine.also { turns[turn] = it } }
            if (first === mine) {
                try {
                    return start().also(mine::complete) to false
                } catch (e: Throwable) {
                    forget(turn, mine)
                    mine.completeExceptionally(e)
                    throw e
                }
            }
            try {
                return first.await() to true
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
            }
        }
    }

    fun forget(turn: SentTurn) = synchronized(turns) { turns.remove(turn) }

    private fun forget(turn: SentTurn, mine: CompletableDeferred<T>) = synchronized(turns) { turns.remove(turn, mine) }

    private companion object {
        const val MOST = 5_000
    }
}
