package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.config.AppConfig
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.ReportMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.messages.respondMessage
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ResolveContentReportRequest
import com.genflowly.models.api.StatusResponse
import com.genflowly.service.ContentReportService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ReportAlreadyResolvedException
import com.genflowly.service.ReportNotFoundException
import com.genflowly.utils.requireAdminCustomerId
import io.github.smiley4.ktoropenapi.get
import io.github.smiley4.ktoropenapi.post
import io.ktor.http.HttpStatusCode
import io.ktor.server.auth.authenticate
import io.ktor.server.plugins.BadRequestException
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import kotlinx.serialization.SerializationException
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("ContentReportsActivity")
private const val DEFAULT_PAGE_SIZE = 25

/** The admin panel's Reports page. JWT-only, allowlist-gated and hidden from the public OpenAPI spec. */
fun Route.registerContentReportsAdminRoutes(
    contentReportService: ContentReportService,
    customerProfileService: CustomerProfileService,
    appConfig: AppConfig
) {
    authenticate("auth0") {
        get(Routes.ADMIN_REPORTS, { hidden = true }) {
            try {
                call.requireAdminCustomerId(customerProfileService, appConfig)
                val status = call.request.queryParameters["status"]
                    ?.let { runCatching { ReportStatus.valueOf(it) }.getOrNull() }
                    ?: ReportStatus.OPEN
                val limit = call.request.queryParameters["limit"]?.toIntOrNull() ?: DEFAULT_PAGE_SIZE
                call.respond(contentReportService.listReports(status, limit, call.request.queryParameters["cursor"]))
            } catch (e: IllegalArgumentException) {
                call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
            } catch (e: IllegalStateException) {
                // requireAdminCustomerId already responded (403)
            } catch (e: Exception) {
                logger.error("Failed to list content reports", e)
                call.respondInternalError(e)
            }
        }

        post(Routes.ADMIN_REPORT, { hidden = true }) {
            try {
                val adminId = call.requireAdminCustomerId(customerProfileService, appConfig)
                val entityId = call.parameters["entityId"].orEmpty()
                val reporter = call.parameters["reporterCustomerId"].orEmpty()
                val request = call.receive<ResolveContentReportRequest>()
                contentReportService.resolveReport(adminId, entityId, reporter, request)
                call.respond(StatusResponse("success"))
            } catch (e: ReportNotFoundException) {
                call.respondError(HttpStatusCode.NotFound, e, ReportMessage.REPORT_NOT_FOUND)
            } catch (e: ReportAlreadyResolvedException) {
                call.respondError(HttpStatusCode.Conflict, e, ReportMessage.REPORT_ALREADY_RESOLVED)
            } catch (e: SerializationException) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            } catch (e: BadRequestException) {
                call.respondMessage(HttpStatusCode.BadRequest, GeneralMessage.INVALID_REQUEST_FORMAT)
            } catch (e: IllegalStateException) {
                // requireAdminCustomerId already responded (403)
            } catch (e: Exception) {
                logger.error("Failed to resolve a content report", e)
                call.respondInternalError(e)
            }
        }
    }
}
