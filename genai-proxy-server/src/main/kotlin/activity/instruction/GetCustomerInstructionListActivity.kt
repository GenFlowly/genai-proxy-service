package com.genflowly.activity.instruction

import com.genflowly.Routes
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.GetCustomerInstructionListResponse
import com.genflowly.utils.getAuthenticatedCustomerId
import com.genflowly.utils.redactedForLog
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import io.github.smiley4.ktoropenapi.get
import io.ktor.server.application.*
import io.ktor.server.auth.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import io.ktor.http.HttpStatusCode
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("GetCustomerInstructionListRoute")

fun Route.registerGetCustomerInstructionListRoutes(
    instructionService: InstructionService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0", "apiKey", optional = true) {
        get(Routes.GET_CUSTOMER_INSTRUCTIONS, {
            tags("Instructions")
            summary = "List instructions"
            description = "Returns the customer's instructions (own and shared), and their new ones that are " +
                    "only a draft as version 0 with `draft` set. Authentication is " +
                    "optional: unauthenticated callers receive the public instruction set."
            response {
                code(HttpStatusCode.OK) {
                    description = "Instructions available to the caller"
                    body<GetCustomerInstructionListResponse>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<String>()
                }
            }
        }) {
            try {
                val customerId = call.getAuthenticatedCustomerId(customerProfileService) ?: "PUBLIC"

                val response = instructionService.getCustomerInstructions(customerId, withDrafts = true)
                call.respond(response)

            } catch (e: Exception) {
                logger.error("Error fetching customer instructions", e.redactedForLog())
                call.respondMessage(HttpStatusCode.InternalServerError, InstructionMessage.INSTRUCTION_LIST_FETCH_FAILED)
            }
        }
    }
}