package com.genflowly.activity.developer

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.CreateDeveloperApiKeyRequest
import com.genflowly.models.api.DeveloperApiKeyUsageTotals
import com.genflowly.models.api.ListDeveloperApiKeysResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DeveloperApiKeyService
import com.genflowly.utils.requireAuthenticatedCustomerId
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("DeveloperApiKeysActivity")

/**
 * Management endpoints for developer API keys.
 *
 * Deliberately JWT-only (an API key must never be able to mint or revoke keys)
 * and hidden from the OpenAPI spec — key management happens in the web app's
 * Settings → Developer page, not through the public API surface.
 */
fun Route.registerDeveloperApiKeysRoutes(
    developerApiKeyService: DeveloperApiKeyService,
    customerProfileService: CustomerProfileService
) {
    authenticate("auth0") {
        post(Routes.DEVELOPER_API_KEYS, { hidden = true }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val request = call.receive<CreateDeveloperApiKeyRequest>()

                val name = request.name.trim()
                if (name.isEmpty() || name.length > 100) {
                    call.respondMessage(HttpStatusCode.BadRequest, KeyMessage.KEY_DEVELOPER_NAME_LENGTH_INVALID)
                    return@post
                }

                val response = developerApiKeyService.createKey(customerId, name)
                call.respond(response)
            } catch (e: SerializationException) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            } catch (e: Exception) {
                logger.error("Failed to create developer API key", e)
                call.respondInternalError(e)
            }
        }

        get(Routes.DEVELOPER_API_KEYS, { hidden = true }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val keys = developerApiKeyService.listKeys(customerId)
                call.respond(ListDeveloperApiKeysResponse(keys = keys, totals = DeveloperApiKeyUsageTotals.of(keys)))
            } catch (e: Exception) {
                logger.error("Failed to list developer API keys", e)
                call.respondInternalError(e)
            }
        }

        delete(Routes.DEVELOPER_API_KEY, { hidden = true }) {
            try {
                val customerId = call.requireAuthenticatedCustomerId(customerProfileService)
                val keyId = call.parameters["keyId"]
                    ?: return@delete call.respondMessage(
                        HttpStatusCode.BadRequest,
                        GeneralMessage.MISSING_PARAMETER,
                        "name" to "keyId"
                    )

                val deleted = developerApiKeyService.revokeKey(customerId, keyId)
                if (deleted) {
                    call.respond(HttpStatusCode.NoContent)
                } else {
                    call.respondMessage(HttpStatusCode.NotFound, KeyMessage.KEY_DEVELOPER_NOT_FOUND)
                }
            } catch (e: Exception) {
                logger.error("Failed to revoke developer API key", e)
                call.respondInternalError(e)
            }
        }
    }
}
