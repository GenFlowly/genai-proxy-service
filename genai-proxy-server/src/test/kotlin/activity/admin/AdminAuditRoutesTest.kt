package com.genflowly.activity.admin

import com.genflowly.models.SystemApiKeyListResponse
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.models.AIVendor
import com.genflowly.models.AIVendorAPIKeyStatus
import com.genflowly.models.APIKeyStatus
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.AdminAuditPage
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.repository.UsageRateCardRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.AdminAuditService
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.SystemApiKeyService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.put
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Every admin mutation leaves one audit row, after its response; the log reads back by admin or target. */
class AdminAuditRoutesTest {

    private val systemKeys = mockk<SystemApiKeyService>(relaxed = true)
    private val rateCard = mockk<UsageRateCardRepository>(relaxed = true)
    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val written = mutableListOf<Pair<AdminAuditEntry, Long>>()
    private val now = Instant.parse("2026-12-16T08:30:00.123Z")
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { now }
    private val secret = "sk-live-AUDIT-0123456789"

    init {
        coEvery { auditRepo.put(any(), any()) } answers { written += firstArg<AdminAuditEntry>() to secondArg<Long>() }
        coEvery { systemKeys.validateAndStoreSystemKey(AIVendor.OPENAI, secret, ADMIN_ID) } returns
            AIVendorAPIKeyStatus(AIVendor.OPENAI, true, APIKeyStatus.VALID, true)
        coEvery { systemKeys.listKeys(any()) } returns SystemApiKeyListResponse(emptyList())
    }

    private fun ApplicationTestBuilder.setUp() {
        val world = AdminTestWorld()
        val guard = AdminGuard(world.profiles, world.appConfig, audit = audit)
        with(world) { installServerBasics() }
        routing {
            registerSystemVendorApiKeysRoutes(
                systemKeys, mockk<AIModelsService>(relaxed = true), mockk<ModelCatalogService>(relaxed = true), guard, mockk(relaxed = true)
            )
            registerUsageRateCardRoutes(rateCard, guard, mockk(relaxed = true))
            registerAdminAuditRoutes(audit, guard)
        }
    }

    private suspend fun ApplicationTestBuilder.storeKey(token: String = ADMIN_TOKEN): HttpResponse =
        client.post("/api/v1/admin/system-api-keys") {
            bearerAuth(token)
            header(HttpHeaders.XRequestId, "req-store-1")
            contentType(ContentType.Application.Json)
            setBody("""{"apiKey":"$secret","aiVendor":"OPENAI"}""")
        }

