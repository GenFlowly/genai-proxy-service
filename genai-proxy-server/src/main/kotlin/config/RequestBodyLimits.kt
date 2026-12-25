package com.genflowly.config

import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.RequestBodyRefusedException
import com.genflowly.messages.respondMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.observability.Metrics
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.principal
import io.ktor.server.request.ApplicationReceivePipeline
import io.ktor.server.request.contentLength
import io.ktor.server.request.path
import io.ktor.server.response.ApplicationSendPipeline
import io.ktor.util.AttributeKey
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readAvailable
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.withTimeoutOrNull

/** How long a caller waits after the body budget was full. */
private const val BUDGET_RETRY_SECONDS = 1L

/** How much of a body is read, and so reserved, at a time. */
private const val READ_CHUNK_BYTES = 64 * 1024

/**
 * The request body bytes held by calls in flight on this instance: at most [capacity] in all
 * (REQUEST_BODY_BUDGET_BYTES) and [perClient] for one client (REQUEST_BODY_CLIENT_BUDGET_BYTES), so
 * one account can't fill the budget for everyone. With -Xmx512m and each body held up to three
 * times while it is read and parsed (the bytes, the decoded text, the object), 64 MiB keeps bodies
 * under about 200 MiB of heap however many calls run at once.
 */
class RequestBodyBudget(private val capacity: Long, private val perClient: Long) {
    private val used = AtomicLong()
    private val byClient = ConcurrentHashMap<String, Long>()

    val inUse: Long get() = used.get()

    fun inUseBy(client: String): Long = byClient[client] ?: 0L

    /** Takes [bytes] for [client] when they fit both its share and the whole; false otherwise. */
    fun tryReserve(client: String, bytes: Long): Boolean {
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
            if (total + bytes > capacity) {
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

/** How fast a body must arrive: a gap of [idle] with no byte, or a whole body taking past [total], is 408. */
data class BodyReadTimeouts(val idle: Duration = 15.seconds, val total: Duration = 120.seconds)

/** The body bytes this call reserved, and for whom, released when its reply starts. */
private class Held(val client: String) {
    var bytes = 0L

    fun releaseTo(budget: RequestBodyBudget) {
        val held = bytes
        bytes = 0
        if (held > 0) budget.release(client, held)
    }
}

private val HeldKey = AttributeKey<Held>("RequestBodyHeld")

/**
 * The client a body is counted for: the signed-in customer (developer key or Auth0 subject) when
 * the route authenticated the call before reading it, else its rate-limit key (the client IP).
 */
private fun ApplicationCall.bodyClient(): String =
    principal<ApiKeyPrincipal>()?.let { "customer:${it.customerId}" }
        ?: principal<JWTPrincipal>()?.subject?.let { "sub:$it" }
        ?: "ip:${rateLimitClient()}"

/**
 * No route reads a body larger than [defaultLimit] bytes (REQUEST_BODY_LIMIT_BYTES), or than its
 * own entry in [routeLimits] (exact paths). A declared Content-Length over the limit is answered
 * 413 REQUEST_TOO_LARGE before routing. The body itself is read only when the route reads it,
 * after authentication, a chunk at a time:
 * - past the limit it is refused 413 REQUEST_TOO_LARGE;
 * - with no byte for [timeouts].idle, or not all there after [timeouts].total, 408 REQUEST_TIMEOUT
 *   (Netty's own read timeout would also close idle streamed replies, so it stays off);
 * - each chunk is reserved from [budget] for the caller ([bodyClient]) before it is kept; past the
 *   caller's share or the whole, 503 SERVER_BUSY with Retry-After. What a call reserved is released
 *   when its reply starts, so a streamed reply doesn't hold it for the whole stream, and a call that
 *   reads no body (a GET) reserves nothing.
 * The JVM never holds more than the limit of a body. Installed after configureRequestErrors and CORS.
 */
fun Application.configureRequestBodyLimits(
    defaultLimit: Long,
    routeLimits: Map<String, Long> = emptyMap(),
    budget: RequestBodyBudget? = null,
    timeouts: BodyReadTimeouts = BodyReadTimeouts(),
) {
    fun limitOf(call: ApplicationCall): Long = routeLimits[call.request.path()] ?: defaultLimit

    intercept(ApplicationCallPipeline.Plugins) {
        val declared = call.request.contentLength()
        if (declared != null && declared > limitOf(call)) {
            call.respondMessage(HttpStatusCode.PayloadTooLarge, GeneralMessage.REQUEST_TOO_LARGE)
            finish()
            return@intercept
        }
        if (budget == null) return@intercept
        try {
            proceed()
        } finally {
            call.attributes.getOrNull(HeldKey)?.releaseTo(budget)
        }
    }

    if (budget != null) {
        sendPipeline.intercept(ApplicationSendPipeline.Before) { call.attributes.getOrNull(HeldKey)?.releaseTo(budget) }
    }

    receivePipeline.intercept(ApplicationReceivePipeline.Before) { body ->
        val channel = body as? ByteReadChannel ?: return@intercept
        val limit = limitOf(call)
        val held = budget?.let { Held(call.bodyClient()).also { held -> call.attributes.put(HeldKey, held) } }
        val bytes = ByteArrayOutputStream()
        val chunk = ByteArray(READ_CHUNK_BYTES)
        val complete = withTimeoutOrNull(timeouts.total) {
            var read = 0
            while (read >= 0) {
                read = withTimeoutOrNull(timeouts.idle) { channel.readAvailable(chunk, 0, chunk.size) } ?: return@withTimeoutOrNull false
                if (read <= 0) continue
                if (bytes.size() + read > limit) throw RequestBodyRefusedException.tooLarge()
                if (budget != null && held != null) {
                    if (!budget.tryReserve(held.client, read.toLong())) {
                        Metrics.count("http_body_budget_full_total")
                        throw RequestBodyRefusedException.busy(BUDGET_RETRY_SECONDS)
                    }
                    held.bytes += read
                }
                bytes.write(chunk, 0, read)
            }
            true
        }
        if (complete != true) {
            Metrics.count("http_body_read_timeout_total")
            throw RequestBodyRefusedException.tooSlow()
        }
        proceedWith(ByteReadChannel(bytes.toByteArray()))
    }
}
