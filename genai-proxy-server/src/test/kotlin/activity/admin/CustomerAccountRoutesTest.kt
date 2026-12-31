package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.config.AppConfig
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.AdminCustomerClassResponse
import com.genflowly.models.api.AdminCustomerLookupResponse
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.repository.CustomerEmailMatch
import com.genflowly.repository.ProfileClassRow
import com.genflowly.service.AdminAuditService
import com.genflowly.service.AuthIdentity
import com.genflowly.service.CustomerAccountAdminService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.patch
import io.ktor.client.request.post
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
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The admin Customers page's lookup and class change: who may call them, what they read and write, and what they forget. */
class CustomerAccountRoutesTest {

    private val world = AdminTestWorld(paygoEnabled = true)
    private val auditRepo = mockk<AdminAuditLogRepository>()
    private val written = mutableListOf<AdminAuditEntry>()
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { Instant.parse("2026-12-16T08:30:00Z") }
    private val service = CustomerAccountAdminService(world.profileRepo, world.profiles)
    private val json = Json { ignoreUnknownKeys = true }

    private val adaWeb = ProfileClassRow("auth0|ada", "REACT_APP", ADA, "ada@example.com", "ada-1a2b3c", "2026-01-02T03:04:05Z", "BYOK", null)
    private val adaDesktop = adaWeb.copy(sub = "google|ada", createdAt = "2026-03-01T00:00:00Z")

    init {
        coEvery { auditRepo.put(any(), any()) } answers { written += firstArg<AdminAuditEntry>() }
        coEvery { world.profileRepo.getProfileRows(any()) } returns emptyList()
        coEvery { world.profileRepo.getProfileRows(ADA) } returns listOf(adaWeb, adaDesktop)
        coEvery { world.profileRepo.getUsernameOwner(any()) } returns null
        coEvery { world.profileRepo.getUsernameOwner("ada-1a2b3c") } returns ADA
        coEvery { world.profileRepo.findByEmail(any()) } returns emptyList()
        coEvery { world.profileRepo.findByEmail("Ada@Example.com") } returns listOf(
            CustomerEmailMatch(ADA, "REACT_APP", "ada-1a2b3c", null),
            CustomerEmailMatch(ADA, "REACT_APP", "ada-1a2b3c", null),
        )
        coEvery { world.profileRepo.setAccountClass(any(), any(), ADA, any(), any()) } returns true
        coEvery { world.profileRepo.getAccount(ADA) } returns CustomerAccount(AccountClass.BYOK, null)
    }

    private fun ApplicationTestBuilder.setUp(world: AdminTestWorld = this@CustomerAccountRoutesTest.world, service: CustomerAccountAdminService = this@CustomerAccountRoutesTest.service) {
        val guard = AdminGuard(world.profiles, world.appConfig, audit = audit)
        with(world) { installServerBasics() }
        routing { registerCustomerAccountRoutes(service, guard) }
    }

    private suspend fun ApplicationTestBuilder.lookup(q: String?, token: String = ADMIN_TOKEN): HttpResponse =
        client.get("/api/v1/admin/customers/lookup") {
            bearerAuth(token)
            q?.let { value -> url { parameters.append("q", value) } }
        }

