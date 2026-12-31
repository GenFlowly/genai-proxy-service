package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.models.StoreCustomerVendorApiKeyResponse
import com.genflowly.models.StoreCustomerVendorApiKeyRequest
import org.slf4j.LoggerFactory
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService

private val logger = LoggerFactory.getLogger("StoreCustomerVendorApiKeyRoute")

fun Route.registerStoreApiKeyRoutes(
    customerCredentialsService: CustomerCredentialsService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0") {
        post(Routes.STORE_API_KEY, {
            tags("Customer")
            summary = "Store an AI vendor API key"
            description = "Validates the API key against the vendor (by listing models) and stores " +
                    "it encrypted if valid. Invalid keys are not stored; the response reports the " +
                    "validation status either way. Takes the key as typed (apiKey) or sealed on the " +
                    "device (sealed: {v: 1, keyId, wrappedKey, iv, ciphertext}, see GET " +
                    "tool-credentials/sealing-key; AAD gfy-vendor-key:v1\\n{customerId}\\n{aiVendor}), never both. " +
                    "knownSavedAt as in POST tool-credentials."
            request {
                body<StoreCustomerVendorApiKeyRequest> {
                    description = "AI vendor name and the API key to store"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Validation and storage status of the key"
                    body<StoreCustomerVendorApiKeyResponse>()
                }
                code(HttpStatusCode.Conflict) {
                    description = "KEY_CHANGED_MEANWHILE: another key than the one knownSavedAt names is stored; KEY_SEALING_KEY_CHANGED"
                }
            }
        }) {
            val request = call.receive<StoreCustomerVendorApiKeyRequest>()
            
            // Extract customerId from JWT token
            val customerId = call.requireAuthenticatedCustomerId(
                customerProfileService
            )
            
            // Never log the request itself — it carries the plaintext API key.
            logger.info("Received SaveApiKeyRequest from customerId {} for vendor {}", customerId, request.aiVendor)

            val aiVendor = com.genflowly.models.AIVendor.valueOf(request.aiVendor)

            // Validate against the vendor before storing; invalid keys are rejected
            val apiKeyStatus = try {
                customerCredentialsService.validateAndStoreVendorKey(
                    customerId = customerId,
                    vendor = aiVendor,
                    apiKey = request.apiKey,
                    sealed = request.sealed,
                    knownSavedAt = request.knownSavedAt,
                    setOn = customerCredentialsService.setOnFor(customerId, call.request.headers[HttpHeaders.UserAgent]),
                )
            } catch (e: IllegalArgumentException) {
                return@post call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: ConflictException) {
                return@post call.respondError(HttpStatusCode.Conflict, e, KeyMessage.KEY_SEALING_KEY_CHANGED)
            } catch (e: SealingUnavailableException) {
                return@post call.respondError(HttpStatusCode.ServiceUnavailable, e, KeyMessage.KEY_SEALING_UNAVAILABLE)
            }

            call.respond(StoreCustomerVendorApiKeyResponse(apiKeyStatus = apiKeyStatus))
        }

        post(Routes.STORE_VENDOR_CONFIG, {
            tags("Customer")
            summary = "Store model + failover priority for an AI vendor"
            description = "Stores which model internal generations (conversation titles, " +
                    "instruction personas, memory extraction) should use for this vendor, and its " +
                    "failover priority (1 = primary). Requires a stored API key for the vendor."
            request {
                body<com.genflowly.models.StoreCustomerVendorConfigRequest> {
                    description = "AI vendor name, model id and priority (1 = primary)"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) { description = "Config stored" }
                code(HttpStatusCode.Conflict) { description = "No API key stored for the vendor" }
            }
        }) {
            val request = call.receive<com.genflowly.models.StoreCustomerVendorConfigRequest>()
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)

            val aiVendor = try {
                com.genflowly.models.AIVendor.valueOf(request.aiVendor)
            } catch (e: IllegalArgumentException) {
                return@post call.respondMessage(
                    HttpStatusCode.BadRequest,
                    KeyMessage.KEY_VENDOR_UNKNOWN,
                    "vendor" to request.aiVendor
                )
            }
            if (request.model.isBlank()) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, KeyMessage.KEY_MODEL_BLANK)
            }
            if (request.priority < 1) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, KeyMessage.KEY_PRIORITY_INVALID)
            }
            val thinkingLevel = request.thinkingLevel?.takeIf { it.isNotBlank() }
            if (thinkingLevel != null && thinkingLevel !in setOf("none", "low", "medium", "high")) {
                return@post call.respondMessage(HttpStatusCode.BadRequest, KeyMessage.KEY_THINKING_LEVEL_INVALID)
            }

            logger.info(
                "Customer {} setting vendor config for {}: model={} priority={}",
                customerId, aiVendor, request.model, request.priority
            )
            try {
                customerCredentialsService.updateVendorConfig(customerId, aiVendor, request.model, request.priority, thinkingLevel)
            } catch (e: software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException) {
                return@post call.respondMessage(
                    HttpStatusCode.Conflict,
                    KeyMessage.KEY_VENDOR_KEY_MISSING,
                    "vendor" to aiVendor.name
                )
            }
            call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
        }
    }
}
