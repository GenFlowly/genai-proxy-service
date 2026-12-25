package com.genflowly.config

import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.RequestTooLargeException
import com.genflowly.messages.respondMessage
import com.genflowly.observability.Metrics
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.request.ApplicationReceivePipeline
import io.ktor.server.request.contentLength
import io.ktor.server.request.header
import io.ktor.server.request.path
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readRemaining
import java.util.concurrent.atomic.AtomicLong
import kotlinx.io.readByteArray

/** How long a caller waits after the body budget was full. */
private const val BUDGET_RETRY_SECONDS = 1

/**
 * The request body bytes every call in flight on this instance holds together, at most
 * [capacity] (REQUEST_BODY_BUDGET_BYTES). With -Xmx512m and each body held up to three times
 * while it is read and parsed (the bytes, the decoded text, the object), 64 MiB keeps bodies under
 * about 200 MiB of heap however many calls run at once, where 75 calls of 8 MiB would not fit.
 */
class RequestBodyBudget(private val capacity: Long) {
    private val used = AtomicLong()

    val inUse: Long get() = used.get()

    /** Takes [bytes] when they fit; false when the budget is full. */
    fun tryReserve(bytes: Long): Boolean {
        while (true) {
            val current = used.get()
            if (current + bytes > capacity) return false
            if (used.compareAndSet(current, current + bytes)) return true
        }
    }

    fun release(bytes: Long) {
        used.addAndGet(-bytes)
    }
}

/**
 * No route reads a body larger than [defaultLimit] bytes (REQUEST_BODY_LIMIT_BYTES), or than its
 * own entry in [routeLimits] (exact paths). A declared Content-Length over the limit is answered
 * 413 REQUEST_TOO_LARGE before routing; a body without one is read up to one byte past the limit
 * when the route reads it, and one that goes past is refused with [RequestTooLargeException],
 * which every route answers 413 (respondInternalError, RequestErrors). Either way the JVM never
 * holds more than the limit of it.
 *
 * Each call with a body also holds its declared length (its route's limit when it declares none)
 * of [budget] until it is answered; a call that would pass the budget is answered 503 SERVER_BUSY
 * with Retry-After before routing. The caller sizes the budget at least as large as the largest
 * limit, so one call alone always fits. Installed after configureRequestErrors and CORS.
 */
fun Application.configureRequestBodyLimits(
    defaultLimit: Long,
    routeLimits: Map<String, Long> = emptyMap(),
    budget: RequestBodyBudget? = null,
) {
    fun limitOf(call: ApplicationCall): Long = routeLimits[call.request.path()] ?: defaultLimit

    intercept(ApplicationCallPipeline.Plugins) {
        val limit = limitOf(call)
        val declared = call.request.contentLength()
        if (declared != null && declared > limit) {
            call.respondMessage(HttpStatusCode.PayloadTooLarge, GeneralMessage.REQUEST_TOO_LARGE)
            finish()
            return@intercept
        }
        val held = when {
            budget == null -> 0L
            declared != null -> declared
            call.request.header(HttpHeaders.TransferEncoding) != null -> limit
            else -> 0L
        }
        if (held <= 0L) return@intercept
        if (!budget!!.tryReserve(held)) {
            Metrics.count("http_body_budget_full_total")
            call.response.headers.append(HttpHeaders.RetryAfter, BUDGET_RETRY_SECONDS.toString())
            call.respondMessage(HttpStatusCode.ServiceUnavailable, GeneralMessage.SERVER_BUSY)
            finish()
            return@intercept
        }
        try {
            proceed()
        } finally {
            budget.release(held)
        }
    }

    receivePipeline.intercept(ApplicationReceivePipeline.Before) { body ->
        val channel = body as? ByteReadChannel ?: return@intercept
        val limit = limitOf(call)
        val bytes = channel.readRemaining(limit + 1).readByteArray()
        if (bytes.size > limit) throw RequestTooLargeException()
        proceedWith(ByteReadChannel(bytes))
    }
}
