package com.genflowly.messages

import com.genflowly.models.api.ErrorResponse
import com.genflowly.repository.isTooLargeForDynamoDb
import com.genflowly.utils.redactedForLog
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.plugins.ContentTransformationException
import io.ktor.server.plugins.callid.callId
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import io.ktor.server.response.respond
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory
import org.slf4j.MDC
import software.amazon.awssdk.core.exception.ApiCallTimeoutException

private val internalErrorLogger = LoggerFactory.getLogger("com.genflowly.messages.InternalError")
private val fallbackLogger = LoggerFactory.getLogger("com.genflowly.messages.ErrorFallback")

/** The MDC key of the request id on every log line (CallLogging's `callIdMdc`). */
private const val REQUEST_ID_MDC = "request_id"

/**
 * A message the server shows a person. The apps translate it by its code ([name]) from their
 * locale files — `serverMessages.<CODE>` in the web's en.json and the iOS Localizable.strings —
 * and fill in each `{param}`. [english] goes out alongside as `error`: the text for the admin
 * panel and for an app that doesn't know the code yet.
 *
 * Each domain keeps its messages in its own enum in this package; [ALL_SERVER_MESSAGES] lists
 * every enum, and codes are unique across all of them.
 */
interface ServerMessage {
    val name: String
    val english: String

    /** Params with fixed values, such as a placeholder example ("{{credential.some_key}}") the
     *  text quotes literally: the apps' own `{{name}}` syntax couldn't hold it in the template. */
    val literals: Map<String, String> get() = emptyMap()

    fun text(params: Map<String, String> = emptyMap()): String =
        (literals + params).entries.fold(english) { text, (key, value) -> text.replace("{$key}", value) }
}

/** Builds the body of an error response. [detail] is a vendor's own words, already redacted,
 *  which the apps show after the message as it is; never an exception's text ([errorResponseOf]).
 *  [requestId] goes on a 5xx only (see [respondInternalError]). */
fun errorResponse(
    message: ServerMessage,
    params: Map<String, String> = emptyMap(),
    detail: String? = null,
    requestId: String? = null,
): ErrorResponse {
    val shownDetail = detail?.takeIf { it.isNotBlank() }
    val allParams = message.literals + params
    return ErrorResponse(
        error = message.text(params) + (shownDetail?.let { ": $it" } ?: ""),
        code = message.name,
        params = allParams.ifEmpty { null },
        detail = shownDetail,
        requestId = requestId,
    )
}

/** A failure a person sees as [serverMessage]. */
interface HasServerMessage {
    val serverMessage: ServerMessage
    val params: Map<String, String>
}

/** The request can't be done as asked; routes answer it with 400. */
class InvalidInputException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
    cause: Throwable? = null,
) : IllegalArgumentException(serverMessage.text(params), cause), HasServerMessage

/** What the request names doesn't exist, or isn't the caller's; routes answer it with 404. */
class NotFoundException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : IllegalStateException(serverMessage.text(params)), HasServerMessage

/** Something changed since the caller read it; routes answer it with 409. */
class ConflictException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : RuntimeException(serverMessage.text(params)), HasServerMessage

/** The caller may read this but not change it; routes answer it with 403. */
class ForbiddenException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : RuntimeException(serverMessage.text(params)), HasServerMessage

/**
 * A request body that couldn't be read as the type the route asked for: malformed JSON, a
 * missing field, a value of the wrong shape, a content type the server doesn't read. It carries
 * INVALID_REQUEST_FORMAT and no message, so neither the parser's text (which names server
 * classes and quotes the body) nor anything else of it goes out as a detail. A
 * SerializationException, so routes that answer those, or IllegalArgumentException, with a 400
 * answer this one too.
 */
class MalformedRequestBodyException : SerializationException(), HasServerMessage {
    override val serverMessage: ServerMessage get() = GeneralMessage.INVALID_REQUEST_FORMAT
    override val params: Map<String, String> get() = emptyMap()
}

/**
 * A request the server refuses for what it would cost, with its own [status] and, when trying again
 * later helps, how long to wait. Every route answers it so, through [respondInternalError].
 */
abstract class RefusedException(
    val status: HttpStatusCode,
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
    val retryAfterSeconds: Long? = null,
) : RuntimeException("Refused: ${serverMessage.name}"), HasServerMessage

/**
 * A request body refused while it was read (configureRequestBodyLimits): over its route's size
 * limit (413 REQUEST_TOO_LARGE), arriving too slowly (408 REQUEST_TIMEOUT) or past the bodies'
 * budget (503 SERVER_BUSY with Retry-After).
 */
