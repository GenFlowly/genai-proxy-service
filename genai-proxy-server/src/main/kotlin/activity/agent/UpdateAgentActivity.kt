package com.genflowly.activity.agent

import com.genflowly.Routes
import com.genflowly.activity.admin.AdminDecision
import com.genflowly.activity.admin.AdminGuard
import com.genflowly.activity.admin.recordAdminAction
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.MalformedRequestBodyException
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.service.AdminAuditService
import com.genflowly.service.CustomerProfileService
import com.genflowly.models.api.AgentValidationErrorResponse
import com.genflowly.service.GraphService
import com.genflowly.service.asCaller
import com.genflowly.service.GraphValidationException
import com.genflowly.service.SystemAgentEditForbiddenException
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.DefaultJson
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.models.api.AgentResponse
import com.genflowly.models.api.UpdateAgentRequest
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("UpdateAgentActivity")

fun Route.registerUpdateAgentRoutes(
    graphService: GraphService,
    customerProfileService: CustomerProfileService,
    adminGuard: AdminGuard,
) {
    authenticate("auth0", "apiKey") {
        /**
         * PUT /api/v1/agents/{graphId}
         *
         * Edits an agent (graph + nodes) in place with full LangGraph structural validation.
         *
         * Editable graph fields : name, isDefault, maxIterations, entryPoint, edges, category
         * Editable per-node fields: name, config  (nodeType is NOT editable here)
         * nodeIds are immutable via this endpoint — use the graph-node CRUD APIs.
         *
         * System agents are read-only for everyone but an admin signed in to the
         * admin panel, who passes the same checks as /api/v1/admin ([AdminGuard])
         * and whose edit is written to the admin audit log. Everyone else forks
         * first (POST /api/v1/agents/{graphId}/fork), then edits the fork.
         *
         * Responses:
         *   200  — updated AgentResponse (hydrated graph + nodes)
         *   400  — structural validation failure (descriptive error message)
         *   403  — System agent targeted by a non-admin (fork to edit)
         *   404  — graphId not found or not owned by this customer
         *   500  — unexpected server error
         */
        put(Routes.UPDATE_AGENT, {
            tags("Agents")
            summary = "Update an agent"
            description = "Edits an agent (graph + nodes) in place with full structural validation. " +
                    "Editable graph fields: name, isDefault, maxIterations, entryPoint, edges, category. " +
                    "Editable per-node fields: name, config. nodeType and nodeIds are immutable here. " +
                    "System agents are read-only — fork them first via POST /agents/{graphId}/fork."
            request {
                pathParameter<String>("graphId") {
                    description = "Agent graph to update"
                }
                body<UpdateAgentRequest> {
                    description = "Graph and node changes to apply"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "The updated agent (hydrated graph + nodes)"
                    body<AgentResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Structural validation failure"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Forbidden) {
                    description = "System agents are read-only — fork to edit"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "graphId not found or not owned by this customer"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            val graphId = call.parameters["graphId"] ?: return@put call.respondMessage(
                HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "graphId"
            )
            var systemEditor: String? = null
            var bodySha256: String? = null
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val body = call.receive<ByteArray>()
                val req = updateAgentRequestOf(body)
                val response = call.asCaller {
                    graphService.updateAgent(customerId, graphId, req) {
                        systemEditor = call.systemAgentEditor(adminGuard, customerId)
                        bodySha256 = systemEditor?.let { AdminAuditService.redactedBodyHash(body) }
                        systemEditor != null
                    }
                }
                call.respond(response)
            } catch (e: GraphValidationException) {
                logger.warn("Agent validation failed: ${e.issues.size} issue(s): ${e.message}")
                call.respond(HttpStatusCode.BadRequest, AgentValidationErrorResponse.of(e.issues))
            } catch (e: IllegalArgumentException) {
                // Structural validation failure or node-not-in-graph error
                logger.warn("Agent update validation failed for graphId=$graphId: ${e.message}")
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: ConflictException) {
                logger.info("Agent update refused for graphId=$graphId: ${e.message}")
                call.respondError(HttpStatusCode.Conflict, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: SystemAgentEditForbiddenException) {
                logger.warn("System agent edit refused for graphId=$graphId")
                call.respondError(HttpStatusCode.Forbidden, e, GeneralMessage.FORBIDDEN)
            } catch (e: IllegalStateException) {
                // Graph not found or ownership check failed
                logger.warn("Agent update not found for graphId=$graphId: ${e.message}")
                call.respondError(HttpStatusCode.NotFound, e, AgentMessage.AGENT_NOT_FOUND)
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
            systemEditor?.let { adminGuard.recordAdminAction(call, it, bodySha256) }
        }
    }
}

/** The body as the server's JSON reads it; an unreadable one is the caller's bad request. */
private fun updateAgentRequestOf(body: ByteArray): UpdateAgentRequest = try {
    DefaultJson.decodeFromString(UpdateAgentRequest.serializer(), body.decodeToString())
} catch (e: Exception) {
    throw MalformedRequestBodyException()
}

/**
 * The admin who may edit a System agent on this call, or null: [AdminGuard.decide] lets the call
 * through (an admin-panel JWT of an allowlisted admin whose email Auth0 verified, an allowed
 * Origin, within the admin rate limit), the guard has an audit log to record the edit in, and the
 * admin is [customerId]. A developer API key or a web-app token never qualifies.
 */
private suspend fun ApplicationCall.systemAgentEditor(adminGuard: AdminGuard, customerId: String): String? {
    if (adminGuard.audit == null) return null
    val decision = adminGuard.decide(this) as? AdminDecision.Allow ?: return null
    return decision.adminCustomerId.takeIf { it == customerId }
}
