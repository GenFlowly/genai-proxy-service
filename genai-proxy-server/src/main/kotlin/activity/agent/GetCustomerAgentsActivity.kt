package com.genflowly.activity.agent

import com.genflowly.Routes
import com.genflowly.config.ConversationReads
import com.genflowly.config.respondLeased
import com.genflowly.messages.respondInternalError
import com.genflowly.models.api.ErrorResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.GraphService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.routing.Route
import com.genflowly.models.api.GetCustomerAgentsResponse

fun Route.registerGetCustomerAgentsRoutes(
    graphService: GraphService,
    customerProfileService: CustomerProfileService,
    reads: ConversationReads = ConversationReads(),
) {
    authenticate("auth0", "apiKey") {
        get(Routes.GET_CUSTOMER_AGENTS, {
            tags("Agents")
            summary = "List the customer's agents"
            description = "Returns all agent graphs (with their nodes) owned by the customer."
            response {
                code(HttpStatusCode.OK) {
                    description = "The customer's agents"
                    body<GetCustomerAgentsResponse>()
                }
                code(HttpStatusCode.PayloadTooLarge) {
                    description = "AGENTS_TOO_LARGE: the caller's agents are too many to answer at once"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.ServiceUnavailable) {
                    description = "SERVER_BUSY: too much is being read; try again after Retry-After seconds"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                call.respondLeased(reads, customerId, GetCustomerAgentsResponse.serializer()) { graphService.getCustomerAgents(customerId) }
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}
