package com.genflowly.activity.helper

import com.genflowly.Routes
import com.genflowly.config.AppConfig
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.HelperMessage
import com.genflowly.messages.errorResponse
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetHelpersResponse
import com.genflowly.models.api.Helper
import com.genflowly.models.api.HelperInUseResponse
import com.genflowly.models.api.UpsertHelperRequest
import com.genflowly.service.BuiltInHelperException
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.HelperInUseException
import com.genflowly.service.HelperMigrationService
import com.genflowly.service.HelperService
import com.genflowly.utils.requireAdminCustomerId
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("HelperActivity")

/**
 * The account's helper library: subagent profiles any of the account's agents
 * may call (an LLM step lists the helperIds). Built-ins are read-only (403);
 * a helper an agent still lists can't be deleted (409).
 */
fun Route.registerHelperRoutes(
    helperService: HelperService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.HELPERS, {
            tags("Agents")
            summary = "List the account's helpers (built-ins first)"
            response {
                code(HttpStatusCode.OK) { body<GetHelpersResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId -> call.respond(GetHelpersResponse(helperService.listHelpers(customerId))) }
        }

        get(Routes.HELPER, {
            tags("Agents")
            summary = "Get one helper with the agents that use it"
            response {
                code(HttpStatusCode.OK) { body<Helper>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId -> call.respond(helperService.getHelper(customerId, call.parameters["helperId"]!!)) }
        }

        post(Routes.HELPERS, {
            tags("Agents")
            summary = "Create a helper"
            request { body<UpsertHelperRequest>() }
            response {
                code(HttpStatusCode.OK) { body<Helper>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(helperService.createHelper(customerId, call.receive<UpsertHelperRequest>()))
            }
        }

        put(Routes.HELPER, {
            tags("Agents")
            summary = "Update a helper (every agent that uses it gets the change)"
            request { body<UpsertHelperRequest>() }
            response {
                code(HttpStatusCode.OK) { body<Helper>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.Forbidden) { body<ErrorResponse>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(
                    helperService.updateHelper(customerId, call.parameters["helperId"]!!, call.receive<UpsertHelperRequest>())
                )
            }
        }

        delete(Routes.HELPER, {
            tags("Agents")
            summary = "Delete a helper no agent uses"
            response {
                code(HttpStatusCode.NoContent) { description = "Deleted" }
                code(HttpStatusCode.Forbidden) { body<ErrorResponse>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
                code(HttpStatusCode.Conflict) { body<HelperInUseResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                helperService.deleteHelper(customerId, call.parameters["helperId"]!!)
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}

/**
 * Admin: move helper profiles stored inline in Tools steps into each account's
 * helper library. Dry run (a report, nothing written) unless `apply=true`.
 */
fun Route.registerHelperAdminRoutes(
    helperMigrationService: HelperMigrationService,
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig,
) {
    authenticate("auth0") {
        post(Routes.ADMIN_HELPERS_MIGRATE, { hidden = true }) {
            val adminId = try {
                call.requireAdminCustomerId(customerProfileService, appConfig)
            } catch (e: IllegalStateException) {
                return@post // already answered 403
            }
            val apply = call.request.queryParameters["apply"] == "true"
            logger.info("Admin {} running the helper migration (apply={})", adminId, apply)
            try {
                call.respond(helperMigrationService.migrate(apply))
            } catch (e: Exception) {
                logger.error("Helper migration failed", e)
                call.respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
            }
        }
    }
}

/**
 * Resolves the caller's account and maps service refusals: invalid input 400,
 * a built-in 403, unknown or another account's helper 404, a helper in use
 * 409 with the agents that use it.
 */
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
    } catch (e: IllegalArgumentException) {
        call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: BuiltInHelperException) {
        call.respondError(HttpStatusCode.Forbidden, e, GeneralMessage.FORBIDDEN)
    } catch (e: HelperInUseException) {
        val body = errorResponse(e.serverMessage, e.params)
        call.respond(HttpStatusCode.Conflict, HelperInUseResponse(body.error, e.usedBy, body.code, body.params))
    } catch (e: IllegalStateException) {
        call.respondError(HttpStatusCode.NotFound, e, HelperMessage.HELPER_NOT_FOUND, "helperId" to call.parameters["helperId"])
    } catch (e: Exception) {
        logger.error("Helper request failed for $customerId", e)
        call.respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
    }
}
