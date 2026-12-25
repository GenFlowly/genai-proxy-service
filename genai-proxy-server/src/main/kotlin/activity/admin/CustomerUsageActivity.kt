package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.service.CustomerAccountAdminService
import com.genflowly.service.CustomerUsageAdminService
import io.github.smiley4.ktoropenapi.get
import io.ktor.http.ContentDisposition
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.DefaultJson
import io.ktor.server.request.header
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.response.respondTextWriter
import io.ktor.server.routing.Route
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.encodeToString
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("CustomerUsageActivity")

/**
 * The admin Customers page's usage view: everything one customer used in
 * a date window, as JSON and as a CSV export. Behind [adminRoutes], hidden
 * from the public spec; ids and dates are query parameters. Usage only,
 * never content. Both reads are audited, refused or not, with their window.
 */
fun Route.registerCustomerUsageRoutes(
    customerUsage: CustomerUsageAdminService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_CUSTOMERS_USAGE, { hidden = true }) {
            call.respondingAdminErrors(logger, "Customer usage read failed") {
                val params = call.request.queryParameters
                call.auditRead(
                    "usage ${params["from"].orEmpty()}..${params["to"].orEmpty()}",
                    params["customerId"]?.trim()?.take(CustomerAccountAdminService.MAX_CUSTOMER_ID_LENGTH),
                )
                val report = customerUsage.report(params["customerId"], params["from"], params["to"])
                call.auditRead("usage ${report.from}..${report.to}", report.customerId)
                val body = DefaultJson.encodeToString(report.toResponse())
                // The panel keeps the body and revalidates: the same window
                // with no new usage answers 304 and sends nothing.
                val etag = "\"usage:${sha256(body)}\""
                call.response.header(HttpHeaders.ETag, etag)
                call.response.header(HttpHeaders.CacheControl, "no-store")
                if (ifNoneMatchMatches(call.request.header(HttpHeaders.IfNoneMatch), etag)) {
                    call.respond(HttpStatusCode.NotModified)
                } else {
                    call.respondText(body, ContentType.Application.Json)
                }
            }
        }

        get(Routes.ADMIN_CUSTOMERS_USAGE_CSV, { hidden = true }) {
            call.respondingAdminErrors(logger, "Customer usage export failed") {
                val params = call.request.queryParameters
                call.auditRead(
                    "usage.csv ${params["from"].orEmpty()}..${params["to"].orEmpty()}",
                    params["customerId"]?.trim()?.take(CustomerAccountAdminService.MAX_CUSTOMER_ID_LENGTH),
                )
                val report = customerUsage.report(params["customerId"], params["from"], params["to"])
                call.auditRead("usage.csv ${report.from}..${report.to}", report.customerId)
                call.response.header(HttpHeaders.CacheControl, "no-store")
                call.response.header(
                    HttpHeaders.ContentDisposition,
                    ContentDisposition.Attachment
                        .withParameter(ContentDisposition.Parameters.FileName, fileName(report.customerId, report.from, report.to))
                        .toString()
                )
                call.respondTextWriter(ContentType.Text.CSV.withParameter("charset", "utf-8")) {
                    report.csvLines().forEach { line -> write(line); write("\r\n") }
                }
            }
        }
    }
}

private fun sha256(text: String): String =
    Base64.getUrlEncoder().withoutPadding()
        .encodeToString(MessageDigest.getInstance("SHA-256").digest(text.toByteArray()))
        .take(32)

/** usage-<customerId>-<from>-<to>.csv, the id cut to letters, digits, - and _. */
private fun fileName(customerId: String, from: String, to: String): String =
    "usage-${customerId.replace(Regex("[^A-Za-z0-9_-]"), "_").take(64)}-$from-$to.csv"
