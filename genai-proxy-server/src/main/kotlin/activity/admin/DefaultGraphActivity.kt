package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.service.GraphService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("DefaultGraphActivity")

/**
 * Admin management of the System-published default graph — the graph served to
 * every customer without an own default graph. There is no per-customer
 * seeding: publishing/updating here takes effect immediately for all
 * non-forked customers. Behind [adminRoutes] and hidden from the public
 * OpenAPI spec, same posture as the request-agent map endpoints.
 */
fun Route.registerDefaultGraphRoutes(
    graphService: GraphService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_DEFAULT_GRAPH, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to get System default graph") {
                val agent = graphService.getSystemDefaultAgentOrNull()
                if (agent == null) {
                    call.respondMessage(HttpStatusCode.NotFound, AgentMessage.AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED)
                } else {
                    call.respond(agent)
                }
            }
        }

        post(Routes.ADMIN_DEFAULT_GRAPH, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to publish System default graph") {
                val req = call.receive<CreateGraphAgentRequest>()
                logger.info("Admin {} publishing the System default graph", call.adminCustomerId)
                val published = try {
                    graphService.publishSystemDefaultGraph(req)
                } catch (e: IllegalArgumentException) {
                    return@post call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
                }
                call.respond(published)
            }
        }

        put(Routes.ADMIN_DEFAULT_GRAPH, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to update System default graph") {
                val req = call.receive<UpdateAgentRequest>()
                logger.info("Admin {} updating the System default graph", call.adminCustomerId)
                val updated = try {
                    graphService.updateSystemDefaultGraph(req, call.adminCustomerId)
                } catch (e: IllegalArgumentException) {
                    return@put call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
                } catch (e: IllegalStateException) {
                    // Thrown by the service only: no System graph published yet.
                    return@put call.respondError(HttpStatusCode.NotFound, e, AgentMessage.AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED)
                }
                call.respond(updated)
            }
        }
    }
}
