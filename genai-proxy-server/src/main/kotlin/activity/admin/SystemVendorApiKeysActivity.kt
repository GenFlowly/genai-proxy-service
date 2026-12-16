package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondMessage
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.SystemApiKeyService
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import com.genflowly.models.GetSystemVendorApiKeyStatusListResponse
import com.genflowly.models.StoreSystemVendorApiKeyRequest
import com.genflowly.models.StoreSystemVendorApiKeyResponse
import com.genflowly.models.StoreSystemVendorConfigRequest
import com.genflowly.models.SystemVendorModelsResponse
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("SystemVendorApiKeysActivity")

/**
 * Admin-panel endpoints for the system-wide AI vendor API keys. Behind
 * [adminRoutes] (JWT only: a developer API key must never manage system
 * keys) and hidden from the public OpenAPI spec.
 */
fun Route.registerSystemVendorApiKeysRoutes(
    systemApiKeyService: SystemApiKeyService,
    aiModelsService: AIModelsService,
    modelCatalogService: com.genflowly.service.ModelCatalogService,
    adminGuard: AdminGuard,
    cacheVersionService: CacheVersionService,
) {
    adminRoutes(adminGuard) {
        // Rebuild the AIModelCatalog table on demand (it also refreshes daily),
        // e.g. right after a new system key is stored or a vendor ships a model.
        post(Routes.ADMIN_MODEL_CATALOG_REFRESH, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to refresh model catalog") {
                logger.info("Admin {} triggering model catalog refresh", call.adminCustomerId)
                val counts = modelCatalogService.refreshCatalog()
                call.respond(mapOf("modelsStored" to counts.mapValues { it.value.toString() }))
            }
        }

        post(Routes.ADMIN_SYSTEM_API_KEYS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to store system API key") {
                val customerId = call.adminCustomerId
                val request = call.receive<StoreSystemVendorApiKeyRequest>()

                val aiVendor = try {
                    com.genflowly.models.AIVendor.valueOf(request.aiVendor)
                } catch (e: IllegalArgumentException) {
                    return@post call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_AI_VENDOR_UNKNOWN, "vendor" to request.aiVendor
                    )
                }

                call.auditTarget(aiVendor.name)
                logger.info("Admin {} storing system API key for vendor {}", customerId, aiVendor)

                // Validate against the vendor before storing; invalid keys are rejected
                val apiKeyStatus = try {
                    systemApiKeyService.validateAndStoreSystemKey(
                        vendor = aiVendor,
                        apiKey = request.apiKey,
                        updatedBy = customerId
                    )
                } catch (e: Exception) {
                    throw e.redacting(request.apiKey)
                }
                call.respond(StoreSystemVendorApiKeyResponse(apiKeyStatus = apiKeyStatus))
            }
        }

        get(Routes.ADMIN_SYSTEM_API_KEYS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list system API key statuses") {
                call.respondVersioned(cacheVersionService, CacheVersionRepository.Resource.SYSTEM_KEYS) {
                    GetSystemVendorApiKeyStatusListResponse(apiKeyStatuses = systemApiKeyService.getSystemApiKeyStatusList())
                }
            }
        }

        get(Routes.ADMIN_SYSTEM_API_KEY_MODELS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list models for system API key") {
                val vendorParam = call.request.queryParameters["aiVendor"]
                    ?: return@get call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "aiVendor"
                    )

                val aiVendor = try {
                    com.genflowly.models.AIVendor.valueOf(vendorParam)
                } catch (e: IllegalArgumentException) {
                    return@get call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_AI_VENDOR_UNKNOWN, "vendor" to vendorParam
                    )
                }

                val apiKey = systemApiKeyService.getSystemApiKeyForVendor(aiVendor)
                    ?: return@get call.respondMessage(
                        HttpStatusCode.NotFound, AdminMessage.ADMIN_SYSTEM_API_KEY_NOT_FOUND, "vendor" to vendorParam
                    )

                val modelList = try {
                    aiModelsService.getModelsWithApiKey(aiVendor, apiKey)
                } catch (e: Exception) {
                    throw e.redacting(apiKey)
                }
                call.respond(
                    SystemVendorModelsResponse(
                        aiVendor = aiVendor,
                        models = modelList.modelsList
                    )
                )
            }
        }

        post(Routes.ADMIN_SYSTEM_API_KEY_CONFIG, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to store system vendor config") {
                val customerId = call.adminCustomerId
                val request = call.receive<StoreSystemVendorConfigRequest>()

                val aiVendor = try {
                    com.genflowly.models.AIVendor.valueOf(request.aiVendor)
                } catch (e: IllegalArgumentException) {
                    return@post call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_AI_VENDOR_UNKNOWN, "vendor" to request.aiVendor
                    )
                }

                call.auditTarget(aiVendor.name)
                if (request.model.isBlank()) {
                    return@post call.respondMessage(HttpStatusCode.BadRequest, AdminMessage.ADMIN_MODEL_BLANK)
                }
                if (request.priority < 1) {
                    return@post call.respondMessage(HttpStatusCode.BadRequest, AdminMessage.ADMIN_PRIORITY_TOO_LOW)
                }

                logger.info(
                    "Admin {} setting system config for vendor {}: model={} priority={}",
                    customerId, aiVendor, request.model, request.priority
                )
                try {
                    systemApiKeyService.updateSystemVendorConfig(aiVendor.name, request.model, request.priority)
                } catch (e: software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException) {
                    return@post call.respondMessage(
                        HttpStatusCode.Conflict, AdminMessage.ADMIN_SYSTEM_API_KEY_NOT_FOUND, "vendor" to aiVendor.name
                    )
                }
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            }
        }

        delete(Routes.ADMIN_SYSTEM_API_KEY, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to delete system API key") {
                val vendorParam = call.parameters["aiVendor"]
                    ?: return@delete call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "aiVendor"
                    )

                val aiVendor = try {
                    com.genflowly.models.AIVendor.valueOf(vendorParam)
                } catch (e: IllegalArgumentException) {
                    return@delete call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_AI_VENDOR_UNKNOWN, "vendor" to vendorParam
                    )
                }

                logger.info("Admin {} deleting system API key for vendor {}", call.adminCustomerId, aiVendor)
                systemApiKeyService.deleteSystemApiKey(aiVendor.name)
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}
