package com.genflowly.activity.search

import com.genflowly.models.api.SearchErrorResponse
import com.genflowly.providers.SearchUnavailableException
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.response.respond

/**
 * Answers a search that couldn't run — 502 when the engine failed or has no
 * index to search — and returns true, or returns false for any other
 * exception so the route handles it as before.
 */
suspend fun ApplicationCall.respondSearchFailure(e: Exception): Boolean = when (e) {
    is SearchUnavailableException -> {
        respond(
            HttpStatusCode.BadGateway,
            SearchErrorResponse(error = "Search is unavailable", code = SearchErrorResponse.UNAVAILABLE)
        )
        true
    }
    else -> false
}
