package com.genflowly.activity.conversation

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetConversationResponse
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.principal
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ConversationService
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.utils.desktopRunnerId
import com.genflowly.utils.getAuthenticatedCustomerId



fun Route.registerGetConversationRoutes(
    customerProfileService: CustomerProfileService,
    conversationService: ConversationService
) {
    authenticate("auth0", "apiKey", optional = true) {
        get(Routes.GET_CONVERSATION, {
            tags("Conversations")
            summary = "Get conversation history"
            description = "Returns the full message history of a conversation. Authentication is " +
                    "optional: unauthenticated callers can only access publicly shared conversations. " +
                    "A build conversation's messages go only to the Mac app (its user agent marker) and " +
                    "developer API keys; anyone else gets its title and space with contentWithheld true " +
                    "and no messages."
            request {
                queryParameter<String>("conversationId") {
                    description = "Conversation to fetch"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Conversation history"
                    body<GetConversationResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing conversationId"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "Caller does not have access to this conversation"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val conversationId = call.request.queryParameters["conversationId"]

                // TODO think about it
                if (conversationId.isNullOrBlank()) {
                    call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "conversationId")
                    return@get
                }

                val customerId = call.getAuthenticatedCustomerId(customerProfileService) ?: "PUBLIC"
                // Build conversations are read in the Mac app; a developer key reads its own data as it is.
                val withholdBuildContent = call.principal<ApiKeyPrincipal>() == null &&
                    desktopRunnerId(call.request.headers[HttpHeaders.UserAgent]) == null

                val response = conversationService.getConversationHistory(conversationId, customerId, withholdBuildContent)
                call.respond(response)

            } catch (e: ConversationAccessDeniedException) {
                call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.ACCESS_DENIED)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}