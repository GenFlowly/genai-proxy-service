package com.genflowly.providers

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.TurnMessage
import com.genflowly.observability.Metrics
import io.ktor.client.HttpClient
import io.ktor.client.plugins.retry
import io.ktor.client.plugins.timeout
import io.ktor.client.request.post
import io.ktor.client.statement.HttpResponse
import io.ktor.http.HttpStatusCode
import io.ktor.http.isSuccess
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import mu.KLogger
import java.io.IOException
import java.net.ConnectException
import java.net.UnknownHostException
import java.nio.channels.UnresolvedAddressException
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeSource

/** The engine has a turn, or nobody can say, and its answer didn't come: its models may have answered in [conversationId], and nobody runs it again. */
class EngineAnswerLostException(conversationId: String?, cause: Throwable?) : IOException("The engine's answer broke off", cause), HasServerMessage {
    override val serverMessage: ServerMessage get() = TurnMessage.TURN_CONNECTION_LOST
    override val params: Map<String, String> = conversationId?.takeIf { it.isNotBlank() }?.let { mapOf("conversationId" to it) }.orEmpty()
}

/** Whether the engine says no to a start before it does anything. Any other answer but a 2xx leaves open whether a run goes on. */
internal fun HttpResponse.isRefusal(): Boolean = headers[EngineServiceAuth.REFUSED_HEADER] != null ||
    status == HttpStatusCode.ServiceUnavailable || (status.value in 400..499 && status != HttpStatusCode.Conflict)

/** Whether a request failed before any of it reached the engine. */
internal fun Throwable.isNotSent(): Boolean =
    generateSequence(this) { it.cause }.take(8).any { it is ConnectException || it is UnresolvedAddressException || it is UnknownHostException }

/**
 * Whose a turn is when the engine's answer to it doesn't say. The row of its run is the one record of that: the engine
 * writes it before a model is called, under the id the proxy gave. To ask is to settle it: either the run is there, or
 * no run starts under that id any more. So of the two one runs the turn, however late the engine gets to it.
 */
class EngineRunRecord(
    private val logger: KLogger,
    private val httpClient: HttpClient,
    private val retrievalServerUrl: String,
    /** How long the engine is asked again while it doesn't answer: a restart of it takes less. */
    private val askFor: Duration = 45.seconds,
    private val pause: Duration = 1.seconds,
    private val timeSource: TimeSource = TimeSource.Monotonic,
) {
    /**
     * The headers of the run when the engine has the turn of [runId]; null when it hasn't and never will, or is older
     * than this question. Throws [EngineAnswerLostException] when it can't be asked: whoever runs the turn then may be the second.
     */
    suspend fun withdraw(customerId: String, runId: String): Map<String, String>? {
        val began = timeSource.markNow()
        while (true) {
            val answer = ask(customerId, runId)
            val status = answer?.status
            when {
                status == HttpStatusCode.NoContent -> return null.also { counted("nobody") }
                status != null && status.isSuccess() ->
                    return answer.headers.entries().associate { (name, values) -> name to values.first() }.also { counted("engine") }
                status == HttpStatusCode.NotFound || status == HttpStatusCode.MethodNotAllowed || answer?.headers?.get(EngineServiceAuth.REFUSED_HEADER) != null ->
                    return null.also { counted("older_engine") }
            }
            if (began.elapsedNow() >= askFor) {
                counted("unknown")
                logger.error { "Run $runId: the engine doesn't say whether it has it (${status ?: "no answer"}); its turn isn't run again" }
                throw EngineAnswerLostException(null, null)
            }
            delay(pause)
        }
    }

    private suspend fun ask(customerId: String, runId: String): HttpResponse? = try {
        httpClient.post("$retrievalServerUrl/turns/runs/$runId/withdraw") {
            engineCustomer(customerId)
            retry { noRetry() }
            timeout { requestTimeoutMillis = ASK_TIMEOUT_MILLIS }
        }
    } catch (e: Exception) {
        currentCoroutineContext().ensureActive()
        logger.warn { "Run $runId: the engine wasn't reached (${e.javaClass.simpleName})" }
        null
    }

    private fun counted(owner: String) = Metrics.count("engine_turn_unanswered_total", 1.0, "status" to owner)

    private companion object {
        const val ASK_TIMEOUT_MILLIS = 10_000L
    }
}
