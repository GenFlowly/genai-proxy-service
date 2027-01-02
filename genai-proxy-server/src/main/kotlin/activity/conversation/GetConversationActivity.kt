package com.genflowly.activity.conversation

import com.genflowly.Routes
import com.genflowly.config.ConversationReads
import com.genflowly.config.PublicRoute
import com.genflowly.config.respondHeld
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ConversationOutlineResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetConversationResponse
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.routing.Route
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ConversationService
import com.genflowly.service.ConversationAccessDeniedException
import com.genflowly.service.ConversationOpensInMacAppException
import com.genflowly.service.OUTLINE_PAGE_TURNS
import com.genflowly.service.PAGE_MESSAGES
import com.genflowly.utils.PageCursor
import com.genflowly.utils.getAuthenticatedCustomerId
import com.genflowly.utils.withholdsBuildContent


private const val OUTLINE_VIEW = "outline"

@PublicRoute("A conversation shared with PUBLIC is readable from its link without signing in. A non-author, signed in or not, gets the redacted view, whole, by page and as an outline (ConversationService.getConversationHistory): no customer ids, storage keys, instruction ids, tokens, costs or run ids.")
fun Route.registerGetConversationRoutes(
    customerProfileService: CustomerProfileService,
    conversationService: ConversationService,
    reads: ConversationReads = ConversationReads(),
) {
    authenticate("auth0", "apiKey", optional = true) {
        get(Routes.GET_CONVERSATION, {
            tags("Conversations")
            summary = "Get conversation history"
            description = "Returns a conversation's turns, oldest first. With limit it comes in pages, the " +
                    "newest turns first: older says how many turns lie before the page and what they " +
                    "used, and carries the cursor of the page before it; without older nothing lies " +
                    "before. Without limit the whole conversation comes, or, when it is longer than one " +
                    "answer may be, its newest turns that fit, with older. Authentication is " +
                    "optional: unauthenticated callers can only access publicly shared conversations. " +
                    "A build conversation's messages go only to the Mac app (its user agent marker) and " +
                    "developer API keys; anyone else gets its title and space with contentWithheld true " +
                    "and no messages, and 403 for its outline."
            request {
                queryParameter<String>("conversationId") {
                    description = "Conversation to fetch"
                    required = true
                }
                queryParameter<Int>("limit") {
                    description = "Answer one page: whole turns, up to this many messages (1 to $PAGE_MESSAGES) or 1 MB of " +
                            "stored text, whichever comes first, and at least one turn"
                }
                queryParameter<String>("cursor") {
                    description = "older.cursor of a page of this conversation: answer the page before it"
                }
                queryParameter<String>("view") {
                    description = "outline: answer every turn of the conversation as one line (its ids, sender and the " +
                            "start of its prompt: {turns: [{promptMessageId, responseMessageIds, preview, sender}]}). With limit it comes in pages of " +
                            "up to $OUTLINE_PAGE_TURNS turns, the newest first, with older.cursor for the page before"
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Conversation history"
                    body<GetConversationResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing conversationId, or CONVERSATION_CURSOR_INVALID: a cursor that isn't one of this conversation's; read it anew"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "Caller does not have access to this conversation"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.PayloadTooLarge) {
                    description = "CONVERSATION_TOO_LARGE: more than the server reads at once, while the conversation's index isn't filled. " +
                            "A single turn that large comes with CONVERSATION_REPLY_TOO_LARGE as the `error` of the replies left out"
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
                val parameters = call.request.queryParameters
                val conversationId = parameters["conversationId"]

                // TODO think about it
                if (conversationId.isNullOrBlank()) {
                    call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "conversationId")
                    return@get
                }

                val customerId = call.getAuthenticatedCustomerId(customerProfileService) ?: "PUBLIC"

                // Held until the last byte is written: an answer is as large as what it was read from.
                reads.leased(customerId) {
                    val withholdBuildContent = call.withholdsBuildContent()
                    val limit = parameters["limit"]
                    val cursor = parameters["cursor"]
                    if (parameters["view"] == OUTLINE_VIEW) {
                        call.respondHeld(ConversationOutlineResponse.serializer()) {
                            if (limit == null && cursor == null) conversationService.getConversationOutline(conversationId, customerId, withholdBuildContent)
                            else conversationService.getConversationOutlinePage(conversationId, customerId, PageCursor.limit(limit, OUTLINE_PAGE_TURNS), cursor, withholdBuildContent)
                        }
                    } else call.respondHeld(GetConversationResponse.serializer()) {
                        if (limit == null && cursor == null) conversationService.getConversationHistory(conversationId, customerId, withholdBuildContent)
                        else conversationService.getConversationPage(conversationId, customerId, PageCursor.limit(limit, PAGE_MESSAGES), cursor, withholdBuildContent)
                    }
                }

            } catch (e: ConversationAccessDeniedException) {
                call.respondMessage(HttpStatusCode.Forbidden, GeneralMessage.ACCESS_DENIED)
            } catch (e: ConversationOpensInMacAppException) {
                call.respondMessage(HttpStatusCode.Forbidden, e.serverMessage)
            } catch (e: InvalidInputException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}