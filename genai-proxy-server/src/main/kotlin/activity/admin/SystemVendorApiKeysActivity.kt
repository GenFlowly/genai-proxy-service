package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.errorResponse
import com.genflowly.messages.params
import com.genflowly.messages.respondMessage
import com.genflowly.models.CreateSystemApiKeyRequest
import com.genflowly.models.RetireSystemApiKeyRequest
import com.genflowly.models.RotateSystemApiKeyRequest
import com.genflowly.models.StoreSystemVendorApiKeyRequest
import com.genflowly.models.StoreSystemVendorApiKeyResponse
import com.genflowly.models.StoreSystemVendorConfigRequest
import com.genflowly.models.SystemApiKeyPatch
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemVendorModelsResponse
import com.genflowly.models.api.ModelCatalogRefreshResponse
import com.genflowly.models.api.VendorCatalogRefreshResult
import com.genflowly.models.toProviderString
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.KeyValidationUnavailableException
import com.genflowly.service.SystemApiKeyService
import com.genflowly.service.SystemKeyRejectedException
import io.github.smiley4.ktoropenapi.delete
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.patch
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.receive
import io.ktor.server.request.receiveText
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("SystemVendorApiKeysActivity")

private val bodyJson = Json { ignoreUnknownKeys = true }

private const val DEFAULT_USAGE_DAYS = 30

/** A provider catalog id as a query parameter may carry it. */
private val CATALOG_VENDOR_ID = Regex("[A-Za-z0-9_.-]{1,64}")

/**
 * Admin-panel endpoints for the platform keys (SystemApiKeys). Behind
 * [adminRoutes] (JWT only: a developer API key must never manage system
 * keys) and hidden from the public OpenAPI spec. Every mutation is audited
 * by the guard and bumps the SYSTEM_KEYS cache version.
 *
 * The routes the old System API keys page calls (POST with {aiVendor,
 * apiKey}, /config, /models, DELETE /{aiVendor}, and apiKeyStatuses on the
 * list) keep working on the new store until the new pages ship. POST tells
 * the two bodies apart by `kind`: present means the new body.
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
        // ?vendor= (a provider catalog id) refreshes that vendor alone.
        post(Routes.ADMIN_MODEL_CATALOG_REFRESH, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to refresh model catalog") {
                val only = call.request.queryParameters["vendor"]?.trim()?.takeIf { it.isNotEmpty() }?.let { value ->
                    val known = CATALOG_VENDOR_ID.matches(value) &&
                        aiModelsService.getProviderCatalog().providers.any { it.id == value.lowercase() }
                    if (!known) {
                        return@post call.respondMessage(HttpStatusCode.BadRequest, AdminMessage.ADMIN_AI_VENDOR_UNKNOWN, "vendor" to value.take(64))
                    }
                    com.genflowly.models.AIVendor.of(value)
                }
                logger.info("Admin {} triggering model catalog refresh for {}", call.adminCustomerId, only?.name ?: "every vendor")
                val refreshed = modelCatalogService.refreshCatalog(only)
                call.respond(
                    ModelCatalogRefreshResponse(
                        modelsStored = refreshed.associate { it.vendor.name to it.modelsStored.toString() },
                        vendors = refreshed.map {
                            VendorCatalogRefreshResult(it.vendor.toProviderString(), it.modelsStored, it.refreshedAt.toString())
                        },
                    )
                )
            }
        }

        get(Routes.ADMIN_SYSTEM_API_KEYS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list system API keys") {
                val kind = call.request.queryParameters["kind"]?.takeIf { it.isNotBlank() }?.let { value ->
                    SystemKeyKind.parse(value) ?: return@get call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_KEY_KIND_UNKNOWN,
                        "kind" to value.take(64), "validKinds" to SystemKeyKind.entries.joinToString(", ")
                    )
                }
                call.respondVersioned(
                    cacheVersionService, CacheVersionRepository.Resource.SYSTEM_KEYS,
                    etagSuffix = systemApiKeyService.usageWindow().toString(),
                ) {
                    systemApiKeyService.listKeys(kind)
                }
            }
        }

        post(Routes.ADMIN_SYSTEM_API_KEYS, { hidden = true }) {
            call.respondingKeyErrors("Failed to store system API key") {
                val customerId = call.adminCustomerId
                val body = call.receive<JsonObject>()
                if ("kind" !in body) return@post call.storeLegacyKey(systemApiKeyService, body)

                val request = bodyJson.decodeFromJsonElement(CreateSystemApiKeyRequest.serializer(), body)
                call.auditTarget(request.aiVendor.take(64))
                val created = withKeyRedacted(request.apiKey) {
                    withKeyRedacted(request.endpoint.orEmpty()) { systemApiKeyService.create(request, customerId) }
                }
                call.auditTarget(created.keyId)
                call.respond(HttpStatusCode.Created, created)
            }
        }

        patch(Routes.ADMIN_SYSTEM_API_KEY_BY_ID, { hidden = true }) {
            call.respondingKeyErrors("Failed to change system API key") {
                val keyId = call.parameters["keyId"].orEmpty()
                val body = call.receive<JsonObject>()
                val patch = SystemApiKeyPatch(
                    label = body.stringField("label"),
                    tier = body.stringField("tier"),
                    lockedModelSet = "lockedModel" in body,
                    lockedModel = body.stringField("lockedModel"),
                    status = body.stringField("status"),
                )
                call.respond(systemApiKeyService.patch(keyId, patch, call.adminCustomerId))
            }
        }

        post(Routes.ADMIN_SYSTEM_API_KEY_VALIDATE, { hidden = true }) {
            call.respondingKeyErrors("Failed to validate system API key") {
                val keyId = call.parameters["keyId"].orEmpty()
                call.respond(systemApiKeyService.validate(keyId, call.adminCustomerId))
            }
        }

        post(Routes.ADMIN_SYSTEM_API_KEY_ROTATE, { hidden = true }) {
            call.respondingKeyErrors("Failed to rotate system API key") {
                val keyId = call.parameters["keyId"].orEmpty()
                val request = call.receive<RotateSystemApiKeyRequest>()
                val rotated = withKeyRedacted(request.apiKey) { systemApiKeyService.rotate(keyId, request, call.adminCustomerId) }
                call.respond(HttpStatusCode.Created, rotated)
            }
        }

        post(Routes.ADMIN_SYSTEM_API_KEY_RETIRE, { hidden = true }) {
            call.respondingKeyErrors("Failed to retire system API key") {
                val keyId = call.parameters["keyId"].orEmpty()
                val text = call.receiveText()
                val request = if (text.isBlank()) RetireSystemApiKeyRequest()
                else bodyJson.decodeFromString(RetireSystemApiKeyRequest.serializer(), text)
                call.respond(systemApiKeyService.retire(keyId, request, call.adminCustomerId))
            }
        }

        get(Routes.ADMIN_SYSTEM_API_KEY_USAGE, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to read system API key usage") {
                val keyId = call.parameters["keyId"].orEmpty()
                val days = call.request.queryParameters["days"]?.let { value ->
                    value.trim().toIntOrNull() ?: return@get call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_KEY_USAGE_DAYS_INVALID,
                        "max" to SystemApiKeyService.MAX_USAGE_DAYS
                    )
                } ?: DEFAULT_USAGE_DAYS
                call.respond(systemApiKeyService.usage(keyId, days))
            }
        }

        get(Routes.ADMIN_SYSTEM_API_KEY_MODELS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list models for system API key") {
                val vendorParam = call.request.queryParameters["aiVendor"]
                    ?: return@get call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "aiVendor"
                    )

                val aiVendor = com.genflowly.models.AIVendor.valueOf(vendorParam)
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

                val aiVendor = com.genflowly.models.AIVendor.valueOf(request.aiVendor)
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
                systemApiKeyService.updateSystemVendorConfig(aiVendor.name, request.model, request.priority)
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            }
        }

        delete(Routes.ADMIN_SYSTEM_API_KEY, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to delete system API key") {
                val vendorParam = call.parameters["aiVendor"]
                    ?: return@delete call.respondMessage(
                        HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "aiVendor"
                    )

                val aiVendor = com.genflowly.models.AIVendor.valueOf(vendorParam)
                logger.info("Admin {} retiring the system API keys of vendor {}", call.adminCustomerId, aiVendor)
                systemApiKeyService.deleteSystemApiKey(aiVendor.name, call.adminCustomerId)
                call.respond(HttpStatusCode.NoContent)
            }
        }
    }
}

/**
 * The old page's "save key", {aiVendor, apiKey}: validated and stored as the
 * vendor's LLM key, replacing the one it had.
 */
