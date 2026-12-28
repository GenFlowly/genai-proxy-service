package com.genflowly.activity.agent

import com.genflowly.Routes
import com.genflowly.config.ConversationReads
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.AgentSpecMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.refusal
import com.genflowly.messages.requireInput
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.messages.respondRefusal
import com.genflowly.models.api.AgentValidationResponse
import com.genflowly.models.api.AgentDraftCheckRequest
import com.genflowly.models.api.AgentSpecRequest
import com.genflowly.models.api.AgentValidationErrorResponse
import com.genflowly.models.api.AgentSpecCheckResponse
import com.genflowly.models.api.AgentSpecRenderRequest
import com.genflowly.models.api.AgentSpecRenderResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.ImportAgentResponse
import com.genflowly.service.AgentSpecInvalidException
import com.genflowly.service.AgentSpecService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.GraphValidationException
import com.genflowly.utils.bearerToken
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.redactedForLog
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.ContentDisposition
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("AgentSpecActivity")

/**
 * Agents as YAML or JSON specs: check one without saving, import one as a
 * new agent, export an agent.
 */
fun Route.registerAgentSpecRoutes(
    agentSpecService: AgentSpecService,
    customerProfileService: CustomerProfileService,
    reads: ConversationReads = ConversationReads(),
) {
    authenticate("auth0", "apiKey") {
        post(Routes.AGENT_SPEC_VALIDATE, {
            tags("Agents")
            summary = "Check an agent spec"
            description = "Every issue with a YAML or JSON agent spec ({stepId, field, message, line}; none when it " +
                    "can be imported) and what each step can read. Writes nothing."
            request { body<AgentSpecRequest>() }
            response {
                code(HttpStatusCode.OK) { body<AgentSpecCheckResponse>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val req = call.receive<AgentSpecRequest>()
                call.respond(agentSpecService.validate(customerId, req.spec, req.format, req.stepIds))
            }
        }

        post(Routes.AGENT_SPEC_RENDER, {
            tags("Agents")
            summary = "Show an editor's agent as a spec"
            description = "The agent the editor holds, saved or not, as YAML or JSON, and the node each step id " +
                    "stands for, to pass back to validate. Writes nothing."
            request { body<AgentSpecRenderRequest>() }
            response {
                code(HttpStatusCode.OK) { body<AgentSpecRenderResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val req = call.receive<AgentSpecRenderRequest>()
                val format = req.format.lowercase()
                requireInput(format == "yaml" || format == "json", AgentSpecMessage.AGENT_SPEC_FORMAT_INVALID)
                val exported = agentSpecService.specOf(customerId, req.graph)
                call.respond(AgentSpecRenderResponse(agentSpecService.render(exported.spec, format), exported.stepIds))
            }
        }

        post(Routes.AGENT_DRAFT_CHECK, {
            tags("Agents")
            summary = "Check the editor's agent, saved or not"
            description = "The same check as GET /agents/{graphId}/validation for the agent the editor holds: every " +
                    "issue and, for each step (by the editor's node ids, new ones included), the values it can read. " +
                    "Writes nothing."
            request { body<AgentDraftCheckRequest>() }
            response {
                code(HttpStatusCode.OK) { body<AgentValidationResponse>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val req = call.receive<AgentDraftCheckRequest>()
                call.respond(agentSpecService.checkDraft(customerId, req.graph))
            }
        }

        post(Routes.AGENT_SPEC_IMPORT, {
            tags("Agents")
            summary = "Import an agent spec as a new agent"
            description = "Checks the spec first: with any issue it answers 400 with every issue and writes nothing. " +
                    "Otherwise creates the instructions and helpers the spec needs (reusing an identical helper; a " +
                    "different one with a taken name becomes \"Name (2)\"), then the agent."
            request { body<AgentSpecRequest>() }
            response {
                code(HttpStatusCode.OK) { body<ImportAgentResponse>() }
                code(HttpStatusCode.BadRequest) { body<AgentValidationErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val req = call.receive<AgentSpecRequest>()
                call.respond(agentSpecService.import(customerId, req.spec, req.format, call.bearerToken()))
            }
        }

        get(Routes.AGENT_SPEC_EXPORT, {
            tags("Agents")
            summary = "Export an agent as a spec"
            description = "The agent as YAML (default) or JSON, without ids or account data: its steps, routes, " +
                    "and the helpers and instructions it uses."
            request {
                pathParameter<String>("graphId") { description = "Agent graph to export" }
                queryParameter<String>("format") { description = "yaml (default) or json" }
            }
            response {
                code(HttpStatusCode.OK) { description = "The spec text" }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
                code(HttpStatusCode.PayloadTooLarge) {
                    description = "AGENT_EXPORT_TOO_LARGE: the instructions it uses are too large to export together"
                    body<ErrorResponse>()
                }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val format = call.request.queryParameters["format"]?.lowercase() ?: "yaml"
                requireInput(format == "yaml" || format == "json", AgentSpecMessage.AGENT_SPEC_FORMAT_INVALID)
                reads.leased(customerId) {
                    val spec = agentSpecService.export(customerId, call.parameters["graphId"]!!)
                    val name = AgentSpecService.slug((spec["name"] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: "", '-')
                        .ifEmpty { "agent" }
                    call.response.header(
                        HttpHeaders.ContentDisposition,
                        ContentDisposition.Attachment.withParameter(ContentDisposition.Parameters.FileName, "$name.agent.$format").toString(),
                    )
                    call.respondText(
                        agentSpecService.render(spec, format),
                        if (format == "json") ContentType.Application.Json else ContentType("application", "yaml"),
                    )
                }
            }
        }
    }
}

/** Resolves the caller's account and maps refusals: an invalid spec 400 with every issue, an unknown agent 404. */
private suspend fun handle(
    call: ApplicationCall,
    customerProfileService: CustomerProfileService,
    block: suspend (customerId: String) -> Unit,
) {
    val customerId = try {
        call.requireAuthenticatedCustomerId(customerProfileService)
    } catch (e: IllegalStateException) {
        return // already answered 403
    }
    try {
        block(customerId)
    } catch (e: SerializationException) {
        call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: AgentSpecInvalidException) {
        call.respond(HttpStatusCode.BadRequest, AgentValidationErrorResponse.of(e.issues))
    } catch (e: GraphValidationException) {
        call.respond(HttpStatusCode.BadRequest, AgentValidationErrorResponse.of(e.issues))
    } catch (e: IllegalArgumentException) {
        call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: IllegalStateException) {
        call.respondError(HttpStatusCode.NotFound, e, AgentMessage.AGENT_NOT_FOUND)
    } catch (e: Exception) {
        e.refusal()?.let { return call.respondRefusal(it) }
        logger.error("Agent spec request failed for $customerId", e.redactedForLog())
        call.respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
    }
}
