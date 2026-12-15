package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.config.AppConfig
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.GetUsageRateCardResponse
import com.genflowly.models.api.PutUsageRateCardRequest
import com.genflowly.models.api.UsageRateCardEntry
import com.genflowly.repository.UsageRateCardRepository
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.requireAdminCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("UsageRateCardActivity")

// Categories this admin UI manages. LLM/Embedding are priced from
// AIModelCatalog at write time and have no rate card. Vector DB has no rate
// card either — Zilliz bills by data size/compute units, not per operation
// call, so there is no per-unit USD figure that means anything (see
// UsageSummaryService.getVectorDbUsage). Web Search is the only category
// genuinely priced per-unit (Tavily credits) at read time.
private val MANAGED_CATEGORIES = listOf("web_search")

/**
 * Admin-panel endpoints for the Vector DB / Web Search rate card: the
 * per-unit USD estimate rates UsageSummaryService prices raw op/credit
 * counts against at read time. JWT-only, allowlist-gated and hidden from the
 * public OpenAPI spec, same posture as the other admin endpoints.
 */
fun Route.registerUsageRateCardRoutes(
    usageRateCardRepository: UsageRateCardRepository,
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig
) {
    authenticate("auth0") {
        get(Routes.ADMIN_USAGE_RATE_CARD, { hidden = true }) {
            try {
                call.requireAdminCustomerId(customerProfileService, appConfig)
                val rates = MANAGED_CATEGORIES.flatMap { category ->
                    usageRateCardRepository.getRates(category).map { (rateKey, usdRate) ->
                        UsageRateCardEntry(category = category, rateKey = rateKey, usdRate = usdRate)
                    }
                }
                call.respond(GetUsageRateCardResponse(rates = rates))
            } catch (e: IllegalStateException) {
                // requireAdminCustomerId already responded (403)
            } catch (e: Exception) {
                logger.error("Failed to load usage rate card", e)
                call.respondInternalError(e)
            }
        }

        put(Routes.ADMIN_USAGE_RATE_CARD, { hidden = true }) {
            try {
                val customerId = call.requireAdminCustomerId(customerProfileService, appConfig)
                val request = call.receive<PutUsageRateCardRequest>()
                if (request.category !in MANAGED_CATEGORIES) {
                    return@put call.respondMessage(
                        HttpStatusCode.BadRequest,
                        AdminMessage.ADMIN_RATE_CARD_CATEGORY_UNKNOWN,
                        "category" to request.category,
                        "categories" to MANAGED_CATEGORIES.joinToString()
                    )
                }
                if (request.rateKey.isBlank()) {
                    return@put call.respondMessage(HttpStatusCode.BadRequest, AdminMessage.ADMIN_RATE_KEY_BLANK)
                }
                logger.info(
                    "Admin {} setting usage rate card {}/{} = {}",
                    customerId, request.category, request.rateKey, request.usdRate
                )
                usageRateCardRepository.putRate(request.category, request.rateKey, request.usdRate, customerId)
                call.respond(HttpStatusCode.OK, mapOf("status" to "success"))
            } catch (e: SerializationException) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            } catch (e: IllegalStateException) {
                // requireAdminCustomerId already responded (403)
            } catch (e: Exception) {
                logger.error("Failed to save usage rate card", e)
                call.respondInternalError(e)
            }
        }
    }
}
