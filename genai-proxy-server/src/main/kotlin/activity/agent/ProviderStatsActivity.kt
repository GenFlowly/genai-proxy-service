package com.genflowly.activity.agent

import com.genflowly.Routes
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.refusal
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.messages.respondRefusal
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.ProviderStatsResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ProviderStatsService
import com.genflowly.utils.requireAuthenticatedCustomerId
import com.genflowly.utils.redactedForLog
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("ProviderStatsActivity")

/** How each vendor's claims held up in an agent's comparison runs. */
fun Route.registerProviderStatsRoutes(
    providerStatsService: ProviderStatsService,
    customerProfileService: CustomerProfileService,
) {
    authenticate("auth0", "apiKey") {
        get(Routes.AGENT_PROVIDER_STATS, {
            tags("Agents")
            summary = "Per-provider claim stats of an agent"
            description = "Totals per vendor + model of the caller's comparison runs of the agent: claims made, " +
                    "agreed, disputed, omitted, supported, contradicted and without evidence. Test runs aren't counted."
            request {
                pathParameter<String>("graphId") { description = "The agent (graph)" }
                queryParameter<String>("from") { description = "First UTC date, YYYY-MM-DD (inclusive)"; required = false }
                queryParameter<String>("to") { description = "Last UTC date, YYYY-MM-DD (inclusive)"; required = false }
            }
            response {
                code(HttpStatusCode.OK) { body<ProviderStatsResponse>() }
                code(HttpStatusCode.BadRequest) { body<ErrorResponse>() }
                code(HttpStatusCode.NotFound) { body<ErrorResponse>() }
            }
        }) {
            val customerId = try {
                call.requireAuthenticatedCustomerId(customerProfileService)
            } catch (e: IllegalStateException) {
                return@get
            }
            try {
                call.respond(
                    providerStatsService.totals(
                        customerId, call.parameters["graphId"]!!,
                        call.request.queryParameters["from"], call.request.queryParameters["to"],
                    )
                )
            } catch (e: IllegalArgumentException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: IllegalStateException) {
                call.respondError(HttpStatusCode.NotFound, e, AgentMessage.AGENT_GRAPH_NOT_FOUND, "graphId" to call.parameters["graphId"])
            } catch (e: Exception) {
                e.refusal()?.let { return@get call.respondRefusal(it) }
                logger.error("Provider stats failed for $customerId", e.redactedForLog())
                call.respondMessage(HttpStatusCode.InternalServerError, GeneralMessage.INTERNAL_ERROR)
            }
        }
    }
}
