package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.ListContentReportsResponse
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.service.AdminAuditService
import com.genflowly.service.ContentReportService
import com.genflowly.service.FakeCacheVersions
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.http.HttpStatusCode
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlin.test.Test
import kotlin.test.assertEquals

/** Listing the content reports hands other people's reported content to an admin, so it is audited as a read (UA-723). */
class ContentReportsAuditRoutesTest {

    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val written = mutableListOf<AdminAuditEntry>()
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { Instant.parse("2026-12-25T10:00:00Z") }
    private val reports = mockk<ContentReportService>()

    init {
        coEvery { auditRepo.put(any(), any()) } answers { written += firstArg<AdminAuditEntry>() }
        coEvery { reports.listReports(any(), any(), any()) } returns ListContentReportsResponse(emptyList(), null, 0)
    }

    @Test
    fun `a report listing is audited with the status it read`() = testApplication {
        val world = AdminTestWorld()
        with(world) { installServerBasics() }
        routing { registerContentReportsAdminRoutes(reports, AdminGuard(world.profiles, world.appConfig, audit = audit), FakeCacheVersions().service) }

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/admin/reports?status=RESOLVED") { bearerAuth(ADMIN_TOKEN) }.status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/admin/reports") { bearerAuth(ADMIN_TOKEN) }.status)

        assertEquals(listOf("content reports ${ReportStatus.RESOLVED.name}", "content reports OPEN"), written.map { it.detail })
        assertEquals(listOf(ADMIN_ID, ADMIN_ID), written.map { it.adminCustomerId })
    }
}
