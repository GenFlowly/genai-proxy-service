package com.genflowly.activity.admin

import com.genflowly.Routes
import com.genflowly.service.AdminAuditService
import com.genflowly.utils.PageCursor
import io.github.smiley4.ktoropenapi.get
import io.ktor.server.response.respond
import io.ktor.server.routing.Route
import org.slf4j.LoggerFactory

private val logger = LoggerFactory.getLogger("AdminAuditActivity")

/**
 * The admin audit log: `GET /api/v1/admin/audit?admin=&target=&from=&to=&cursor=&limit=`.
 * One Query per page, on the table key (by admin, the caller when neither
 * filter is set) or on the targetIndex GSI (by target), newest first, 50
 * rows a page by default and never more than 200. Behind [adminRoutes] and
 * hidden from the public OpenAPI spec.
 */
fun Route.registerAdminAuditRoutes(
    adminAuditService: AdminAuditService,
    adminGuard: AdminGuard,
) {
    adminRoutes(adminGuard) {
        get(Routes.ADMIN_AUDIT, { hidden = true }) {
            call.respondingAdminErrors(logger, "Failed to read the admin audit log") {
                val query = call.request.queryParameters
                val admin = query["admin"]?.trim()?.takeIf { it.isNotEmpty() }
                val target = query["target"]?.trim()?.takeIf { it.isNotEmpty() }
                call.auditRead(
                    listOfNotNull("audit log", admin?.let { "admin=$it" }, query["from"]?.let { "from=$it" }, query["to"]?.let { "to=$it" })
                        .joinToString(" "),
                    target ?: admin,
                )
                call.respond(
                    adminAuditService.list(
                        caller = call.adminCustomerId,
                        admin = admin,
                        target = target,
                        from = query["from"]?.takeIf { it.isNotBlank() },
                        to = query["to"]?.takeIf { it.isNotBlank() },
                        limit = PageCursor.limit(query["limit"]),
                        cursor = query["cursor"],
                    )
                )
            }
        }
    }
}