class RequestBodyRefusedException private constructor(
    status: HttpStatusCode,
    serverMessage: ServerMessage,
    retryAfterSeconds: Long? = null,
) : RefusedException(status, serverMessage, retryAfterSeconds = retryAfterSeconds) {
    companion object {
        fun tooLarge() = RequestBodyRefusedException(HttpStatusCode.PayloadTooLarge, GeneralMessage.REQUEST_TOO_LARGE)
        fun tooSlow() = RequestBodyRefusedException(HttpStatusCode.RequestTimeout, GeneralMessage.REQUEST_TIMEOUT)
        fun busy(retryAfterSeconds: Long) = RequestBodyRefusedException(HttpStatusCode.ServiceUnavailable, GeneralMessage.SERVER_BUSY, retryAfterSeconds)
    }
}

/**
 * A conversation too large to read or to add to, too much of one copied, or no room to read one now
 * ([com.genflowly.config.ConversationLimits]); or one that was deleted, which takes nothing more.
 */
class ConversationRefusedException private constructor(
    status: HttpStatusCode,
    serverMessage: ServerMessage,
    params: Map<String, String> = emptyMap(),
    retryAfterSeconds: Long? = null,
) : RefusedException(status, serverMessage, params, retryAfterSeconds) {
    /** Whether the conversation was deleted ([deleted]). */
    val isDeleted: Boolean get() = serverMessage == ConversationMessage.CONVERSATION_DELETED

    companion object {
        fun tooLarge() = ConversationRefusedException(HttpStatusCode.PayloadTooLarge, ConversationMessage.CONVERSATION_TOO_LARGE)
        fun full() = ConversationRefusedException(HttpStatusCode.PayloadTooLarge, ConversationMessage.CONVERSATION_FULL)
        fun turnFull() = ConversationRefusedException(HttpStatusCode.PayloadTooLarge, ConversationMessage.CONVERSATION_TURN_FULL)
        /** 403, the status whose text every app shows on the turn it refuses. */
        fun deleted() = ConversationRefusedException(HttpStatusCode.Forbidden, ConversationMessage.CONVERSATION_DELETED)
        fun busy(retryAfterSeconds: Long) =
            ConversationRefusedException(HttpStatusCode.ServiceUnavailable, GeneralMessage.SERVER_BUSY, retryAfterSeconds = retryAfterSeconds)
        fun forkTooLarge() = ConversationRefusedException(HttpStatusCode.PayloadTooLarge, ConversationMessage.CONVERSATION_FORK_TOO_LARGE)
        fun forkLimit(retryAfterSeconds: Long) = ConversationRefusedException(
            HttpStatusCode.TooManyRequests, ConversationMessage.CONVERSATION_FORK_LIMIT,
            params("minutes" to (retryAfterSeconds + 59) / 60), retryAfterSeconds,
        )
    }
}

/** A list of the customer's own things that is too large to answer at once ([com.genflowly.config.ConversationReads.gather]). */
class ListRefusedException(message: ServerMessage) : RefusedException(HttpStatusCode.PayloadTooLarge, message)

/**
 * A call the database didn't answer within the request's limit ([com.genflowly.config.DatabaseTimeLimits]), or only
 * in part however often it was asked: the request can be sent again.
 */
class DatabaseBusyException : RefusedException(HttpStatusCode.ServiceUnavailable, GeneralMessage.SERVER_BUSY, retryAfterSeconds = 5)

/**
 * What was sent takes more than one row of the database holds, counted in bytes: a text under its limit in characters can be over,
 * since a letter takes up to four. The same request is refused every time.
 */
class ItemTooLargeException : RefusedException(HttpStatusCode.PayloadTooLarge, GeneralMessage.ITEM_TOO_LARGE)

/** The refusal this failure is, itself or as the cause of a failed read or write; null for any other failure. */
fun Throwable.refusal(): RefusedException? =
    generateSequence(this) { it.cause }.take(8).firstNotNullOfOrNull {
        when {
            it is RefusedException -> it
            it is ApiCallTimeoutException -> DatabaseBusyException()
            it.isTooLargeForDynamoDb() -> ItemTooLargeException()
            else -> null
        }
    }

/** Answers [refusal] with its status, its code and, when waiting helps, Retry-After. */
suspend fun ApplicationCall.respondRefusal(refusal: RefusedException) {
    refusal.retryAfterSeconds?.let { response.headers.append(HttpHeaders.RetryAfter, it.toString()) }
    respond(refusal.status, errorResponse(refusal.serverMessage, refusal.params))
}

/** Whether this failure is the caller's unreadable request (body or parameters) rather than the server's. */
fun Throwable.isMalformedRequest(): Boolean =
    this is MalformedRequestBodyException || this is BadRequestException || this is ContentTransformationException

fun params(vararg pairs: Pair<String, Any?>): Map<String, String> =
    pairs.associate { (key, value) -> key to value.toString() }

/** Like `require`, with a message the apps can translate. */
fun requireInput(condition: Boolean, message: ServerMessage, vararg values: Pair<String, Any?>) {
    if (!condition) throw InvalidInputException(message, params(*values))
}

fun invalidInput(message: ServerMessage, vararg values: Pair<String, Any?>): Nothing =
    throw InvalidInputException(message, params(*values))

