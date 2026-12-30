package com.genflowly.activity.search

import com.genflowly.messages.errorResponse
import com.genflowly.models.api.SearchErrorResponse
import com.genflowly.providers.SearchRefusedException
import com.genflowly.providers.SearchUnavailableException
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.header
import io.ktor.server.response.respond

/**
 * Answers a search that couldn't run — 502 when the engine failed or has no
 * index to search, a PAYGO refusal relayed as
 * the apps know it (429 LIMIT_REACHED with Retry-After, 503 NO_PLATFORM_KEY,
 * body `{"error", "code", "params"}`) — and returns true, or returns false
 * for any other exception so the route handles it as before.
 */
suspend fun ApplicationCall.respondSearchFailure(e: Exception): Boolean = when (e) {
    is SearchRefusedException -> {
        e.retryAfterSeconds?.let { response.header(HttpHeaders.RetryAfter, it.toString()) }
        respond(e.status, errorResponse(e.serverMessage, e.params))
        true
    }
    is SearchUnavailableException -> {
        respond(
            HttpStatusCode.BadGateway,
            SearchErrorResponse(error = "Search is unavailable", code = SearchErrorResponse.UNAVAILABLE)
        )
        true
    }
    else -> false
}
