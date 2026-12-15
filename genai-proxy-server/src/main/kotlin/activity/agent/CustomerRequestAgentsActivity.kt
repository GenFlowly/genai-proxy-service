package com.genflowly.activity.agent

import com.genflowly.Routes
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.RequestType
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetCustomerRequestAgentsResponse
import com.genflowly.models.api.PutCustomerRequestAgentRequest
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.CustomerRequestAgentMapService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("CustomerRequestAgentsActivity")

private suspend fun ApplicationCall.parseRequestTypeOrRespond(): RequestType? {
    val raw = parameters["requestType"] ?: run {
        respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "requestType")
        return null
    }
    return runCatching { RequestType.valueOf(raw) }.getOrElse {
        respondMessage(
            HttpStatusCode.BadRequest,
            AgentMessage.AGENT_REQUEST_TYPE_UNKNOWN,
            "requestType" to raw,
            "validTypes" to RequestType.entries.joinToString { it.name }
        )
        null
    }
}

/**
 * Customer-facing default-action overrides: each user can point the internal
 * request types (titles, persona, memory extraction) at one of their own
 * agents. Same table as the admin SYSTEM map, scoped to the customerId —
 * their entry wins over the SYSTEM mapping for their requests only.
 */
fun Route.registerCustomerRequestAgentRoutes(
    customerRequestAgentMapService: CustomerRequestAgentMapService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.REQUEST_AGENT_MAP, {
            tags("Agents")
            summary = "List default actions and this account's agent overrides"
            response {
                code(HttpStatusCode.OK) { body<GetCustomerRequestAgentsResponse>() }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                call.respond(customerRequestAgentMapService.listEntries(customerId))
            } catch (e: Exception) {
                logger.error("Failed to list customer request-agent entries", e)
                call.respondInternalError(e)
            }
        }

        put(Routes.REQUEST_AGENT_MAP_ENTRY, {
            tags("Agents")
            summary = "Map a default action to one of this account's agents"
            request {
                pathParameter<String>("requestType") { description = "Action to override" }
                body<PutCustomerRequestAgentRequest> { required = true }
            }
            response {
                code(HttpStatusCode.OK) { description = "Override saved" }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val requestType = call.parseRequestTypeOrRespond() ?: return@put
                val request = call.receive<PutCustomerRequestAgentRequest>()
                try {
                    customerRequestAgentMapService.putEntry(customerId, requestType, request)
                } catch (e: IllegalArgumentException) {
                    return@put call.respondError(HttpStatusCode.BadRequest, e, AgentMessage.AGENT_MAPPING_INVALID)
                }
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            } catch (e: SerializationException) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            } catch (e: Exception) {
                logger.error("Failed to save customer request-agent entry", e)
                call.respondInternalError(e)
            }
        }

        delete(Routes.REQUEST_AGENT_MAP_ENTRY, {
            tags("Agents")
            summary = "Remove this account's override for a default action"
            request {
                pathParameter<String>("requestType") { description = "Action to reset" }
            }
            response {
                code(HttpStatusCode.NoContent) { description = "Override removed" }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val requestType = call.parseRequestTypeOrRespond() ?: return@delete
                customerRequestAgentMapService.deleteEntry(customerId, requestType)
                call.respond(HttpStatusCode.NoContent)
            } catch (e: Exception) {
                logger.error("Failed to delete customer request-agent entry", e)
                call.respondInternalError(e)
            }
        }
    }
}
