package com.genflowly.activity.generation

import com.genflowly.Routes
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ConversationOpensInMacAppException
import com.genflowly.service.ConversationService
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.withholdsBuildContent

fun Route.registerGetAIUsageActivityRoutes(
    conversationService: ConversationService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0", "apiKey") {
        get(Routes.GET_AI_USAGE, {
            tags("Generation")
            summary = "Get token usage for a message"
            description = "Returns token usage counters (e.g. inputTokens, outputTokens) for a " +
                    "single message in a conversation the caller can read, split by model when the " +
                    "turn ran on more than one. A build conversation's messages answer only the Mac app " +
                    "and developer API keys."
            request {
                queryParameter<String>("conversationId") {
                    description = "Conversation containing the message"
                    required = true
                }
                queryParameter<String>("messageId") {
                    description = "Message to fetch usage for"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Token usage counters and exact USD cost for the message"
                    body<com.genflowly.models.api.MessageUsageResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing conversationId or messageId"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "A build conversation outside the Mac app (CONVERSATION_OPENS_IN_MAC_APP)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "Message not found or usage not available"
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
                val messageId = call.request.queryParameters["messageId"]

                if (conversationId.isNullOrBlank() || messageId.isNullOrBlank()) {
                    call.respondMessage(
                        HttpStatusCode.BadRequest,
                        GeneralMessage.MISSING_PARAMETER,
                        "name" to "conversationId, messageId"
                    )
                    return@get
                }

                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)

                val usage = conversationService.getMessageUsage(
                    conversationId, messageId, customerId, withholdBuildContent = call.withholdsBuildContent()
                )
                if (usage != null) {
                    call.respond(usage)
                } else {
                    call.respondMessage(HttpStatusCode.NotFound, GenerationMessage.GENERATION_USAGE_NOT_FOUND)
                }

            } catch (e: ConversationOpensInMacAppException) {
                call.respondError(HttpStatusCode.Forbidden, e, ConversationMessage.CONVERSATION_OPENS_IN_MAC_APP)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}
