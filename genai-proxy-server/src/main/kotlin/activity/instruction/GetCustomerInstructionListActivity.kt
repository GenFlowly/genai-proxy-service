package com.genflowly.activity.instruction

import com.genflowly.config.ConversationReads
import com.genflowly.config.respondLeased
import com.genflowly.messages.refusal
import com.genflowly.messages.respondRefusal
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
    customerProfileService: CustomerProfileService,
    reads: ConversationReads = ConversationReads(),
) {
    authenticate("auth0", "apiKey", optional = true) {
        get(Routes.GET_CUSTOMER_INSTRUCTIONS, {
            tags("Instructions")
            summary = "List instructions"
            description = "Returns the latest version of each of the customer's instructions (own and shared), " +
                    "newest first, with their usageCount, lastUsedAt and draft, and their new ones that are only a " +
                    "draft as version 0. `all=true` answers every version instead, as before. Publicly shared " +
                    "instructions are listed up to a limit, System's first and then those public the longest. " +
                    "Authentication is optional: unauthenticated callers receive the public instruction set."
            request { queryParameter<Boolean>("all") { required = false } }
            response {
                code(HttpStatusCode.OK) {
                    description = "Instructions available to the caller"
                    body<GetCustomerInstructionListResponse>()
                }
                code(HttpStatusCode.PayloadTooLarge) {
                    description = "INSTRUCTIONS_TOO_LARGE: the caller's own instructions and the ones shared with them by name are too large to answer at once"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.ServiceUnavailable) {
                    description = "SERVER_BUSY: too much is being read; try again after Retry-After seconds"
                    body<ErrorResponse>()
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
                call.respondLeased(reads, customerId, GetCustomerInstructionListResponse.serializer()) {
                    if (everyVersion) instructionService.getCustomerInstructions(customerId) else instructionService.listInstructions(customerId)
                }
            } catch (e: Exception) {
                e.refusal()?.let { return@get call.respondRefusal(it) }
                logger.error("Error fetching customer instructions", e.redactedForLog())
                call.respondMessage(HttpStatusCode.InternalServerError, InstructionMessage.INSTRUCTION_LIST_FETCH_FAILED)
            }
        }
    }

    authenticate("auth0", "apiKey") {
        get(Routes.INSTRUCTION_TEMPLATES, {
            tags("Instructions")
            summary = "List instruction templates"
            description = "The latest version of every System instruction and the public ones the caller can " +
                    "see, up to a limit (those public the longest), newest first, with blocks and part boxes: " +
                    "the starting points of a new instruction."
            response {
                code(HttpStatusCode.OK) { body<GetCustomerInstructionListResponse>() }
                code(HttpStatusCode.InternalServerError) { body<ErrorResponse>() }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                call.respondLeased(reads, customerId, GetCustomerInstructionListResponse.serializer()) { instructionService.templates(customerId) }
            } catch (e: Exception) {
                call.respondInternalError(e)
            }
        }
    }
}