package com.genflowly.activity.admin

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.Routes
import com.genflowly.messages.errorResponse
import com.genflowly.models.api.GetHelpersResponse
import com.genflowly.models.api.HelperInUseResponse
import com.genflowly.models.api.UpsertHelperRequest
import com.genflowly.service.BuiltInHelperException
import com.genflowly.service.HelperInUseException
import com.genflowly.service.HelperService
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("SystemHelpersActivity")

/**
 * The helper library System agents call: the built-ins, then System's own
 * helpers, each with the System agents that use it. Admins create, change
 * and delete System's own; built-ins are read-only (403) and a helper a
 * System agent still lists can't be deleted (409). Behind [adminRoutes].
 */
fun Route.registerSystemHelperRoutes(
    helperService: HelperService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_HELPERS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list System helpers") {
                call.respond(GetHelpersResponse(helperService.listHelpers(SYSTEM_GRAPH_OWNER)))
            }
        }

        post(Routes.ADMIN_HELPERS, { hidden = true }) {
            call.systemHelper("Failed to create a System helper") {
                val created = helperService.createHelper(SYSTEM_GRAPH_OWNER, call.receive<UpsertHelperRequest>())
                call.auditTarget(created.id)
                logger.info("Admin {} created System helper {}", call.adminCustomerId, created.id)
                call.respond(created)
            }
        }

        put(Routes.ADMIN_HELPER, { hidden = true }) {
            call.systemHelper("Failed to update a System helper") {
                val helperId = call.parameters["helperId"]!!
                val updated = helperService.updateHelper(SYSTEM_GRAPH_OWNER, helperId, call.receive<UpsertHelperRequest>())
                logger.info("Admin {} updated System helper {}", call.adminCustomerId, helperId)
                call.respond(updated)
            }
        }

        delete(Routes.ADMIN_HELPER, { hidden = true }) {
            call.systemHelper("Failed to delete a System helper") {
                val helperId = call.parameters["helperId"]!!
                helperService.deleteHelper(SYSTEM_GRAPH_OWNER, helperId)
                logger.info("Admin {} deleted System helper {}", call.adminCustomerId, helperId)
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}

/** Runs [block], answering a built-in (403) and a helper in use (409, with the agents that use it) with their codes. */
private suspend inline fun ApplicationCall.systemHelper(failure: String, crossinline block: suspend () -> Unit) {
    respondingAdminErrors(logger, failure) {
        try {
            block()
        } catch (e: BuiltInHelperException) {
            respond(HttpStatusCode.Forbidden, errorResponse(e.serverMessage, e.params))
        } catch (e: HelperInUseException) {
            val body = errorResponse(e.serverMessage, e.params)
            respond(HttpStatusCode.Conflict, HelperInUseResponse(body.error, e.usedBy, body.code, body.params))
        }
    }
}
