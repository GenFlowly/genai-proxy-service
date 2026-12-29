package com.genflowly.providers

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.TurnMessage
import com.genflowly.service.EngineTurnRelay
import io.ktor.client.HttpClient
import io.ktor.client.plugins.retry
import io.ktor.client.plugins.timeout
import io.ktor.client.request.header
import io.ktor.client.request.prepareGet
import io.ktor.client.request.preparePost
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.HttpStatement
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import io.ktor.utils.io.readAvailable
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.consumeAsFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import mu.KLogger
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction

/** The identity the proxy hands the engine with a turn: it authenticated the caller. */
data class EngineIdentity(val customerId: String, val clientApp: String? = null, val runnerId: String? = null)

/** An engine turn stream that answered: its headers, then its body as it arrives. */
class EngineStream(val headers: Map<String, String>, val body: Flow<String>)

/** The engine took a turn and its answer didn't come: its models may have answered in [conversationId], and nobody runs it again. */
class EngineAnswerLostException(conversationId: String?, cause: Throwable) : IOException("The engine's answer broke off", cause), HasServerMessage {
    override val serverMessage: ServerMessage get() = TurnMessage.TURN_CONNECTION_LOST
    override val params: Map<String, String> = conversationId?.takeIf { it.isNotBlank() }?.let { mapOf("conversationId" to it) }.orEmpty()
}

/**
 * The engine's turn route on the retrieval server (`/turns`, UA-584): the web
 * app's request body with the identity as headers, the same NDJSON stream and
 * X-* headers back. A turn that the engine doesn't answer with a 2xx is null, and
 * the caller runs it on the Kotlin path instead. One it answers so has started,
 * and is paid for. So a turn is asked of the engine once: the shared client's
 * repeats would start another run each.
 */
class EngineTurnsClient(
    private val logger: KLogger,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
    private val scope: CoroutineScope,
) {
    suspend fun streamTurn(identity: EngineIdentity, requestJson: String): EngineStream? =
        open(identity) {
            httpClient.preparePost("$retrievalServerUrl/turns/generate-text-stream") {
                identityHeaders(identity)
                contentType(ContentType.Application.Json)
                setBody(requestJson)
                longLived()
                retry { noRetry() }
            }
        }

    suspend fun reattach(identity: EngineIdentity, runId: String, fromSeq: Long): EngineStream? =
        open(identity) {
            httpClient.prepareGet("$retrievalServerUrl/turns/runs/$runId/stream?fromSeq=$fromSeq") {
                identityHeaders(identity)
                longLived()
            }
        }

    /**
     * The non-streaming turn's JSON ({"results": [...]}), or null when the engine didn't take it. The status comes when the first
     * model's run has started and the JSON once all have answered; throws [EngineAnswerLostException] when it breaks off between the two.
     */
    suspend fun completeTurn(identity: EngineIdentity, requestJson: String): String? {
        var taken: HttpResponse? = null
        return try {
            httpClient.preparePost("$retrievalServerUrl/turns/generate-text") {
                identityHeaders(identity)
                contentType(ContentType.Application.Json)
                setBody(requestJson)
                longLived()
                retry { noRetry() }
            }.execute { response ->
                if (response.status.isSuccess()) {
                    taken = response
                    response.bodyAsText().trim().also { Json.parseToJsonElement(it).jsonObject }
                } else {
                    logger.warn { "Engine turn refused (${response.status}); the Kotlin path takes it" }
                    null
                }
            }
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            taken?.let { throw EngineAnswerLostException(it.headers[EngineTurnRelay.CONVERSATION_ID], e) }
            logger.warn { "Engine turn unreachable (${e.javaClass.simpleName}); the Kotlin path takes it" }
            null
        }
    }

    private fun io.ktor.client.request.HttpRequestBuilder.identityHeaders(identity: EngineIdentity) {
        header("X-Customer-Id", identity.customerId)
        identity.clientApp?.let { header("X-Client-App", it) }
        identity.runnerId?.let { header("X-Runner-Id", it) }
    }

    private fun io.ktor.client.request.HttpRequestBuilder.longLived() {
        timeout {
            requestTimeoutMillis = 1_800_000L
            socketTimeoutMillis = 300_000L
        }
    }

    /**
     * Opens [statement] and hands back its headers once they arrive; the body
     * keeps streaming into the returned flow on [scope], decoded as UTF-8
     * across chunk boundaries, without the engine's leading heartbeat (the
     * route writes its own). A collector that stops (the client went away)
     * closes the engine stream too.
     */
    private suspend fun open(identity: EngineIdentity, statement: suspend () -> HttpStatement): EngineStream? {
        val opened = CompletableDeferred<Map<String, String>?>()
        val chunks = Channel<String>(Channel.UNLIMITED)
        scope.launch {
            try {
                statement().execute { response ->
                    if (!response.status.isSuccess()) {
                        logger.warn { "Engine turn stream for ${identity.customerId} answered ${response.status}" }
                        opened.complete(null)
                        return@execute
                    }
                    opened.complete(response.headers.entries().associate { (name, values) -> name to values.first() })
                    val channel = response.bodyAsChannel()
                    val decoder = Charsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPLACE).onUnmappableCharacter(CodingErrorAction.REPLACE)
                    val bytes = ByteBuffer.allocate(8192)
                    val chars = CharBuffer.allocate(8192)
                    var first = true
                    while (true) {
                        val read = channel.readAvailable(bytes)
                        if (read < 0) break
                        if (read == 0) continue
                        bytes.flip()
                        decoder.decode(bytes, chars, false)
                        bytes.compact()
                        chars.flip()
                        var text = chars.toString()
                        chars.clear()
                        if (first && text.isNotEmpty()) {
                            text = text.removePrefix(" ")
                            first = false
                        }
                        if (text.isNotEmpty()) chunks.send(text)
                    }
                }
            } catch (e: Exception) {
                logger.warn { "Engine turn stream for ${identity.customerId} broke off (${e.javaClass.simpleName})" }
                opened.complete(null)
            } finally {
                chunks.close()
            }
        }
        val headers = opened.await() ?: return null
        return EngineStream(headers, chunks.consumeAsFlow())
    }
}
