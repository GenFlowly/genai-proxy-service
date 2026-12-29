package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.GetCustomerEmbeddingKeysResponse
import com.genflowly.models.GetEmbeddingModelsResponse
import com.genflowly.models.StoreCustomerEmbeddingKeyRequest
import com.genflowly.models.StoreCustomerEmbeddingKeyResponse
import com.genflowly.models.api.ErrorResponse
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("CustomerEmbeddingKeysActivity")

fun Route.registerEmbeddingKeyRoutes(
    customerCredentialsService: CustomerCredentialsService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0") {
        get(Routes.EMBEDDING_KEYS, {
            tags("Customer")
            summary = "Embedding API key status per provider"
            description = "Key status for every embedding-page credential (OpenAI, Voyage, and " +
                    "the optional Hugging Face Hub token). The OpenAI key is shared with the " +
                    "text-generation vendor of the same name, so a key stored on either page " +
                    "reads as set on both."
            response {
                code(HttpStatusCode.OK) {
                    description = "Status per embedding provider"
                    body<GetCustomerEmbeddingKeysResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val statuses = customerCredentialsService.getEmbeddingKeyStatuses(customerId)
            call.respond(GetCustomerEmbeddingKeysResponse(statuses = statuses))
        }

        get(Routes.EMBEDDING_MODELS, {
            tags("Customer")
            summary = "Available embedding models per provider"
            description = "Embedding models the customer can set as their default, grouped by " +
                    "provider. Only providers whose API key is stored are listed."
            response {
                code(HttpStatusCode.OK) {
                    description = "Embedding models per provider with a stored key"
                    body<GetEmbeddingModelsResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val vendorModels = customerCredentialsService.getEmbeddingModels(customerId)
            call.respond(GetEmbeddingModelsResponse(vendorModels = vendorModels))
        }

        post(Routes.STORE_EMBEDDING_KEY, {
            tags("Customer")
            summary = "Store an embedding provider API key"
            description = "Validates the key against the provider and stores it encrypted if " +
                    "valid. Invalid keys are not stored; the response reports the validation " +
                    "status either way. Takes the key as typed (apiKey) or sealed on the device " +
                    "(sealed, see GET tool-credentials/sealing-key; AAD gfy-vendor-key:v1\\n{customerId}\\n{vendor}), never both. " +
                    "knownSavedAt as in POST tool-credentials."
            request {
                body<StoreCustomerEmbeddingKeyRequest> {
                    description = "Embedding provider and the API key to store"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Validation and storage status of the key"
                    body<StoreCustomerEmbeddingKeyResponse>()
                }
                code(HttpStatusCode.Conflict) {
                    description = "KEY_CHANGED_MEANWHILE: another key than the one knownSavedAt names is stored; KEY_SEALING_KEY_CHANGED"
                }
            }
        }) {
            val request = call.receive<StoreCustomerEmbeddingKeyRequest>()
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)

            logger.info("Received StoreCustomerEmbeddingKeyRequest from customerId {} for vendor {}", customerId, request.vendor)

            val keyStatus = try {
                customerCredentialsService.validateAndStoreEmbeddingKey(
                    customerId = customerId,
                    vendor = request.vendor,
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
            call.respond(StoreCustomerEmbeddingKeyResponse(keyStatus = keyStatus))
        }

        delete(Routes.EMBEDDING_KEY, {
            tags("Customer")
            summary = "Delete a stored embedding-page credential"
            description = "Removes the stored credential for the given vendor. Only HUGGINGFACE " +
                    "(the optional Hugging Face Hub token) is deletable: the OpenAI row doubles " +
                    "as the LLM key and the Voyage key backs stored embedding preferences."
            request {
                pathParameter<String>("vendor") {
                    description = "Credential vendor to delete (HUGGINGFACE)"
                }
                queryParameter<String>("knownSavedAt") {
                    description = "As in DELETE tool-credentials/{toolType}"
                }
            }
            response {
                code(HttpStatusCode.NoContent) {
                    description = "Credential removed"
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Unknown or non-deletable vendor"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Conflict) {
                    description = "KEY_CHANGED_NOT_REMOVED: another key than the one knownSavedAt names is stored, and stays"
                    body<ErrorResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val vendor = call.parameters["vendor"]
                ?.let { name -> EmbeddingVendor.entries.firstOrNull { it.name == name } }
                ?: return@delete call.respondMessage(HttpStatusCode.BadRequest, KeyMessage.KEY_EMBEDDING_VENDOR_UNKNOWN)
            if (vendor.embeds) {
                return@delete call.respondMessage(
                    HttpStatusCode.BadRequest,
                    KeyMessage.KEY_EMBEDDING_KEY_NOT_DELETABLE,
                    "vendor" to EmbeddingVendor.HUGGINGFACE.name
                )
            }
            logger.info("Deleting {} credential for customerId {}", vendor, customerId)
            try {
                customerCredentialsService.deleteEmbeddingKey(customerId, vendor, call.request.queryParameters["knownSavedAt"])
            } catch (e: ConflictException) {
                return@delete call.respondError(HttpStatusCode.Conflict, e, KeyMessage.KEY_CHANGED_NOT_REMOVED)
            }
            call.respond(HttpStatusCode.NoContent)
        }
    }
}
