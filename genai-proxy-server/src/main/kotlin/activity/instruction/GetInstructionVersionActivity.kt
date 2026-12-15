package com.genflowly.activity.instruction

import com.genflowly.Routes
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.InstructionResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("GetInstructionVersionRoute")

fun Route.registerGetInstructionVersionRoutes(
    instructionService: InstructionService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0", "apiKey") {
        get(Routes.GET_CUSTOMER_INSTRUCTION_VERSION, {
            tags("Instructions")
            summary = "Get a specific version of an instruction"
            request {
                queryParameter<String>("instructionId") {
                    description = "Instruction to fetch"
                    required = true
                }
                queryParameter<Int>("version") {
                    description = "Version number to fetch"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "The requested instruction version"
                    body<InstructionResponse>()
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing or invalid instructionId/version"
                    body<String>()
                }
                code(HttpStatusCode.NotFound) {
                    description = "Instruction version not found"
                    body<String>()
                }
                code(HttpStatusCode.InternalServerError) {
                    description = "Unexpected server error"
                    body<ErrorResponse>()
                }
            }
        }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)

                val instructionId = call.request.queryParameters["instructionId"]
                val versionStr = call.request.queryParameters["version"]
                val version = versionStr?.toIntOrNull()

                if (instructionId == null || version == null) {
                    call.respondMessage(HttpStatusCode.BadRequest, InstructionMessage.INSTRUCTION_ID_OR_VERSION_INVALID)
                    return@get
                }

                val response = instructionService.getInstructionVersion(customerId, instructionId, version)
                
                if (response != null) {
                    call.respond(response)
                } else {
                    call.respondMessage(HttpStatusCode.NotFound, InstructionMessage.INSTRUCTION_VERSION_NOT_FOUND)
                }
            } catch (e: Exception) {
                logger.error(
                    "Unexpected error in Get Instruction Version controller: {}",
                    e.message,
                    e
                )
                call.respondInternalError(e)
            }
        }
    }
}