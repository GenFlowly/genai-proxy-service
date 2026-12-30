package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.models.api.ReindexCustomerRequest
import com.genflowly.models.api.StatusResponse
import com.genflowly.service.CustomerIndexAdminService
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("CustomerIndexActivity")

/**
 * The admin Customers page's index card: how a customer's items stand in the index, in counts and times, and a reindex.
 * Behind [adminRoutes], hidden from the public spec; what the guard lets through is audited with the customer id as its target, refused later or not.
 */
fun Route.registerCustomerIndexRoutes(customerIndex: CustomerIndexAdminService, adminGuard: AdminGuard) {
    adminRoutes(adminGuard) {
        get("${Routes.ADMIN_CUSTOMERS}/{targetCustomerId}/index", { hidden = true }) {
            call.respondingAdminErrors(logger, "Index status read failed") {
                call.auditRead("index status")
                val status = customerIndex.status(call.parameters["targetCustomerId"].orEmpty())
                call.response.header(HttpHeaders.CacheControl, "no-store")
                call.respond(status)
            }
        }

        post("${Routes.ADMIN_CUSTOMERS}/{targetCustomerId}/index/reindex", { hidden = true }) {
            call.respondingAdminErrors(logger, "Reindexing a customer failed") {
                val request = call.receive<ReindexCustomerRequest>()
                customerIndex.reindex(call.parameters["targetCustomerId"].orEmpty(), request.kind)
                call.respond(HttpStatusCode.Accepted, StatusResponse("accepted"))
            }
        }
    }
}
