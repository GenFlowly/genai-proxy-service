package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.GetVendorAllowlistResponse
import com.genflowly.models.api.PutVendorAllowlistRequest
import com.genflowly.models.api.VendorAllowlistEntry
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.VendorAllowlist
import com.genflowly.service.VendorAllowlistService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("VendorAllowlistActivity")

/** A catalog id as the query parameter may carry it: LiteLLM ids are short, lowercase words. */
private val VENDOR_ID = Regex("[A-Za-z0-9_.-]{1,64}")

/**
 * Admin-panel endpoints for the AI vendor allowlist: which of the supported
 * providers, and which of each provider's models, customers can see in the
 * react-app. Behind [adminRoutes] and hidden from the public OpenAPI spec,
 * same posture as the other admin endpoints.
 *
 * - GET  /admin/vendor-allowlist: every catalog vendor with its switch, its
 *   model list (empty = all), its catalog model count and rate card link.
 *   ETag "VENDOR_ALLOWLIST:<version>".
 * - PUT  /admin/vendor-allowlist: `{allowedVendors: [{id, models}]}`, or the
 *   older `{allowedVendors: [id, ...]}`; bumps VENDOR_ALLOWLIST.
 * - GET  /admin/vendor-allowlist/models?vendor=: one vendor's catalog models
 *   with the rates the model catalog holds.
 */
fun Route.registerVendorAllowlistRoutes(
    vendorAllowlistService: VendorAllowlistService,
    aiModelsService: AIModelsService,
    modelCatalogService: ModelCatalogService,
    adminGuard: AdminGuard,
    cacheVersionService: CacheVersionService,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_VENDOR_ALLOWLIST, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to load vendor allowlist") {
                call.respondVersioned(cacheVersionService, CacheVersionRepository.Resource.VENDOR_ALLOWLIST) {
                    allowlistResponse(vendorAllowlistService.fresh(), aiModelsService)
                }
            }
        }

        put(Routes.ADMIN_VENDOR_ALLOWLIST, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to save vendor allowlist") {
                call.auditTarget(AUDIT_TARGET)
                val customerId = call.adminCustomerId
                val request = call.receive<PutVendorAllowlistRequest>()
                logger.info(
                    "Admin {} saving vendor allowlist ({} vendor(s), {} with a model list)",
                    customerId, request.allowedVendors.size, request.allowedVendors.count { it.models.isNotEmpty() }
                )
                val saved = vendorAllowlistService.save(request.allowedVendors, aiModelsService.getProviderCatalog(), customerId)
                call.respond(HttpStatusCode.OK, allowlistResponse(saved, aiModelsService))
            }
        }

        get(Routes.ADMIN_VENDOR_ALLOWLIST_MODELS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to load a vendor's models") {
                val vendor = call.request.queryParameters["vendor"]?.trim()
                    ?: return@get call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.MISSING_PARAMETER, "name" to "vendor")
                val provider = vendor.takeIf { VENDOR_ID.matches(it) }?.lowercase()
                    ?.let { id -> aiModelsService.getProviderCatalog().providers.find { it.id == id } }
                    ?: return@get call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_VENDOR_IDS_UNKNOWN, "vendorIds" to vendor.take(64)
                    )
                call.response.header(HttpHeaders.CacheControl, "no-store")
                call.respond(modelCatalogService.vendorModels(provider))
            }
        }
    }
}

private suspend fun allowlistResponse(allowlist: VendorAllowlist, aiModelsService: AIModelsService): GetVendorAllowlistResponse {
    val vendors = aiModelsService.getProviderCatalog().providers.map { provider ->
        val allowed = allowlist.allowsVendor(provider.id)
        // The listed models the catalog still has: what customers are shown, and what a save may send back
        val listed = allowlist.modelsOf(provider.id)
        VendorAllowlistEntry(
            id = provider.id,
            displayName = provider.displayName,
            native = provider.native,
            allowed = allowed,
            models = if (allowed && listed != null) provider.models.map { it.name }.filter { it in listed } else emptyList(),
            modelCount = provider.models.size,
            pricingUrl = provider.pricingUrl,
        )
    }
    return GetVendorAllowlistResponse(
        vendors = vendors,
        configured = allowlist.configured,
        updatedAt = allowlist.updatedAt,
        updatedBy = allowlist.updatedBy,
    )
}

private const val AUDIT_TARGET = "vendor-allowlist"
