package com.genflowly.config

import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.RequestTooLargeException
import com.genflowly.messages.respondMessage
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.request.ApplicationReceivePipeline
import io.ktor.server.request.contentLength
import io.ktor.server.request.path
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readRemaining
import kotlinx.io.readByteArray

/**
 * No route reads a body larger than [defaultLimit] bytes (REQUEST_BODY_LIMIT_BYTES), or than its
 * own entry in [routeLimits] (exact paths). A declared Content-Length over the limit is answered
 * 413 REQUEST_TOO_LARGE before routing; a body without one is read up to one byte past the limit
 * when the route reads it, and one that goes past is refused with [RequestTooLargeException],
 * which every route answers 413 (respondInternalError, RequestErrors). Either way the JVM never
 * holds more than the limit of it. Installed after configureRequestErrors and CORS.
 */
fun Application.configureRequestBodyLimits(defaultLimit: Long, routeLimits: Map<String, Long> = emptyMap()) {
    fun limitOf(call: ApplicationCall): Long = routeLimits[call.request.path()] ?: defaultLimit

    intercept(ApplicationCallPipeline.Plugins) {
        val declared = call.request.contentLength() ?: return@intercept
        if (declared > limitOf(call)) {
            call.respondMessage(HttpStatusCode.PayloadTooLarge, GeneralMessage.REQUEST_TOO_LARGE)
            finish()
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
