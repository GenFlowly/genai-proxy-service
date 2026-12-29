package com.genflowly.activity.coding

import com.genflowly.Routes
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.refusal
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.messages.respondRefusal
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetLocalMcpServersResponse
import com.genflowly.models.api.LocalMcpServer
import com.genflowly.models.api.ReportLocalMcpToolsRequest
import com.genflowly.models.api.SaveLocalMcpServerRequest
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.LocalMcpServerService
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.redactedForLog
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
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

private val logger = LoggerFactory.getLogger("LocalMcpServerActivity")

/**
 * Local MCP servers: programs on the person's Mac that a coding agent may be allowed to use. We
 * keep the command, its arguments and the names of the secrets it needs, never a secret's value.
 * Settings → Connectors lists them too, as kind "local". Another account's server is not found.
 */
fun Route.registerLocalMcpServerRoutes(
    localServers: LocalMcpServerService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0") {
        get(Routes.LOCAL_MCP_SERVERS, {
            tags("Coding")
            summary = "List the account's local MCP servers"
            response { code(HttpStatusCode.OK) { body<GetLocalMcpServersResponse>() } }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(GetLocalMcpServersResponse(localServers.list(customerId)))
            }
        }

        post(Routes.LOCAL_MCP_SERVERS, {
            tags("Coding")
            summary = "Add a local MCP server"
            description = "secretNames are environment variable names, like GITHUB_TOKEN. Their values stay in the Mac's Keychain."
            request { body<SaveLocalMcpServerRequest>() }
            response {
                code(HttpStatusCode.Created) { body<LocalMcpServer>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.Conflict) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(HttpStatusCode.Created, localServers.add(customerId, call.receive<SaveLocalMcpServerRequest>()))
            }
        }

        get(Routes.LOCAL_MCP_SERVER, {
            tags("Coding")
            summary = "Read a local MCP server"
            response {
                code(HttpStatusCode.OK) { body<LocalMcpServer>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(localServers.get(customerId, call.parameters["serverId"]!!))
            }
        }

        put(Routes.LOCAL_MCP_SERVER, {
            tags("Coding")
            summary = "Change a local MCP server"
            description = "A changed command or arguments clears the tools found, until the Mac app reports them again."
            request { body<SaveLocalMcpServerRequest>() }
            response {
                code(HttpStatusCode.OK) { body<LocalMcpServer>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
                code(HttpStatusCode.Conflict) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                call.respond(localServers.change(customerId, call.parameters["serverId"]!!, call.receive<SaveLocalMcpServerRequest>()))
            }
        }

        delete(Routes.LOCAL_MCP_SERVER, {
            tags("Coding")
            summary = "Remove a local MCP server"
            description = "Also takes it out of every coding preference that allows it."
            response {
                code(HttpStatusCode.NoContent) { description = "Removed" }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                localServers.remove(customerId, call.parameters["serverId"]!!)
                call.respond(HttpStatusCode.NoContent)
            }
        }

        put(Routes.LOCAL_MCP_SERVER_TOOLS, {
            tags("Coding")
            summary = "Report the tools a local MCP server offers"
            description = "The Mac app reports them when it first starts the server, for Settings → Connectors to show."
            request { body<ReportLocalMcpToolsRequest>() }
            response {
                code(HttpStatusCode.OK) { body<LocalMcpServer>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            handle(call, customerProfileService) { customerId ->
                val request = call.receive<ReportLocalMcpToolsRequest>()
                call.respond(localServers.reportTools(customerId, call.parameters["serverId"]!!, request.tools))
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
    } catch (e: ConflictException) {
        call.respondError(HttpStatusCode.Conflict, e, CodingMessage.LOCAL_MCP_SERVER_NAME_TAKEN)
    } catch (e: IllegalStateException) {
        call.respondError(HttpStatusCode.NotFound, e, CodingMessage.LOCAL_MCP_SERVER_NOT_FOUND, "id" to call.parameters["serverId"])
    } catch (e: Exception) {
        e.refusal()?.let { return call.respondRefusal(it) }
        logger.error("Local MCP server request failed for $customerId", e.redactedForLog())
        call.respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
    }
}
