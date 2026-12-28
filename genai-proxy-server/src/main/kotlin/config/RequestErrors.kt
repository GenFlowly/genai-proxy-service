package com.genflowly.config

import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.MalformedRequestBodyException
import com.genflowly.messages.errorResponse
import com.genflowly.messages.isMalformedRequest
import com.genflowly.messages.refusal
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondRefusal
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.Application
import io.ktor.server.application.createApplicationPlugin
import io.ktor.server.application.hooks.CallFailed
import io.ktor.server.application.install
import io.ktor.server.engine.defaultExceptionStatusCode
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.plugins.ContentTransformationException
import io.ktor.server.request.ApplicationReceivePipeline
import io.ktor.server.response.respond
import kotlinx.coroutines.CancellationException
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * A body refused while it was read (configureRequestBodyLimits) or a conversation refused for its size
 * ([ConversationLimits]) answers with the refusal's own status on every route.
 *
 * A request the server can't read answers 400 INVALID_REQUEST_FORMAT on every route, with none
 * of the parser's text: Ktor's names the server's classes ("Failed to convert request body to
 * class com.genflowly…") and kotlinx's quotes the body, which can carry a key or a prompt.
 *
 * A body that fails to convert in `call.receive<T>()` is rethrown as
 * [MalformedRequestBodyException], which the routes' own error handling already answers as a
 * bad request. A request failure no route caught (a parameter's BadRequestException, or the
 * body's exception escaping a route without a try) is answered here, instead of with Ktor's
 * bare status.
 *
 * Any other failure no route caught, one Ktor would answer with a bare 500, is answered here
 * too, before anything was sent, as every route's own catch-all answers it
 * ([respondInternalError]): 500 INTERNAL_ERROR with the request id, logged once, redacted. A
 * cancelled call, and a failure Ktor maps to its own status (404, 413, 415, 504), are left to Ktor.
 */
fun Application.configureRequestErrors() {
    receivePipeline.intercept(ApplicationReceivePipeline.Before) {
        try {
            proceed()
        } catch (e: BadRequestException) {
            throw unreadableBody(e)
        } catch (e: ContentTransformationException) {
            throw unreadableBody(e)
        }
    }
    install(RequestErrors)
}

private fun unreadableBody(e: Exception): MalformedRequestBodyException {
    logger.debug { "Unreadable request body (${e.javaClass.simpleName} from ${e.cause?.javaClass?.simpleName})" }
    return MalformedRequestBodyException()
}

private val RequestErrors = createApplicationPlugin("RequestErrors") {
    on(CallFailed) { call, cause ->
        when {
            cause.refusal() != null && !call.response.isCommitted -> call.respondRefusal(cause.refusal()!!)
            cause.isMalformedRequest() -> call.respond(HttpStatusCode.BadRequest, errorResponse(GeneralMessage.INVALID_REQUEST_FORMAT))
            cause is CancellationException || call.response.isCommitted || defaultExceptionStatusCode(cause) != null -> Unit
            else -> call.respondInternalError(cause)
        }
    }
}
