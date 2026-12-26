package com.genflowly.activity.instruction

import com.genflowly.Routes
import com.genflowly.config.PublicRoute
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.utils.requireAuthenticatedCustomerId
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

@PublicRoute("Signed out, the instruction list and templates are the public (PUBLIC-shared) and System instructions only.")
fun Route.registerGetCustomerInstructionListRoutes(
    instructionService: InstructionService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0", "apiKey", optional = true) {
        get(Routes.GET_CUSTOMER_INSTRUCTIONS, {
            tags("Instructions")
            summary = "List instructions"
            description = "Returns the latest version of each of the customer's instructions (own and shared), " +
                    "newest first, with their usageCount, lastUsedAt and draft, and their new ones that are only a " +
                    "draft as version 0. `all=true` answers every version instead, as before. Authentication is " +
                    "optional: unauthenticated callers receive the public instruction set."
            request { queryParameter<Boolean>("all") { required = false } }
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

                val everyVersion = call.request.queryParameters["all"]?.toBooleanStrictOrNull() == true
                val response = if (everyVersion) instructionService.getCustomerInstructions(customerId)
                    else instructionService.listInstructions(customerId)
                call.respond(response)

            } catch (e: Exception) {
                logger.error("Error fetching customer instructions", e.redactedForLog())
                call.respondMessage(HttpStatusCode.InternalServerError, InstructionMessage.INSTRUCTION_LIST_FETCH_FAILED)
            }
        }
    }

    authenticate("auth0", "apiKey") {
        get(Routes.INSTRUCTION_TEMPLATES, {
            tags("Instructions")
            summary = "List instruction templates"
            description = "The latest version of every System instruction and every public one the caller can " +
                    "see, newest first, with blocks and part boxes: the starting points of a new instruction."
            response {
                code(HttpStatusCode.OK) { body<GetCustomerInstructionListResponse>() }
                code(HttpStatusCode.InternalServerError) { body<ErrorResponse>() }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                call.respond(instructionService.templates(customerId))
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}