private suspend fun ApplicationCall.storeLegacyKey(service: SystemApiKeyService, body: JsonObject) {
    val request = bodyJson.decodeFromJsonElement(StoreSystemVendorApiKeyRequest.serializer(), body)
    val aiVendor = com.genflowly.models.AIVendor.valueOf(request.aiVendor)
    auditTarget(aiVendor.name)
    logger.info("Admin {} storing system API key for vendor {}", adminCustomerId, aiVendor)
    val status = withKeyRedacted(request.apiKey) { service.validateAndStoreSystemKey(aiVendor, request.apiKey, adminCustomerId) }
    respond(StoreSystemVendorApiKeyResponse(apiKeyStatus = status))
}

/**
 * [respondingAdminErrors] plus the key store's own outcomes: a key the
 * vendor refused is a 400 with the vendor's reason as the detail, a check
 * that couldn't run is a 503.
 */
private suspend inline fun ApplicationCall.respondingKeyErrors(failure: String, block: () -> Unit) =
    respondingAdminErrors(logger, failure) {
        try {
            block()
        } catch (e: SystemKeyRejectedException) {
            respond(HttpStatusCode.BadRequest, errorResponse(AdminMessage.ADMIN_KEY_REJECTED, params("vendor" to e.vendor), e.detail))
        } catch (e: KeyValidationUnavailableException) {
            respondMessage(HttpStatusCode.ServiceUnavailable, AdminMessage.ADMIN_KEY_VALIDATION_UNAVAILABLE)
        }
    }

/** Runs [block], masking [apiKey] in any unexpected failure before it can be logged. */
private inline fun <T> withKeyRedacted(apiKey: String, block: () -> T): T =
    try {
        block()
    } catch (e: Exception) {
        if (e is CancellationException || e is HasServerMessage || e is SystemKeyRejectedException ||
            e is KeyValidationUnavailableException
        ) throw e
        throw e.redacting(apiKey)
    }

/** A string field of a PATCH body: absent or null reads null; any other type is a malformed body. */
private fun JsonObject.stringField(name: String): String? = when (val value = this[name]) {
    null, JsonNull -> null
    is JsonPrimitive -> if (value.isString) value.content else throw SerializationException("$name must be a string")
    else -> throw SerializationException("$name must be a string")
}