    private suspend fun ApplicationTestBuilder.change(customerId: String?, body: String, token: String = ADMIN_TOKEN): HttpResponse =
        client.patch("/api/v1/admin/customers") {
            bearerAuth(token)
            customerId?.let { value -> url { parameters.append("customerId", value) } }
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private suspend fun HttpResponse.code(): String? =
        Regex("\"code\":\"([A-Z_]+)\"").find(bodyAsText())?.groupValues?.get(1)

    @Test
    fun `an email finds the customer once, with class, apps and first sign-up`() = testApplication {
        setUp()
        val response = lookup("Ada@Example.com")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        val customer = json.decodeFromString<AdminCustomerLookupResponse>(response.bodyAsText()).customers.single()
        assertEquals(ADA, customer.customerId)
        assertEquals(listOf("REACT_APP"), customer.clients)
        assertEquals("ada@example.com", customer.email)
        assertEquals("2026-01-02T03:04:05Z", customer.createdAt)
        assertEquals("BYOK", customer.accountClass)
        assertNull(customer.tier)
        assertEquals("email", customer.matchedBy)
        coVerify(exactly = 1) { world.profileRepo.getProfileRows(ADA) }
        coVerify(exactly = 0) { world.profileRepo.getUsernameOwner(any()) }
    }

    @Test
    fun `a username or a customer id in any case finds the customer`() = testApplication {
        setUp()
        val byUsername = json.decodeFromString<AdminCustomerLookupResponse>(lookup("ada-1a2b3c").bodyAsText()).customers.single()
        val byId = json.decodeFromString<AdminCustomerLookupResponse>(lookup(ADA.lowercase()).bodyAsText()).customers.single()

        assertEquals(ADA to "username", byUsername.customerId to byUsername.matchedBy)
        assertEquals(ADA to "customerId", byId.customerId to byId.matchedBy)
        coVerify(exactly = 1) { world.profileRepo.getProfileRows("ada-1a2b3c") }
    }

    @Test
    fun `a lookup is audited with the kind of query and the ids it found, never the query`() = testApplication {
        setUp()
        lookup("Ada@Example.com")
        lookup("nobody")
        lookup(null)

        assertEquals(3, written.size)
        val (byEmail, missed, refused) = written
        assertEquals(listOf("GET", "/api/v1/admin/customers/lookup", "ok", ADA), listOf(byEmail.method, byEmail.route, byEmail.outcome, byEmail.targetId))
        assertEquals("customer lookup by email: 1 found $ADA", byEmail.detail)
        assertEquals("customer lookup by id or username: 0 found" to null, missed.detail to missed.targetId)
        assertEquals(400, refused.status)
        written.forEach { entry ->
            listOf(entry.detail, entry.targetId, entry.route).forEach { field ->
                kotlin.test.assertFalse(field?.contains("Example.com", ignoreCase = true) == true || field?.contains("nobody") == true, field)
            }
        }
    }

    @Test
    fun `no match is an empty list`() = testApplication {
        setUp()
        val response = lookup("nobody")
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("""{"customers":[]}""", response.bodyAsText())
    }

    @Test
    fun `a missing, blank or oversize query is refused with a code`() = testApplication {
        setUp()
        listOf(null, "   ", "x".repeat(255)).forEach { q ->
            val response = lookup(q)
            assertEquals(HttpStatusCode.BadRequest, response.status, "q=$q")
            assertEquals("PAYGO_LOOKUP_QUERY_INVALID", response.code())
        }
    }

    @Test
    fun `a customer who is not an admin can neither look up nor change anyone`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Forbidden, lookup("Ada@Example.com", USER_TOKEN).status)
        assertEquals(HttpStatusCode.Forbidden, change(ADA, """{"accountClass":"PAYGO"}""", USER_TOKEN).status)
        coVerify(exactly = 0) { world.profileRepo.findByEmail(any()) }
        coVerify(exactly = 0) { world.profileRepo.setAccountClass(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a change writes every profile row, is audited and forgets what this process cached`() = testApplication {
        setUp()
        world.authCache.put("auth0|ada", AppConfig.CLIENT_REACT_APP, AuthIdentity(ADA, "BYOK", null, false))
        world.authCache.put("google|ada", AppConfig.CLIENT_REACT_APP, AuthIdentity(ADA, "BYOK", null, false))
        runBlocking { world.profiles.accountOf(ADA) }

        val response = change(ADA, """{"accountClass":"paygo","tier":"PAID"}""")

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(
            AdminCustomerClassResponse(ADA, "PAYGO", "PAID", updatedRows = 2),
            json.decodeFromString<AdminCustomerClassResponse>(response.bodyAsText())
        )
        coVerify(exactly = 1) { world.profileRepo.setAccountClass("auth0|ada", "REACT_APP", ADA, AccountClass.PAYGO, AccountTier.PAID) }
        coVerify(exactly = 1) { world.profileRepo.setAccountClass("google|ada", "REACT_APP", ADA, AccountClass.PAYGO, AccountTier.PAID) }
        assertNull(world.authCache.get("auth0|ada", AppConfig.CLIENT_REACT_APP))
        assertNull(world.authCache.get("google|ada", AppConfig.CLIENT_REACT_APP))
        runBlocking { world.profiles.accountOf(ADA) }
        coVerify(exactly = 2) { world.profileRepo.getAccount(ADA) }

        val entry = written.single()
        assertEquals(ADMIN_ID, entry.adminCustomerId)
        assertEquals("/api/v1/admin/customers", entry.route)
        assertEquals("PATCH", entry.method)
        assertEquals(ADA, entry.targetId)
        assertEquals("ok", entry.outcome)
    }

    @Test
    fun `a bad class or tier, an empty change or a missing id is refused before any write`() = testApplication {
        setUp()
        val cases = listOf(
            Triple(ADA, """{"accountClass":"GOLD"}""", "PAYGO_ACCOUNT_CLASS_INVALID"),
            Triple(ADA, """{"tier":"ANY"}""", "PAYGO_TIER_INVALID"),
            Triple(ADA, """{}""", "PAYGO_CHANGE_EMPTY"),
            Triple(null, """{"tier":"FREE"}""", "PAYGO_CUSTOMER_ID_INVALID"),
        )
        cases.forEach { (customerId, body, code) ->
            val response = change(customerId, body)
            assertEquals(HttpStatusCode.BadRequest, response.status, body)
            assertEquals(code, response.code(), body)
        }
        coVerify(exactly = 0) { world.profileRepo.setAccountClass(any(), any(), any(), any(), any()) }
        assertEquals(List(cases.size) { 400 }, written.map { it.status })
    }

    @Test
    fun `with PAYGO off the lookup still shows the stored class, and a change is 409 PAYGO_DISABLED with no read or write`() = testApplication {
        val off = AdminTestWorld()
        val offService = CustomerAccountAdminService(off.profileRepo, off.profiles)
        coEvery { off.profileRepo.findByEmail("Ada@Example.com") } returns listOf(CustomerEmailMatch(ADA, "REACT_APP", "ada-1a2b3c", null))
        coEvery { off.profileRepo.getProfileRows(ADA) } returns listOf(adaWeb.copy(accountClass = "PAYGO", tier = "FREE"))
        setUp(off, offService)

        val found = json.decodeFromString<AdminCustomerLookupResponse>(lookup("Ada@Example.com").bodyAsText()).customers.single()
        val response = change(ADA, """{"accountClass":"BYOK"}""")
        val unreadable = change(ADA, """{"accountClass":""")

        assertEquals("PAYGO" to "FREE", found.accountClass to found.tier)
        assertEquals(HttpStatusCode.Conflict to "PAYGO_DISABLED", response.status to response.code())
        assertEquals(HttpStatusCode.Conflict to "PAYGO_DISABLED", unreadable.status to unreadable.code())
        coVerify(exactly = 1) { off.profileRepo.getProfileRows(ADA) }
        coVerify(exactly = 0) { off.profileRepo.setAccountClass(any(), any(), any(), any(), any()) }
        val changes = written.filter { it.method == "PATCH" }
        assertEquals(listOf(409, 409), changes.map { it.status })
        assertEquals(listOf(ADA, ADA), changes.map { it.targetId })
    }

    @Test
    fun `an unknown customer is 404 with a code`() = testApplication {
        setUp()
        val response = change("CU000000000000", """{"accountClass":"BYOK"}""")
        assertEquals(HttpStatusCode.NotFound, response.status)
        assertEquals("PAYGO_CUSTOMER_NOT_FOUND", response.code())
        assertEquals("CU000000000000", written.single().targetId)
    }

    private companion object {
        const val ADA = "CUADA000000001"
    }

    @Test
    fun `an admin waives the vectors of a deletion job stuck on a gone cluster, audited, with the reason kept on the job (F-25)`() = testApplication {
        val purgeJobs = mockk<com.genflowly.repository.PurgeJobRepository>()
        val now = Instant.parse("2026-12-25T12:00:00Z")
        coEvery { purgeJobs.waiveVectors(any(), any(), any(), any(), any()) } returns false
        coEvery {
            purgeJobs.waiveVectors("ACCOUNT#$ADA", com.genflowly.service.PurgeEscalation.WAIVABLE, ADMIN_ID, "cluster deleted by its owner", now)
        } returns true
        setUp(service = CustomerAccountAdminService(world.profileRepo, world.profiles, purgeJobs = purgeJobs) { now })

        suspend fun waive(path: String, body: String, token: String = ADMIN_TOKEN, query: String = "") = client.post("/api/v1/admin/customers/$path/waive-vectors$query") {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody(body)
        }

        assertEquals(HttpStatusCode.OK, waive("$ADA/purge-jobs/ACCOUNT", """{"reason":"  cluster deleted by its owner "}""").status)
        val entry = written.single()
        assertEquals(listOf("POST", ADA, "ok"), listOf(entry.method, entry.targetId, entry.outcome))

        assertEquals(HttpStatusCode.Conflict to "ADMIN_PURGE_JOB_NOT_WAIVABLE", waive("$ADA/purge-jobs/CONVERSATION", """{"reason":"gone"}""", query = "?itemId=C1").let { it.status to it.code() })
        assertEquals(HttpStatusCode.Conflict to "ADMIN_PURGE_JOB_NOT_WAIVABLE", waive("$ADA/purge-jobs/TEST_RUN", """{"reason":"gone"}""").let { it.status to it.code() })
        assertEquals(HttpStatusCode.BadRequest to "ADMIN_PURGE_JOB_REASON_INVALID", waive("$ADA/purge-jobs/ACCOUNT", """{"reason":"  "}""").let { it.status to it.code() })
        assertEquals(HttpStatusCode.Forbidden, waive("$ADA/purge-jobs/ACCOUNT", """{"reason":"gone"}""", USER_TOKEN).status)
        coVerify(exactly = 1) { purgeJobs.waiveVectors("ACCOUNT#$ADA", any(), any(), any(), any()) }
        coVerify(exactly = 1) { purgeJobs.waiveVectors("CONVERSATION#$ADA#C1", any(), any(), any(), any()) }
    }
}
