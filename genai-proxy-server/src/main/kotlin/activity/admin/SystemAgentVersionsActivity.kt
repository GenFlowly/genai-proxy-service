package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.VersionedType
import com.genflowly.models.api.AgentValidationErrorResponse
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.service.GraphValidationException
import com.genflowly.service.VersioningService
import com.genflowly.utils.bearerToken
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("SystemAgentVersionsActivity")

private const val DEFAULT_PAGE = 50

/**
 * Admins edit System agents as customers edit their own: a draft that saves
 * as they edit, Commit with a message, history, Compare and Restore. The
 * draft is the admin's own; a commit is recorded as an ADMIN version with
 * the admin as author and is what every customer runs. Only System agents
 * are found here (404 for anything else). Behind [adminRoutes].
 */
fun Route.registerSystemAgentVersionRoutes(
    versioningService: VersioningService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_AGENT_VERSIONS, { hidden = true }) {
            call.systemAgent("Failed to list a System agent's versions") { graphId ->
                val before = call.request.queryParameters["before"]?.toIntOrNull()
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: DEFAULT_PAGE
                call.respond(versioningService.history(call.adminCustomerId, VersionedType.AGENT, graphId, before, limit, admin = true))
            }
        }

        get(Routes.ADMIN_AGENT_VERSION, { hidden = true }) {
            call.systemAgent("Failed to read a System agent's version") { graphId ->
                val version = call.parameters["version"]?.toIntOrNull()
                    ?: return@systemAgent call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "version")
                call.respond(versioningService.version(call.adminCustomerId, VersionedType.AGENT, graphId, version, admin = true))
            }
        }

        get(Routes.ADMIN_AGENT_DRAFT, { hidden = true }) {
            call.systemAgent("Failed to read a System agent's draft") { graphId ->
                call.respond(versioningService.draft(call.adminCustomerId, VersionedType.AGENT, graphId, admin = true))
            }
        }

        put(Routes.ADMIN_AGENT_DRAFT, { hidden = true }) {
            call.systemAgent("Failed to save a System agent's draft") { graphId ->
                val req = call.receive<SaveDraftRequest>()
                call.respond(versioningService.saveDraft(call.adminCustomerId, VersionedType.AGENT, graphId, req, admin = true))
            }
        }

        delete(Routes.ADMIN_AGENT_DRAFT, { hidden = true }) {
            call.systemAgent("Failed to discard a System agent's draft") { graphId ->
                val rev = call.request.queryParameters["rev"]?.toLongOrNull()
                call.respond(versioningService.discardDraft(call.adminCustomerId, VersionedType.AGENT, graphId, rev, admin = true))
            }
        }

        post(Routes.ADMIN_AGENT_COMMIT, { hidden = true }) {
            call.systemAgent("Failed to commit a System agent's draft") { graphId ->
                val req = call.receive<CommitRequest>()
                logger.info("Admin {} committing System agent {}", call.adminCustomerId, graphId)
                call.respond(
                    versioningService.commit(call.adminCustomerId, VersionedType.AGENT, graphId, req, call.bearerToken(), admin = true)
                )
            }
        }

        post(Routes.ADMIN_AGENT_RESTORE, { hidden = true }) {
            call.systemAgent("Failed to restore a System agent's version") { graphId ->
                val req = call.receive<RestoreRequest>()
                call.respond(versioningService.restore(call.adminCustomerId, VersionedType.AGENT, graphId, req, admin = true))
            }
        }
    }
}

/**
 * Runs [block] with the agent in the path and answers its failures with
 * codes: a draft the agent checks refuse comes back with its issues, as the
 * customer versioning routes answer it.
 */
private suspend inline fun ApplicationCall.systemAgent(failure: String, crossinline block: suspend (graphId: String) -> Unit) {
    val graphId = parameters["graphId"]?.takeIf { it.isNotBlank() }
        ?: return respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "graphId")
    respondingAdminErrors(logger, failure) {
        try {
            block(graphId)
        } catch (e: GraphValidationException) {
            respond(HttpStatusCode.BadRequest, AgentValidationErrorResponse.of(e.issues))
        } catch (e: IllegalArgumentException) {
            if (e is HasServerMessage || e is SerializationException) throw e
            logger.warn("System agent {} refused: {}", graphId, e.message)
            respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST)
        }
    }
}
