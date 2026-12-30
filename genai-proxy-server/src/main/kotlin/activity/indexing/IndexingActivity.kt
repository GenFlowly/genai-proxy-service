package com.genflowly.activity.indexing

import com.genflowly.Routes
import com.genflowly.messages.SearchMessage
import com.genflowly.messages.refusal
import com.genflowly.messages.respondMessage
import com.genflowly.messages.respondRefusal
import com.genflowly.models.api.DeleteIndexedChatsResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.OlderItemsResponse
import com.genflowly.models.api.StatusResponse
import com.genflowly.service.ConversationIndexingService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.OlderItems
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.redactedForLog
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.call
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlin.coroutines.cancellation.CancellationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("IndexingActivity")

/** Settings > Defaults > Search index. Requires an Auth0 JWT. */
fun Route.registerIndexingRoutes(
    conversationIndexingService: ConversationIndexingService,
    customerProfileService: CustomerProfileService,
    olderItems: OlderItems,
) {
    authenticate("auth0") {
        get(Routes.OLDER_ITEMS, {
            tags("Indexing")
            summary = "Whether older items could be embedded again"
            description = "canEmbedAgain is true after the account's embedding model moved to another family, whose vectors " +
                "can't be compared with those of the items saved before. model and vendor are what they would be embedded with."
            response { code(HttpStatusCode.OK) { body<OlderItemsResponse>() } }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val model = olderItems.offer(customerId)
            call.respond(OlderItemsResponse(canEmbedAgain = model != null, model = model?.modelName, vendor = model?.vendor?.name))
        }

        post(Routes.OLDER_ITEMS_EMBED_AGAIN, {
            tags("Indexing")
            summary = "Embed older items again with the account's model"
            description = "Every item of the signed-in customer is embedded with their embedding model, in the background and on " +
                "their own key: their provider charges for it. It starts once for a change of model. No body."
            response {
                code(HttpStatusCode.Accepted) { description = "Started" }
                code(HttpStatusCode.Conflict) {
                    description = "SEARCH_OLDER_ITEMS_UP_TO_DATE: it was started already, or there is nothing to embed again"
                    body<ErrorResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val started = try {
                olderItems.embedAgain(customerId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                e.refusal()?.let { return@post call.respondRefusal(it) }
                logger.error("Older items could not be sent", e.redactedForLog())
                return@post call.respondMessage(HttpStatusCode.InternalServerError, SearchMessage.SEARCH_OLDER_ITEMS_FAILED)
            }
            if (started) call.respond(HttpStatusCode.Accepted, StatusResponse("started"))
            else call.respondMessage(HttpStatusCode.Conflict, SearchMessage.SEARCH_OLDER_ITEMS_UP_TO_DATE)
        }

        delete(Routes.INDEXED_CHATS, {
            tags("Indexing")
            summary = "Delete indexed chats"
            description = "Removes every chat the customer's vector DB holds for search, and the chats still " +
                "waiting to be indexed. Whether new chats are indexed is the indexChats preference. " +
                "Web-app only: requires an Auth0 JWT."
            response {
                code(HttpStatusCode.OK) {
                    description = "Indexed chats deleted"
                    body<DeleteIndexedChatsResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "The vector DB could not be cleared"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val deleted = conversationIndexingService.deleteIndexedChats(customerId)
                call.respond(HttpStatusCode.OK, DeleteIndexedChatsResponse(status = "success", deleted = deleted))
            } catch (e: Exception) {
                e.refusal()?.let { return@delete call.respondRefusal(it) }
                logger.error("Error deleting indexed chats", e.redactedForLog())
                call.respondMessage(HttpStatusCode.InternalServerError, SearchMessage.SEARCH_INDEXED_CHATS_DELETE_FAILED)
            }
        }
    }
}
