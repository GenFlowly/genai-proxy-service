package com.genflowly.config

import io.ktor.http.ContentType
import io.ktor.http.content.OutgoingContent
import io.ktor.serialization.kotlinx.json.DefaultJson
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respond
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.writeFully
import java.io.IOException
import java.io.OutputStream
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerializationStrategy
import kotlinx.serialization.json.encodeToStream

private const val CHUNK_BYTES = 64 * 1024

/**
 * How long a client may take over an answer of [bytes]: half a minute, and a second for every 32 KB
 * (256 kbit/s). What it hasn't taken by then is given up, so a stalled one can't keep its share of
 * the budget.
 */
private fun patience(bytes: Long): Duration = 30.seconds + (bytes / (32 * 1024)).seconds

/** Bytes in chunks, so an answer is never copied into a buffer twice its size to grow it. */
private class Chunks : OutputStream() {
    val done = ArrayDeque<ByteArray>()
    private var open = ByteArray(CHUNK_BYTES)
    private var filled = 0
    var size = 0L
        private set

    override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

    override fun write(b: ByteArray, off: Int, len: Int) {
        var from = off
        val end = off + len
        while (from < end) {
            if (filled == open.size) flushOpen()
            val n = minOf(end - from, open.size - filled)
            b.copyInto(open, filled, from, from + n)
            filled += n
            from += n
        }
        size += len
    }

    private fun flushOpen() {
        done += open
        open = ByteArray(CHUNK_BYTES)
        filled = 0
    }

    fun finish(): ArrayDeque<ByteArray> {
        if (filled > 0) done += open.copyOf(filled)
        open = ByteArray(0)
        filled = 0
        return done
    }
}

/**
 * Answers [value] as JSON, as `call.respond` would, for a read that holds a [ConversationReads.Lease]: written out in chunks as
 * the client takes them, the lease going down to what is still unsent. [value] is called once and
 * its result dropped as soon as it is encoded, so the caller must not keep it. Returns when the last
 * chunk went out; a client slower than [patience] allows loses the connection.
 */
suspend fun <T> ApplicationCall.respondHeld(
    serializer: SerializationStrategy<T>, patience: (Long) -> Duration = ::patience, value: suspend () -> T,
) {
    val chunks = encoded(serializer, value)
    val lease = currentCoroutineContext()[ConversationReads]
    lease?.settle(chunks.size)
    val size = chunks.size
    val pending = chunks.finish()
    respond(object : OutgoingContent.WriteChannelContent() {
        override val contentType = ContentType.Application.Json
        override val contentLength = size

        override suspend fun writeTo(channel: ByteWriteChannel) {
            var unsent = size
            try {
                withTimeout(patience(size)) {
                    while (pending.isNotEmpty()) {
                        val chunk = pending.removeFirst()
                        channel.writeFully(chunk)
                        channel.flush()
                        unsent -= chunk.size
                        lease?.settle(unsent)
                    }
                }
            } catch (e: TimeoutCancellationException) {
                throw IOException("The client took the answer too slowly", e)
            }
        }
    })
}

/** [respondHeld] under [client]'s lease on [reads]: what [value] gathered stays counted until the last byte is written. */
suspend fun <T> ApplicationCall.respondLeased(
    reads: ConversationReads, client: String, serializer: SerializationStrategy<T>, value: suspend () -> T,
) = reads.leased(client) { respondHeld(serializer, value = value) }

/** On its own, because a suspended function keeps the last value it was resumed with until it returns. */
@OptIn(ExperimentalSerializationApi::class)
private suspend fun <T> encoded(serializer: SerializationStrategy<T>, value: suspend () -> T): Chunks =
    Chunks().also { DefaultJson.encodeToStream(serializer, value(), it) }
