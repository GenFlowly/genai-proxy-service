package com.genflowly.activity.conversation

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.CreateConversationTitleRequest
import com.genflowly.models.api.CreateConversationTitleResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.ensureAiDataConsent
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.service.ConversationManagementService

private val logger = LoggerFactory.getLogger("CreateConversationTitleRoute")

fun Route.registerCreateConversationTitleRoutes(
    conversationManagementService: ConversationManagementService,
    customerProfileService: CustomerProfileService,
    /** Log request payloads (user content) — off in production, see Routing.kt. */
    logContent: Boolean = false
) {
    authenticate("auth0", "apiKey") {
        post(Routes.CREATE_CONVERSATION_TITLE, {
            tags("Conversations")
            summary = "Generate a conversation title"
            description = "Uses AI to generate and store a short title for the conversation based " +
                    "on the prompt and instruction name, or returns the one it has. Only for a caller " +
                    "who can read the conversation."
            request {
                body<CreateConversationTitleRequest> {
                    description = "Conversation, prompt and instruction context"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Generated title"
                    body<CreateConversationTitleResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Malformed request body"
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
                val request = call.receive<CreateConversationTitleRequest>()
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                if (!call.ensureAiDataConsent(customerProfileService)) return@post

                logger.info(
                    "Received CreateConversationTitle request from customerId {} — conversationId={} promptLength={}",
                    customerId, request.conversationId, request.prompt.length
                )
                if (logContent) {
                    logger.info("CreateConversationTitle request payload: {}", request)
                }

                val title = conversationManagementService.createConversationTitle(
                    request.conversationId,
                    customerId,
                    request.prompt,
                    request.instructionName
                )

                call.respond(
                    HttpStatusCode.OK,
                    CreateConversationTitleResponse(title = title)
                )

            } catch (e: ConversationAccessDeniedException) {
                call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.ACCESS_DENIED)
            } catch (e: SerializationException) {
                logger.warn("Malformed CreateConversationTitle request ({})", e.javaClass.simpleName)
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}
