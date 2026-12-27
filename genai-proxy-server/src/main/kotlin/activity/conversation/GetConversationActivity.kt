package com.genflowly.activity.conversation

import com.genflowly.Routes
import com.genflowly.config.ConversationReads
import com.genflowly.config.PublicRoute
import com.genflowly.config.respondHeld
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetConversationResponse
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.routing.Route
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ConversationService
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.utils.getAuthenticatedCustomerId
import com.genflowly.utils.withholdsBuildContent



@PublicRoute("A conversation shared with PUBLIC is readable from its link without signing in. A non-author, signed in or not, gets the redacted view (ConversationService.getConversationHistory): no customer ids, storage keys, instruction ids, tokens, costs or run ids.")
fun Route.registerGetConversationRoutes(
    customerProfileService: CustomerProfileService,
    conversationService: ConversationService,
    reads: ConversationReads = ConversationReads(),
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
                code(HttpStatusCode.PayloadTooLarge) {
                    description = "CONVERSATION_TOO_LARGE: longer than the server reads at once"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.ServiceUnavailable) {
                    description = "SERVER_BUSY: too many long conversations are being read; try again after Retry-After seconds"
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

                // Held until the last byte is written: an answer is as large as what it was read from.
                reads.leased(customerId) {
                    call.respondHeld(GetConversationResponse.serializer()) {
                        conversationService.getConversationHistory(
                            conversationId, customerId, withholdBuildContent = call.withholdsBuildContent()
                        )
                    }
                }

            } catch (e: ConversationAccessDeniedException) {
                call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.ACCESS_DENIED)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}