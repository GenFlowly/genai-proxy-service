package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.respondError
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.models.StoreCustomerVectorDBConfigRequest
import com.genflowly.models.StoreCustomerVectorDBConfigResponse
import com.genflowly.models.VectorDBConfigStatus
import com.genflowly.models.VectorDBConfigStatusValue
import org.slf4j.LoggerFactory
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService

private val logger = LoggerFactory.getLogger("StoreCustomerVectorDBConfigActivity")

fun Route.registerStoreVectorDBConfigRoutes(
    customerCredentialsService: CustomerCredentialsService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0", "apiKey") {
        post(Routes.STORE_VECTOR_DB_CONFIG, {
            tags("Customer")
            summary = "Store a vector DB configuration"
            description = "Stores the customer's vector database endpoint and token for the given vendor: as typed " +
                    "(endpoint, token) or sealed on the device as one {\"endpoint\",\"token\"} document (sealed, see GET " +
                    "tool-credentials/sealing-key; AAD gfy-vectordb:v1\\n{customerId}\\n{vendor}), never both."
            request {
                body<StoreCustomerVectorDBConfigRequest> {
                    description = "Vector DB vendor, endpoint and token"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Storage status of the configuration"
                    body<StoreCustomerVectorDBConfigResponse>()
                }
            }
        }) {
            val request = call.receive<StoreCustomerVectorDBConfigRequest>()
            
            // Extract customerId from JWT token
            val customerId = call.requireAuthenticatedCustomerId(
                customerProfileService
            )
            
            logger.info("Received StoreCustomerVectorDBConfigRequest from customerId {}: vendor={}", customerId, request.vendor)

            val vendor = request.vendor

            val stored = try {
                customerCredentialsService.storeCustomerVectorDBConfig(
                    customerId = customerId,
                    vendor = vendor,
                    endpoint = request.endpoint,
                    token = request.token,
                    sealed = request.sealed,
                    setOn = customerCredentialsService.setOnFor(customerId, call.request.headers[HttpHeaders.UserAgent]),
                )
            } catch (e: IllegalArgumentException) {
                return@post call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: ConflictException) {
                return@post call.respondError(HttpStatusCode.Conflict, e, KeyMessage.KEY_SEALING_KEY_CHANGED)
            } catch (e: SealingUnavailableException) {
                return@post call.respondError(HttpStatusCode.ServiceUnavailable, e, KeyMessage.KEY_SEALING_UNAVAILABLE)
            }
            
            logger.info("Vector DB Config stored for vendor {}: {}", vendor, stored)

            val response = StoreCustomerVectorDBConfigResponse(
                configStatus = VectorDBConfigStatus(
                    vendor = vendor,
                    isConfigValid = true,
                    status = VectorDBConfigStatusValue.PRESENT,
                    updateSuccessful = true
                )
            )
            call.respond(response)
        }
    }
}