    @Test
    fun `storing a system key leaves one row with the body hashed without the key`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.OK, storeKey().status)

        val (entry, expiresAt) = written.single()
        assertEquals(
            AdminAuditEntry(
                adminCustomerId = ADMIN_ID,
                ts = "2026-12-16T08:30:00.123Z",
                requestId = "req-store-1",
                route = "/api/v1/admin/system-api-keys",
                method = "POST",
                targetId = "OPENAI",
                bodySha256 = AdminAuditService.redactedBodyHash("""{"aiVendor":"OPENAI"}""".toByteArray()),
                status = 200,
                outcome = "ok",
            ),
            entry
        )
        assertEquals(now.plusSeconds(400L * 24 * 3600).epochSecond, expiresAt)
        assertFalse(secret in Json.encodeToString(entry), "the audit row holds the key")
    }

    @Test
    fun `a delete names its target from the path and has no body hash`() = testApplication {
        setUp()
        val response = client.delete("/api/v1/admin/system-api-keys/CLAUDE") { bearerAuth(ADMIN_TOKEN) }

        assertEquals(HttpStatusCode.NoContent, response.status)
        val entry = written.single().first
        assertEquals("/api/v1/admin/system-api-keys/{aiVendor}", entry.route)
        assertEquals("DELETE", entry.method)
        assertEquals("CLAUDE", entry.targetId)
        assertNull(entry.bodySha256)
        assertEquals(response.headers[HttpHeaders.XRequestId], entry.requestId)
        assertTrue(Regex("[0-9a-f]{16}").matches(entry.requestId), entry.requestId)
    }

    @Test
    fun `a refused change is recorded with the code it was answered with`() = testApplication {
        setUp()
        val response = client.post("/api/v1/admin/system-api-keys/config") {
            bearerAuth(ADMIN_TOKEN)
            contentType(ContentType.Application.Json)
            setBody("""{"aiVendor":"OPENAI","model":" ","priority":1}""")
        }

        assertEquals(HttpStatusCode.BadRequest, response.status)
        val entry = written.single().first
        assertEquals(400, entry.status)
        assertEquals("ADMIN_MODEL_BLANK", entry.outcome)
        assertEquals("OPENAI", entry.targetId)
    }

    @Test
    fun `a body-named target is recorded for the rate card`() = testApplication {
        setUp()
        client.put("/api/v1/admin/usage-rate-card") {
            bearerAuth(ADMIN_TOKEN)
            contentType(ContentType.Application.Json)
            setBody("""{"category":"web_search","rateKey":"advanced","usdRate":0.016}""")
        }
        assertEquals("web_search/advanced", written.single().first.targetId)
    }

    @Test
    fun `reads and refused callers leave no row`() = testApplication {
        setUp()
        client.get("/api/v1/admin/system-api-keys") { bearerAuth(ADMIN_TOKEN) }
        val refused = storeKey(token = USER_TOKEN)

        assertEquals(HttpStatusCode.Forbidden, refused.status)
        assertTrue(written.isEmpty(), "rows: $written")
    }

    @Test
    fun `a failing audit write never changes the response`() = testApplication {
        setUp()
        coEvery { auditRepo.put(any(), any()) } throws IllegalStateException("table missing")

        val response = storeKey()

        assertEquals(HttpStatusCode.OK, response.status)
        assertTrue(response.bodyAsText().contains("\"updateSuccessful\":true"), response.bodyAsText())
    }

    @Test
    fun `the log reads by target on the index, by admin on the table, and by the caller by default`() = testApplication {
        setUp()
        val page = AdminAuditPage(emptyList(), nextCursor = null)
        coEvery { auditRepo.queryByTarget(any(), any(), any(), any(), any(), any()) } returns page
        coEvery { auditRepo.queryByAdmin(any(), any(), any(), any(), any()) } returns page

        val byTarget = client.get("/api/v1/admin/audit?target=OPENAI&from=2026-12-01&to=2026-12-15") { bearerAuth(ADMIN_TOKEN) }
        client.get("/api/v1/admin/audit?admin=CU-OTHER&limit=500") { bearerAuth(ADMIN_TOKEN) }
        client.get("/api/v1/admin/audit") { bearerAuth(ADMIN_TOKEN) }

        assertEquals(HttpStatusCode.OK, byTarget.status)
        coVerify {
            auditRepo.queryByTarget(
                "OPENAI", "2026-12-01T00:00:00.000Z", "2026-12-15T23:59:59.999Z", 50, null, null
            )
        }
        coVerify { auditRepo.queryByAdmin("CU-OTHER", null, null, 200, null) }
        coVerify { auditRepo.queryByAdmin(ADMIN_ID, null, null, 50, null) }
    }

    @Test
    fun `bad dates and a backwards range are 400 with a code`() = testApplication {
        setUp()
        val badDate = client.get("/api/v1/admin/audit?from=yesterday") { bearerAuth(ADMIN_TOKEN) }
        val backwards = client.get("/api/v1/admin/audit?from=2026-12-10&to=2026-12-01") { bearerAuth(ADMIN_TOKEN) }

        assertEquals(HttpStatusCode.BadRequest, badDate.status)
        assertTrue(badDate.bodyAsText().contains("\"code\":\"ADMIN_AUDIT_DATE_INVALID\""), badDate.bodyAsText())
        assertTrue(badDate.bodyAsText().contains("\"name\":\"from\""), badDate.bodyAsText())
        assertEquals(HttpStatusCode.BadRequest, backwards.status)
        assertTrue(backwards.bodyAsText().contains("\"code\":\"ADMIN_AUDIT_RANGE_INVALID\""), backwards.bodyAsText())
    }

    @Test
    fun `a non-admin can't read the log`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Forbidden, client.get("/api/v1/admin/audit") { bearerAuth(USER_TOKEN) }.status)
    }
}
