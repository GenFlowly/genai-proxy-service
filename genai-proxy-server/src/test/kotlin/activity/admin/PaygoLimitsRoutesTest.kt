package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.FreeCaps
import com.genflowly.models.api.PaygoLimitsResponse
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.repository.PaygoCapRepository
import com.genflowly.repository.StoredPaygoLimits
import com.genflowly.service.AdminAuditService
import com.genflowly.service.CustomerAccountCache
import com.genflowly.service.PaygoCapService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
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
import io.mockk.every
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/** GET and PUT /api/v1/admin/paygo-limits: the FREE caps on the Customers page. */
class PaygoLimitsRoutesTest {

    private val world = AdminTestWorld()
    private val repository = mockk<PaygoCapRepository>()
    private val now = Instant.parse("2026-12-16T08:30:00Z")
    private val accounts = mockk<CustomerAccountCache> { every { paygoEnabled } returns true }
    private val service = PaygoCapService(repository, accounts, clock = { now })
    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val written = mutableListOf<AdminAuditEntry>()
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { now }

    init {
        coEvery { auditRepo.put(any(), any()) } answers { written += firstArg<AdminAuditEntry>() }
        coEvery { repository.getLimits() } returns null
        coEvery { repository.putLimits(any(), any(), any()) } returns Unit
    }

    private fun ApplicationTestBuilder.setUp() {
        with(world) { installServerBasics() }
        routing { registerPaygoLimitsRoutes(service, AdminGuard(world.profiles, world.appConfig, audit = audit)) }
    }

    private suspend fun ApplicationTestBuilder.save(body: String, token: String = ADMIN_TOKEN): HttpResponse =
        client.put("/api/v1/admin/paygo-limits") {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private suspend fun HttpResponse.limits() = Json.decodeFromString<PaygoLimitsResponse>(bodyAsText())

    private suspend fun HttpResponse.code(): String? =
        Regex("\"code\":\"([A-Z_]+)\"").find(bodyAsText())?.groupValues?.get(1)

    @Test
    fun `with nothing saved the defaults are in force`() = testApplication {
        setUp()
        val response = client.get("/api/v1/admin/paygo-limits") { bearerAuth(ADMIN_TOKEN) }

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        assertEquals(PaygoLimitsResponse(true, FreeCaps(1.0, 10.0, 200), FreeCaps(1.0, 10.0, 200), configured = false), response.limits())
    }

    @Test
    fun `saved caps read back with who saved them and when`() = testApplication {
        coEvery { repository.getLimits() } returns StoredPaygoLimits(0.5, 5.0, 20, "2026-12-15T10:00:00Z", "CU-OTHER")
        setUp()
        val limits = client.get("/api/v1/admin/paygo-limits") { bearerAuth(ADMIN_TOKEN) }.limits()

        assertEquals(FreeCaps(0.5, 5.0, 20), limits.free)
        assertEquals(true, limits.configured)
        assertEquals("CU-OTHER" to "2026-12-15T10:00:00Z", limits.updatedBy to limits.updatedAt)
    }

    @Test
    fun `an admin saves the caps, audited with its target`() = testApplication {
        setUp()
        val response = save("""{"free":{"usdPerDay":2.5,"usdPerMonth":20,"requestsPerDay":300}}""")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            PaygoLimitsResponse(true, FreeCaps(2.5, 20.0, 300), FreeCaps(1.0, 10.0, 200), true, now.toString(), ADMIN_ID),
            response.limits()
        )
        coVerify(exactly = 1) { repository.putLimits(FreeCaps(2.5, 20.0, 300), ADMIN_ID, now.toString()) }
        val entry = written.single()
        assertEquals("PUT" to "paygo-limits", entry.method to entry.targetId)
        assertEquals("ok", entry.outcome)
    }

    @Test
    fun `a body that can't be read is a coded 400 that names no server class`() = testApplication {
        setUp()
        listOf(
            """{"free":[1,2,3]}""",
            """{"free":{"usdPerDay":"one","usdPerMonth":20,"requestsPerDay":300}}""",
            """{"free":""",
        ).forEach { body ->
            val response = save(body)
            val text = response.bodyAsText()
            assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST_FORMAT", response.status to response.code(), text)
            listOf("com.genflowly", "class ", "Failed to convert", "JSON input").forEach { assertFalse(it in text, text) }
        }
        coVerify(exactly = 0) { repository.putLimits(any(), any(), any()) }
    }

    @Test
    fun `out-of-range or missing caps are refused with a code`() = testApplication {
        setUp()
        val negative = save("""{"free":{"usdPerDay":-1,"usdPerMonth":20,"requestsPerDay":300}}""")
        val tooMany = save("""{"free":{"usdPerDay":1,"usdPerMonth":20,"requestsPerDay":1000000001}}""")
        val missing = save("""{"free":{"usdPerDay":1,"usdPerMonth":20}}""")

        assertEquals(HttpStatusCode.BadRequest to "PAYGO_LIMIT_INVALID", negative.status to negative.code())
        assertEquals(HttpStatusCode.BadRequest to "PAYGO_LIMIT_INVALID", tooMany.status to tooMany.code())
        assertEquals(HttpStatusCode.BadRequest to "INVALID_REQUEST_FORMAT", missing.status to missing.code())
        coVerify(exactly = 0) { repository.putLimits(any(), any(), any()) }
    }

    @Test
    fun `with PAYGO off the caps read says so and a save is 409 PAYGO_DISABLED, audited, before the body is read`() = testApplication {
        every { accounts.paygoEnabled } returns false
        setUp()
        val limits = client.get("/api/v1/admin/paygo-limits") { bearerAuth(ADMIN_TOKEN) }.limits()
        val saved = save("""{"free":{"usdPerDay":2.5,"usdPerMonth":20,"requestsPerDay":300}}""")
        val unreadable = save("""{"free":""")

        assertEquals(false, limits.enabled)
        assertEquals(HttpStatusCode.Conflict to "PAYGO_DISABLED", saved.status to saved.code())
        assertEquals(HttpStatusCode.Conflict to "PAYGO_DISABLED", unreadable.status to unreadable.code())
        coVerify(exactly = 0) { repository.putLimits(any(), any(), any()) }
        assertEquals(listOf(409, 409), written.map { it.status })
        assertEquals(listOf("paygo-limits", "paygo-limits"), written.map { it.targetId })
    }

    @Test
    fun `a customer who is not an admin can neither read nor change the caps`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Forbidden, client.get("/api/v1/admin/paygo-limits") { bearerAuth(USER_TOKEN) }.status)
        assertEquals(HttpStatusCode.Forbidden, save("""{"free":{"usdPerDay":0,"usdPerMonth":0,"requestsPerDay":0}}""", USER_TOKEN).status)
        coVerify(exactly = 0) { repository.getLimits() }
        coVerify(exactly = 0) { repository.putLimits(any(), any(), any()) }
    }
}
