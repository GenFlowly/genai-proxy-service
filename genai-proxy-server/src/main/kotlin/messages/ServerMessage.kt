package com.genflowly.messages

import com.genflowly.models.api.ErrorResponse
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respond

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

/** Builds the body of an error response. [detail] is text the server didn't write — an
 *  exception's or a vendor's — which the apps show after the message as it is. */
fun errorResponse(message: ServerMessage, params: Map<String, String> = emptyMap(), detail: String? = null): ErrorResponse {
    val shownDetail = detail?.takeIf { it.isNotBlank() }
    val allParams = message.literals + params
    return ErrorResponse(
        error = message.text(params) + (shownDetail?.let { ": $it" } ?: ""),
        code = message.name,
        params = allParams.ifEmpty { null },
        detail = shownDetail,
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

/** The response body for [e]: its own message when it carries one, else [fallback] (filled
 *  with [fallbackParams]) with e's text as the detail. */
fun errorResponseOf(e: Throwable, fallback: ServerMessage, fallbackParams: Map<String, String> = emptyMap()): ErrorResponse =
    if (e is HasServerMessage) errorResponse(e.serverMessage, e.params)
    else errorResponse(fallback, fallbackParams, detail = e.message)

suspend fun ApplicationCall.respondMessage(
    status: HttpStatusCode,
    message: ServerMessage,
    vararg values: Pair<String, Any?>,
    detail: String? = null,
) = respond(status, errorResponse(message, params(*values), detail))

suspend fun ApplicationCall.respondError(
    status: HttpStatusCode,
    e: Throwable,
    fallback: ServerMessage,
    vararg fallbackValues: Pair<String, Any?>,
) = respond(status, errorResponseOf(e, fallback, params(*fallbackValues)))

/** 500 for an unexpected failure; its text goes out as the detail, as it always has. */
suspend fun ApplicationCall.respondInternalError(e: Throwable) =
    respond(HttpStatusCode.InternalServerError, errorResponseOf(e, GeneralMessage.INTERNAL_ERROR))
