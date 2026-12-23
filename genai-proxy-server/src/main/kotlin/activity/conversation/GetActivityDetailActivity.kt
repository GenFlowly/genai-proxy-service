package com.genflowly.activity.conversation

import com.genflowly.Routes
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.repository.ActivityDetailRepository
import com.genflowly.service.ConversationOpensInMacAppException
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.StoredTextScrub
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.withholdsBuildContent
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.json.JsonObject

/**
 * The full texts of a reply's llm steps (system message, prompt, response),
 * which the activity log only excerpts. Served to the reply's author alone,
 * the viewer who also gets its activity log unredacted; anyone else, like a
 * reply with no record, gets 404, so the route never tells who wrote what.
 * A build conversation's replies answer only the Mac app and developer keys;
 * anyone else who can access it gets 403 CONVERSATION_OPENS_IN_MAC_APP.
 */
fun Route.registerGetActivityDetailRoutes(
    customerProfileService: CustomerProfileService,
    conversationService: ConversationService,
    activityDetails: ActivityDetailRepository,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.MESSAGE_ACTIVITY_DETAIL, {
            tags("Conversations")
            summary = "The full texts of a reply's llm steps"
            description = "Returns {\"v\":1,\"steps\":{\"<step id>\":{\"system\",\"prompt\",\"response\",…_chars}}} " +
                    "for a reply you wrote. Each text is present only when the step sent it; *_chars gives " +
                    "the full length of a text that was cut."
            request {
                pathParameter<String>("conversationId") { description = "Conversation of the reply" }
                pathParameter<String>("messageId") { description = "The reply's message id" }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "The reply's step texts"
                    body<JsonObject>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "A build conversation outside the Mac app (CONVERSATION_OPENS_IN_MAC_APP)"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "No step texts, or the reply isn't yours"
                    body<ErrorResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val conversationId = call.parameters["conversationId"].orEmpty()
            val messageId = call.parameters["messageId"].orEmpty()
            suspend fun notFound() = call.respondMessage(
                HttpStatusCode.NotFound, ConversationMessage.CONVERSATION_MESSAGE_NOT_FOUND,
                "messageId" to messageId, "conversationId" to conversationId,
            )
            if (!ActivityDetailRepository.isSafeId(conversationId) || !ActivityDetailRepository.isSafeId(messageId)) {
                notFound()
                return@get
            }
            try {
                val message = conversationService.messageIfAuthor(
                    conversationId, messageId, customerId, withholdBuildContent = call.withholdsBuildContent()
                )
                val record = message?.let { activityDetails.get(it.customerId, conversationId, messageId) }
                if (record == null) notFound() else call.respond(StoredTextScrub.activity(record))
            } catch (e: ConversationOpensInMacAppException) {
                call.respondError(HttpStatusCode.Forbidden, e, ConversationMessage.CONVERSATION_OPENS_IN_MAC_APP)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}