fun notFound(message: ServerMessage, vararg values: Pair<String, Any?>): Nothing =
    throw NotFoundException(message, params(*values))

fun conflict(message: ServerMessage, vararg values: Pair<String, Any?>): Nothing =
    throw ConflictException(message, params(*values))

fun forbidden(message: ServerMessage, vararg values: Pair<String, Any?>): Nothing =
    throw ForbiddenException(message, params(*values))

/**
 * The response body for [e]: its own message when it carries one, else [fallback] (filled with
 * [fallbackParams]). Never e's text: an exception's message can name tables and classes, carry
 * an SDK's or a vendor's words, or quote the request. Only its class is logged, at INFO.
 */
fun errorResponseOf(e: Throwable, fallback: ServerMessage, fallbackParams: Map<String, String> = emptyMap()): ErrorResponse {
    if (e is HasServerMessage) return errorResponse(e.serverMessage, e.params)
    fallbackLogger.info("Answered {} for an uncoded {}", fallback.name, e.javaClass.name)
    return errorResponse(fallback, fallbackParams)
}

/** A 5xx is the server's own failure: see [respondInternalError]. */
private fun HttpStatusCode.isServerError(): Boolean = value >= 500

/** A 5xx's body: [e]'s own code when it carries one, else [fallback]; the request id; never a detail. */
private fun ApplicationCall.serverErrorResponse(
    e: Throwable?,
    fallback: ServerMessage,
    fallbackParams: Map<String, String> = emptyMap(),
): ErrorResponse =
    if (e is HasServerMessage) errorResponse(e.serverMessage, e.params, requestId = callId)
    else errorResponse(fallback, fallbackParams, requestId = callId)

/** A 5xx carries no [detail] and carries the request id; see [respondInternalError]. */
suspend fun ApplicationCall.respondMessage(
    status: HttpStatusCode,
    message: ServerMessage,
    vararg values: Pair<String, Any?>,
    detail: String? = null,
) = respond(
    status,
    if (status.isServerError()) serverErrorResponse(null, message, params(*values))
    else errorResponse(message, params(*values), detail),
)

/** A 5xx carries no exception text and carries the request id; see [respondInternalError]. */
suspend fun ApplicationCall.respondError(
    status: HttpStatusCode,
    e: Throwable,
    fallback: ServerMessage,
    vararg fallbackValues: Pair<String, Any?>,
) = respond(
    status,
    if (status.isServerError()) serverErrorResponse(e, fallback, params(*fallbackValues))
    else errorResponseOf(e, fallback, params(*fallbackValues)),
)

/**
 * 500 for an unexpected failure: INTERNAL_ERROR (or the failure's own code) and the request id,
 * which is also the X-Request-Id header. Never the failure's text: it can name tables and
 * classes, carry an SDK's or a vendor's words, or quote the request. That text goes to the log
 * instead, here, once ([logInternalError]); callers don't log it themselves. A request refused
 * for what it would cost ([refusal]) is answered as that refusal. A request the
 * server couldn't read ([isMalformedRequest]) is the caller's: 400 INVALID_REQUEST_FORMAT,
 * without the parser's text, and not logged as a failure. A failure after the response went
 * out (`requireAuthenticatedCustomerId` answers 403 and then throws) answers nothing more and
 * is logged at WARN.
 */
suspend fun ApplicationCall.respondInternalError(e: Throwable) {
    when {
        response.isCommitted -> logInternalError(e, answered = true)
        e.refusal() != null -> respondRefusal(e.refusal()!!)
        e.isMalformedRequest() -> respond(HttpStatusCode.BadRequest, errorResponse(GeneralMessage.INVALID_REQUEST_FORMAT))
        else -> {
            logInternalError(e)
            respond(HttpStatusCode.InternalServerError, serverErrorResponse(e, GeneralMessage.INTERNAL_ERROR))
        }
    }
}

/**
 * The one ERROR line of a 500 (WARN when the response had already gone out, [answered]): method,
 * path (no query string, which can hold search terms and emails), the request id in the
 * `request_id` field, and the failure with every message down its cause chain redacted
 * ([redactedForLog]) and its stack traces kept. The request id is put in the MDC when the caller
 * runs outside CallLogging's (Ktor's CallFailed hook does).
 */
private fun ApplicationCall.logInternalError(e: Throwable, answered: Boolean = false) {
    val requestId = callId
    val method = request.httpMethod.value
    val path = request.path()
    val log = {
        if (answered) internalErrorLogger.warn("Request failed after its response: {} {}", method, path, e.redactedForLog())
        else internalErrorLogger.error("Request failed: {} {}", method, path, e.redactedForLog())
    }
    if (requestId == null || MDC.get(REQUEST_ID_MDC) != null) log()
    else MDC.putCloseable(REQUEST_ID_MDC, requestId).use { log() }
}
