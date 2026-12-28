package com.genflowly.activity.coding

import com.genflowly.Routes
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.refusal
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.messages.respondRefusal
import com.genflowly.models.api.CodingPreference
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetCodingPreferencesResponse
import com.genflowly.models.api.SaveCodingPreferenceRequest
import com.genflowly.service.CodingPreferenceService
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.redactedForLog
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.auth.authenticate
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("CodingPreferenceActivity")

/**
 * Coding preferences, saved per chat, project or agent: what a coding agent may do there. The
 * Mac app reads them, saves the answer when it had to ask, and lists them in its Preferences
 * window. Another account's chat, project or agent is not found.
 */
fun Route.registerCodingPreferenceRoutes(
    codingPreferences: CodingPreferenceService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0") {
        get(Routes.CODING_PREFERENCES, {
            tags("Coding")
            summary = "List the account's coding preferences"
            response { code(HttpStatusCode.OK) { body<GetCodingPreferencesResponse>() } }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(GetCodingPreferencesResponse(codingPreferences.list(customerId)))
            }
        }

        get(Routes.CODING_PREFERENCE, {
            tags("Coding")
            summary = "Read the coding preference of a chat, project or agent"
            response {
                code(HttpStatusCode.OK) { body<CodingPreference>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(codingPreferences.get(customerId, call.parameters["scope"]!!, call.parameters["id"]!!))
            }
        }

        put(Routes.CODING_PREFERENCE, {
            tags("Coding")
            summary = "Save the coding preference of a chat, project or agent"
            description = "level is read, edit or edit_and_run. The chat, project or agent must be the account's. " +
                "mcpServers lists the connectors and local MCP servers a coding agent may use there " +
                "([{kind: connector | local, id}]); left out, the ones already allowed stay."
            request { body<SaveCodingPreferenceRequest>() }
            response {
                code(HttpStatusCode.OK) { body<CodingPreference>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val request = call.receive<SaveCodingPreferenceRequest>()
                call.respond(
                    codingPreferences.save(customerId, call.parameters["scope"]!!, call.parameters["id"]!!, request.level, request.mcpServers)
                )
            }
        }

        delete(Routes.CODING_PREFERENCE, {
            tags("Coding")
            summary = "Clear the coding preference of a chat, project or agent"
            response {
                code(HttpStatusCode.NoContent) { description = "Cleared" }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                codingPreferences.clear(customerId, call.parameters["scope"]!!, call.parameters["id"]!!)
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}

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
    } catch (e: BadRequestException) {
        call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
    } catch (e: IllegalArgumentException) {
        call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
    } catch (e: IllegalStateException) {
        call.respondError(HttpStatusCode.NotFound, e, CodingMessage.CODING_PREFERENCE_NOT_FOUND, "scope" to call.parameters["scope"])
    } catch (e: Exception) {
        e.refusal()?.let { return call.respondRefusal(it) }
        logger.error("Coding preference request failed for $customerId", e.redactedForLog())
        call.respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
    }
}
