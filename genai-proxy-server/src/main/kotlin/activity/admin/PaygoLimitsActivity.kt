package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.conflict
import com.genflowly.models.api.PutPaygoLimitsRequest
import com.genflowly.service.PaygoCapService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.put
import io.ktor.http.HttpHeaders
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("PaygoLimitsActivity")

/**
 * The FREE caps on the admin Customers page ("PAYGO tiers"): read and
 * replace them. Behind [adminRoutes], hidden from the public spec; the PUT
 * is audited with the target "paygo-limits". The GET says whether PAYGO is
 * on; while it is off the PUT answers 409 PAYGO_DISABLED.
 */
fun Route.registerPaygoLimitsRoutes(
    paygoCaps: PaygoCapService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_PAYGO_LIMITS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to load the FREE caps") {
                call.response.header(HttpHeaders.CacheControl, "no-store")
                call.respond(paygoCaps.limits())
            }
        }

        put(Routes.ADMIN_PAYGO_LIMITS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to save the FREE caps") {
                call.auditTarget(AUDIT_TARGET)
                if (!paygoCaps.enabled) conflict(PaygoMessage.PAYGO_DISABLED)
                val request = call.receive<PutPaygoLimitsRequest>()
                val saved = paygoCaps.saveLimits(request.free, call.adminCustomerId)
                logger.info(
                    "Admin {} set the FREE caps to {} USD a day, {} USD a month, {} requests a day",
                    call.adminCustomerId, saved.free.usdPerDay, saved.free.usdPerMonth, saved.free.requestsPerDay
                )
                call.respond(saved)
            }
        }
    }
}

private const val AUDIT_TARGET = "paygo-limits"
