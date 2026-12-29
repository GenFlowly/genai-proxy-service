package com.genflowly.activity.search

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.SearchErrorResponse
import com.genflowly.models.api.SearchResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.UnifiedSearchService
import com.genflowly.utils.DEVELOPER_SEARCH_TYPES
import com.genflowly.utils.ensureAiDataConsent
import com.genflowly.utils.isDeveloperApiKey
import com.genflowly.utils.SPACE_PARAM
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.spaceParam
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route

private const val DEFAULT_LIMIT = 10
private const val MAX_LIMIT = 50

fun Route.registerSearchRoutes(
    customerProfileService: CustomerProfileService,
    unifiedSearchService: UnifiedSearchService
) {
    authenticate("auth0", "apiKey") {
        get(Routes.SEARCH, {
            tags("Search")
            summary = "Semantic search across the customer's data"
            description = "Searches conversations, memories, instructions and parts by meaning. " +
                    "Query parameter 'q' is required; 'limit' caps results (max $MAX_LIMIT); " +
                    "'types' optionally restricts the searched data types as a comma-separated " +
                    "list (e.g. types=conversation,memory); 'space' (chat by default, or build) " +
                    "keeps only that space's conversations. Returns matched items ranked by " +
                    "similarity, each with its best-matching snippet. With a developer API key only " +
                    "conversations are searched: the other types need a signed-in session."
            response {
                code(HttpStatusCode.OK) {
                    description = "Matching items across all searched data types, best match first"
                    body<SearchResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing or blank 'q' query parameter, or unknown '$SPACE_PARAM' (SPACE_INVALID)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Conflict) {
                    description = "Search isn't set up for this customer (code SEARCH_NOT_CONFIGURED); " +
                            "'reason' names the missing setting: VECTOR_DB_NOT_CONFIGURED or EMBEDDING_KEY_MISSING"
                    body<SearchErrorResponse>()
                }
                code(HttpStatusCode.BadGateway) {
                    description = "The search backend failed (code SEARCH_UNAVAILABLE)"
                    body<SearchErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                if (!call.ensureAiDataConsent(customerProfileService)) return@get

                val query = call.request.queryParameters["q"]?.trim()
                if (query.isNullOrBlank()) {
                    call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "q")
                    return@get
                }
                val limit = (call.request.queryParameters["limit"]?.toIntOrNull() ?: DEFAULT_LIMIT)
                    .coerceIn(1, MAX_LIMIT)
                val types = call.request.queryParameters["types"]
                    ?.split(',')
                    ?.map { it.trim().lowercase() }
                    ?.filter { it.isNotBlank() }
                    ?.takeIf { it.isNotEmpty() }
                val space = try {
                    call.spaceParam()
                } catch (e: InvalidInputException) {
                    call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
                    return@get
                }

                val keyCaller = call.isDeveloperApiKey()
                val searched = if (keyCaller) (types ?: DEVELOPER_SEARCH_TYPES.toList()).filter { it in DEVELOPER_SEARCH_TYPES } else types
                if (searched != null && searched.isEmpty()) {
                    call.respond(HttpStatusCode.OK, SearchResponse(results = emptyList()))
                    return@get
                }
                val found = unifiedSearchService.search(customerId, query, limit, searched, space)
                val results = found.results.filter { !keyCaller || it.type in DEVELOPER_SEARCH_TYPES }

                call.respond(HttpStatusCode.OK, found.copy(results = results))
            } catch (e: Exception) {
                if (call.respondSearchFailure(e)) return@get
                call.respondInternalError(e)
            }
        }
    }
}
