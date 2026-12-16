package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ReportMessage
import com.genflowly.messages.respondError
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ResolveContentReportRequest
import com.genflowly.models.api.StatusResponse
import com.genflowly.service.ContentReportService
import com.genflowly.service.ReportAlreadyResolvedException
import com.genflowly.service.ReportNotFoundException
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("ContentReportsActivity")
private const val DEFAULT_PAGE_SIZE = 25

/** The admin panel's Reports page. Behind [adminRoutes] and hidden from the public OpenAPI spec. */
fun Route.registerContentReportsAdminRoutes(
    contentReportService: ContentReportService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_REPORTS, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to list content reports") {
                val status = call.request.queryParameters["status"]
                    ?.let { runCatching { ReportStatus.valueOf(it) }.getOrNull() }
                    ?: ReportStatus.OPEN
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: DEFAULT_PAGE_SIZE
                try {
                    call.respond(contentReportService.listReports(status, limit, call.request.queryParameters["cursor"]))
                } catch (e: IllegalArgumentException) {
                    call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
                }
            }
        }

        post(Routes.ADMIN_REPORT, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to resolve a content report") {
                val entityId = call.parameters["entityId"].orEmpty()
                val reporter = call.parameters["reporterCustomerId"].orEmpty()
                val request = call.receive<ResolveContentReportRequest>()
                try {
                    contentReportService.resolveReport(call.adminCustomerId, entityId, reporter, request)
                } catch (e: ReportNotFoundException) {
                    return@post call.respondError(HttpStatusCode.NotFound, e, ReportMessage.REPORT_NOT_FOUND)
                } catch (e: ReportAlreadyResolvedException) {
                    return@post call.respondError(HttpStatusCode.Conflict, e, ReportMessage.REPORT_ALREADY_RESOLVED)
                }
                call.respond(StatusResponse("success"))
            }
        }
    }
}
