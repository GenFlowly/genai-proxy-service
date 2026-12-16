package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.GetVendorAllowlistResponse
import com.genflowly.models.api.PutVendorAllowlistRequest
import com.genflowly.models.api.VendorAllowlistEntry
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.VendorAllowlistService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("VendorAllowlistActivity")

/**
 * Admin-panel endpoints for the AI vendor allowlist: which of the supported
 * providers customers can see in the react-app. Behind [adminRoutes] and
 * hidden from the public OpenAPI spec, same posture as the other admin
 * endpoints.
 */
fun Route.registerVendorAllowlistRoutes(
    vendorAllowlistService: VendorAllowlistService,
    aiModelsService: AIModelsService,
    adminGuard: AdminGuard,
    cacheVersionService: CacheVersionService,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_VENDOR_ALLOWLIST, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to load vendor allowlist") {
                call.respondVersioned(cacheVersionService, CacheVersionRepository.Resource.VENDOR_ALLOWLIST) {
                    val allowed = vendorAllowlistService.getAllowedProviderIds()
                    val vendors = aiModelsService.getProviderCatalog().providers.map { provider ->
                        VendorAllowlistEntry(
                            id = provider.id,
                            displayName = provider.displayName,
                            native = provider.native,
                            allowed = allowed == null || provider.id in allowed
                        )
                    }
                    GetVendorAllowlistResponse(vendors = vendors, configured = allowed != null)
                }
            }
        }

        put(Routes.ADMIN_VENDOR_ALLOWLIST, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to save vendor allowlist") {
                val customerId = call.adminCustomerId
                val request = call.receive<PutVendorAllowlistRequest>()
                val knownIds = aiModelsService.getProviderCatalog().providers.map { it.id }.toSet()
                val unknown = request.allowedVendors.filter { it.lowercase() !in knownIds }
                if (unknown.isNotEmpty()) {
                    return@put call.respondMessage(
                        HttpStatusCode.BadRequest, AdminMessage.ADMIN_VENDOR_IDS_UNKNOWN, "vendorIds" to unknown.joinToString()
                    )
                }
                logger.info(
                    "Admin {} saving vendor allowlist ({} vendor(s))",
                    customerId, request.allowedVendors.size
                )
                vendorAllowlistService.saveAllowedProviderIds(request.allowedVendors, customerId)
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            }
        }
    }
}
