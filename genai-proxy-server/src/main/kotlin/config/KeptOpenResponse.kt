package com.genflowly.config

import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.response.respondTextWriter
import java.io.IOException
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.withTimeoutOrNull
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("KeptOpenResponse")

/** What a request whose caller left before its answer counts as. */
val CLIENT_CLOSED_REQUEST = HttpStatusCode(499, "Client Closed Request")

/**
 * Answers with the JSON that [answer] comes to, however long that takes. A connection that stays silent is closed on
 * the way, so after [every] the status goes out, and a space each [every] until the JSON, which may have any before it.
 * A failure by then is thrown, for a status of its own; a later one can only be said in the JSON ([failed]).
 * A caller that leaves ends the response only, never [answer].
 */
suspend fun ApplicationCall.respondKeptOpen(answer: Deferred<Result<String>>, every: Duration = 15.seconds, failed: (Throwable) -> String) {
    suspend fun isThere() = withTimeoutOrNull(every) { answer.join() } != null
    if (isThere()) return respondText(answer.await().getOrThrow(), ContentType.Application.Json)
    try {
        respondTextWriter(ContentType.Application.Json) {
            do {
                write(" ")
                flush()
            } while (!isThere())
            write(answer.await().getOrElse(failed))
        }
    } catch (e: IOException) {
        logger.warn("The caller left before its answer: {}", e.message)
        respond(CLIENT_CLOSED_REQUEST, "")
    }
}
