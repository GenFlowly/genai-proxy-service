package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.PaygoMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.models.api.AdminCustomerLookupResponse
import com.genflowly.models.api.PatchAdminCustomerRequest
import com.genflowly.models.api.StatusResponse
import com.genflowly.models.api.WaivePurgeVectorsRequest
import com.genflowly.service.CustomerAccountAdminService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.patch
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("CustomerAccountsActivity")

/**
 * The admin Customers page: look a customer up by exact email, username or
 * customer id, and change their class (BYOK, PAYGO) and tier (FREE, PAID).
 * Behind [adminRoutes], hidden from the public spec; the PATCH is audited
 * with the customer id as its target, and answers 409 PAYGO_DISABLED while
 * PAYGO is off. A lookup reads people's identities, so it is audited too,
 * refused or not: what kind of query it was and the customer ids it found,
 * never the query itself. Nothing here is cached by the browser. An admin
 * can also waive the vectors of a customer's deletion job whose vector DB is
 * gone for good (audited, with the customer id as its target; the reason is
 * kept on the job).
 */
fun Route.registerCustomerAccountRoutes(
    customerAccounts: CustomerAccountAdminService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_CUSTOMERS_LOOKUP, { hidden = true }) {
            call.respondingAdminErrors(logger, "Customer lookup failed") {
                val query = call.request.queryParameters["q"]
                val kind = if (query != null && '@' in query) "email" else "id or username"
                call.auditRead("customer lookup by $kind")
                if (query == null) invalidInput(PaygoMessage.PAYGO_LOOKUP_QUERY_INVALID, "max" to CustomerAccountAdminService.MAX_QUERY_LENGTH)
                val customers = customerAccounts.lookup(query)
                call.auditRead(
                    "customer lookup by $kind: ${customers.size} found ${customers.joinToString(",") { it.customerId }}".trim(),
                    customers.singleOrNull()?.customerId,
                )
                call.response.header(HttpHeaders.CacheControl, "no-store")
                call.respond(AdminCustomerLookupResponse(customers))
            }
        }

        // A deletion job whose vector DB is gone for good: an admin waives its vectors, saying why.
        post("${Routes.ADMIN_CUSTOMERS}/{customerId}/purge-jobs/{type}/waive-vectors", { hidden = true }) {
            call.respondingAdminErrors(logger, "Waiving a deletion job's vectors failed") {
                val customerId = call.parameters["customerId"].orEmpty()
                val request = call.receive<WaivePurgeVectorsRequest>()
                customerAccounts.waiveVectors(
                    call.adminCustomerId, call.parameters["type"].orEmpty(), customerId,
                    call.request.queryParameters["itemId"], request.reason,
                )
                call.respond(StatusResponse("success"))
            }
        }

        patch(Routes.ADMIN_CUSTOMERS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Customer class change failed") {
                val customerId = call.request.queryParameters["customerId"].orEmpty().trim()
                if (customerId.isNotEmpty()) call.auditTarget(customerId.take(CustomerAccountAdminService.MAX_CUSTOMER_ID_LENGTH))
                if (!customerAccounts.paygoEnabled) conflict(PaygoMessage.PAYGO_DISABLED)
                val request = call.receive<PatchAdminCustomerRequest>()
                val result = customerAccounts.setClass(customerId, request.accountClass, request.tier)
                logger.info(
                    "Admin {} set customer {} to class={} tier={} ({} rows)",
                    call.adminCustomerId, customerId, result.accountClass, result.tier, result.updatedRows
                )
                call.respond(result)
            }
        }
    }
}
