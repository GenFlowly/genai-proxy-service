package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.RequestType
import com.genflowly.models.api.PutRequestAgentMapRequest
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.service.CacheVersionService
import com.genflowly.service.RequestAgentMapAdminService
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("RequestAgentMapActivity")

/**
 * Admin-panel endpoints for the global request-type → agent mapping. The
 * agents and instructions the map points at are created through the regular
 * customer-facing APIs (POST /v1/instruction, POST /v1/agents) — only the
 * global mapping is admin-gated. Behind [adminRoutes] and hidden from the
 * public OpenAPI spec, same posture as the system API key endpoints.
 */
fun Route.registerRequestAgentMapRoutes(
    requestAgentMapAdminService: RequestAgentMapAdminService,
    adminGuard: AdminGuard,
    cacheVersionService: CacheVersionService,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_REQUEST_AGENT_MAP, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list request-agent map entries") {
                call.respondVersioned(cacheVersionService, CacheVersionRepository.Resource.REQUEST_AGENTS) {
                    requestAgentMapAdminService.listMapEntries()
                }
            }
        }

        put(Routes.ADMIN_REQUEST_AGENT_MAP_ENTRY, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to save request-agent map entry") {
                val customerId = call.adminCustomerId
                val requestType = call.parseRequestType() ?: return@put
                val request = call.receive<PutRequestAgentMapRequest>()

                try {
                    requestAgentMapAdminService.putMapEntry(requestType, request, customerId)
                } catch (e: IllegalArgumentException) {
                    return@put call.respondError(HttpStatusCode.BadRequest, e, AgentMessage.AGENT_MAPPING_INVALID)
                }
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            }
        }

        delete(Routes.ADMIN_REQUEST_AGENT_MAP_ENTRY, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to disable request-agent map entry") {
                val customerId = call.adminCustomerId
                val requestType = call.parseRequestType() ?: return@delete
                logger.info("Admin {} disabling request-agent map entry for {}", customerId, requestType)
                // DISABLE, not delete: the row records admin intent, and with no
                // bundled runtime fallback a deleted row would be resurrected by
                // the startup seeder on the next deploy.
                try {
                    requestAgentMapAdminService.disableMapEntry(requestType, customerId)
                } catch (e: IllegalArgumentException) {
                    return@delete call.respondError(HttpStatusCode.BadRequest, e, AdminMessage.ADMIN_NO_MAPPING_TO_DISABLE)
                }
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}

/** Parses {requestType}, responding 400 and returning null when unknown. */
private suspend fun io.ktor.server.application.ApplicationCall.parseRequestType(): RequestType? {
    val param = parameters["requestType"]
        ?: run {
            respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "requestType")
            return null
        }
    return try {
        RequestType.valueOf(param)
    } catch (e: IllegalArgumentException) {
        respondMessage(
            HttpStatusCode.BadRequest,
            AdminMessage.ADMIN_REQUEST_TYPE_UNKNOWN,
            "requestType" to param,
            "validTypes" to RequestType.entries.joinToString()
        )
        null
    }
}
