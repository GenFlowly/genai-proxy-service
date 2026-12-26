package com.genflowly.activity.generation

import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.header
import kotlinx.serialization.SerializationException
import org.slf4j.Logger

/** How long a caller waits after the FREE caps couldn't be checked. */
const val PAYGO_CHECK_RETRY_SECONDS = 30

/**
 * Shared error handling for the generation routes: malformed request bodies and
 * request-validation failures (IllegalArgumentException from the generation
 * validator — too many/oversize PDFs, wrong type, unowned/unuploaded
 * attachment, mutually-exclusive options) become 400s; a conversation the
 * caller can't write to 403 with its code (CONVERSATION_WRITE_FORBIDDEN); a
 * FREE customer at a cap 429 LIMIT_REACHED with Retry-After until the reset,
 * and one whose caps can't be checked 503 PAYGO_CAP_CHECK_UNAVAILABLE with
 * Retry-After; a PAYGO turn with no platform key 503 NO_PLATFORM_KEY; anything
 * else a 500.
 * Inline so a non-local `return@post` inside [block] still exits the route
 * handler.
 */
suspend inline fun ApplicationCall.handleGenerationErrors(
    logger: Logger,
    routeName: String,
    block: () -> Unit
) {
    try {
        block()
    } catch (e: SerializationException) {
        // The parser's message names server classes and quotes the body (a prompt), so neither
        // the log nor the response carries it.
        logger.warn("Malformed {} request ({})", routeName, e.javaClass.simpleName)
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: com.genflowly.service.ContentBlockedException) {
        respondError(HttpStatusCode.UnprocessableEntity, e, ModerationMessage.MESSAGE_CONTENT_BLOCKED)
    } catch (e: com.genflowly.service.ConversationAccessDeniedException) {
        respondError(HttpStatusCode.Forbidden, e, ConversationMessage.CONVERSATION_WRITE_FORBIDDEN)
    } catch (e: com.genflowly.service.PaygoLimitReachedException) {
        val wait = java.time.Duration.between(java.time.Instant.now(), e.resetsAt).seconds.coerceAtLeast(1)
        response.header(HttpHeaders.RetryAfter, wait.toString())
        respondError(HttpStatusCode.TooManyRequests, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: com.genflowly.service.PaygoCapCheckUnavailableException) {
        response.header(HttpHeaders.RetryAfter, PAYGO_CHECK_RETRY_SECONDS.toString())
        respondError(HttpStatusCode.ServiceUnavailable, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: com.genflowly.service.NoPlatformKeyException) {
        respondError(HttpStatusCode.ServiceUnavailable, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: IllegalArgumentException) {
        // A request the generation validator refused is the caller's mistake,
        // not a server fault — surface the client-facing message as a 400.
        logger.warn("Rejected {} request: {}", routeName, e.message)
        respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: Exception) {
        respondInternalError(e)
    }
}
