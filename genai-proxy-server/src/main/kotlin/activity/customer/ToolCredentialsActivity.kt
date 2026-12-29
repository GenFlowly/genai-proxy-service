package com.genflowly.activity.customer

import com.genflowly.Routes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ErrorResponse
import com.genflowly.models.api.GetToolCredentialStatusListResponse
import com.genflowly.models.api.SealingKeyResponse
import com.genflowly.models.api.StoreToolCredentialsRequest
import com.genflowly.models.api.StoreToolCredentialsResponse
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.desktopRunnerId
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

private val logger = LoggerFactory.getLogger("ToolCredentialsRoute")

fun Route.registerToolCredentialsRoutes(
    customerCredentialsService: CustomerCredentialsService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0") {

        post(Routes.TOOL_CREDENTIALS, {
            tags("Tool Credentials")
            summary = "Store credentials for an external tool"
            description = "Takes the credential values as they are (credentials), or sealed on the device (sealed: " +
                "{v: 1, keyId, wrappedKey, iv, ciphertext}, see GET sealing-key), never both. A sealed key is stored as it " +
                "came and never decrypted here: 400 KEY_SEALED_INVALID for one of the wrong shape or size, 409 " +
                "KEY_SEALING_KEY_CHANGED for one sealed with a key that isn't the current one (read it again), 503 " +
                "KEY_SEALING_UNAVAILABLE when the current key can't be read. A connector's key comes with the addresses it may " +
                "be sent to (addresses), and goes nowhere else: 400 KEY_ADDRESS_INVALID for one that isn't a public https " +
                "address in its exact form, 400 KEY_PLAINTEXT_REFUSED for a connector's key without any, once they are required, " +
                "and before that 400 KEY_TYPE_ON_WEBSITE for one without any that the Mac app sends where the stored key has some. " +
                "knownSavedAt says which stored key a key typed earlier may replace: the savedAt this API gave for it, or \"none\". " +
                "Where another key is stored by then, nothing is written and the answer is 409 KEY_CHANGED_MEANWHILE (name: the toolType sent); the same " +
                "sealed key sent again is taken, and keeps its savedAt. Without the field a key replaces whatever is stored. The answer's savedAt " +
                "is the new key's."
            request {
                body<StoreToolCredentialsRequest> {
                    description = "Tool type, auth type and the credential values"
                    required = true
                }
            }
            response {
                code(HttpStatusCode.OK) {
                    description = "Storage status of the credentials"
                    body<StoreToolCredentialsResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val request = call.receive<StoreToolCredentialsRequest>()
            logger.info("Storing tool credentials for customerId={} toolType={}", customerId, request.toolType)
            val response = try {
                customerCredentialsService.storeToolCredentials(
                    customerId = customerId,
                    toolType = request.toolType,
                    authType = request.authType,
                    credentials = request.credentials,
                    settings = request.settings,
                    sealed = request.sealed,
                    addresses = request.addresses,
                    fromMac = desktopRunnerId(call.request.headers[HttpHeaders.UserAgent]) != null,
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
            call.respond(response)
        }

        get(Routes.TOOL_CREDENTIALS_SEALING_KEY, {
            tags("Tool Credentials")
            summary = "The public key that seals tool credentials on the device"
            description = "An app seals a key with it before it leaves the device: AES-256-GCM over the credential " +
                "map, the AES key wrapped with RSAES_OAEP_SHA_256 by this key. Only the retrieval server can open it."
            response {
                code(HttpStatusCode.OK) {
                    description = "The key id, its algorithm and the base64 SPKI DER of its public key"
                    body<SealingKeyResponse>()
                }
                code(HttpStatusCode.ServiceUnavailable) {
                    description = "KEY_SEALING_UNAVAILABLE: no sealing key is configured, or it can't be read"
                    body<ErrorResponse>()
                }
            }
        }) {
            call.requireAuthenticatedCustomerId(customerProfileService)
            val key = try {
                customerCredentialsService.sealingKey()
            } catch (e: SealingUnavailableException) {
                return@get call.respondError(HttpStatusCode.ServiceUnavailable, e, KeyMessage.KEY_SEALING_UNAVAILABLE)
            }
            call.respond(
                SealingKeyResponse(
                    keyId = key.keyId, algorithm = key.algorithm, publicKey = key.publicKey, takesAddresses = true, takesKnownSavedAt = true,
                )
            )
        }

        get(Routes.TOOL_CREDENTIALS, {
            tags("Tool Credentials")
            summary = "List tool credential statuses"
            description = "Returns which external tools have credentials configured. Credential " +
                    "values are never returned."
            response {
                code(HttpStatusCode.OK) {
                    description = "Status per tool type"
                    body<GetToolCredentialStatusListResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val response = customerCredentialsService.listToolCredentialStatuses(customerId)
            call.respond(response)
        }

        delete(Routes.TOOL_CREDENTIAL, {
            tags("Tool Credentials")
            summary = "Delete credentials for a tool"
            request {
                pathParameter<String>("toolType") {
                    description = "Tool type whose credentials are removed"
                }
                queryParameter<String>("knownSavedAt") {
                    description = "The savedAt of the key that is to go, or \"none\". Without it, whichever key is stored is removed."
                }
            }
            response {
                code(HttpStatusCode.NoContent) {
                    description = "Credentials removed"
                }
                code(HttpStatusCode.BadRequest) {
                    description = "Missing toolType"
                    body<ErrorResponse>()
                }
                code(HttpStatusCode.Conflict) {
                    description = "KEY_CHANGED_NOT_REMOVED: another key than the one knownSavedAt names is stored, and stays"
                    body<ErrorResponse>()
                }
            }
        }) {
            val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
            val toolType = call.parameters["toolType"]
                ?: return@delete call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "toolType")
            try {
                customerCredentialsService.removeToolCredentials(customerId, toolType, call.request.queryParameters["knownSavedAt"])
            } catch (e: ConflictException) {
                return@delete call.respondError(HttpStatusCode.Conflict, e, KeyMessage.KEY_CHANGED_NOT_REMOVED)
            }
            call.respond(HttpStatusCode.NoContent)
        }
    }
}
