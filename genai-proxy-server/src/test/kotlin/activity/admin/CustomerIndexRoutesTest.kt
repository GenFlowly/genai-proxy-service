package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_ID
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.models.AccountClass
import com.genflowly.models.CustomerAccount
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.models.IndexKind
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.models.api.CustomerIndexStatus
import com.genflowly.providers.IndexStatusClient
import com.genflowly.providers.IndexStatusUnavailableException
import com.genflowly.repository.AdminAuditLogRepository
import com.genflowly.service.AdminAuditService
import com.genflowly.service.CustomerIndexAdminService
import com.genflowly.service.IndexEvents
import com.genflowly.service.OlderItems
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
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
import io.mockk.every
import io.mockk.mockk
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** The index card of the admin panel: who may see it and start a reindex, for whom, and that both are audited. */
class CustomerIndexRoutesTest {
    private val world = AdminTestWorld()
    private val written = mutableListOf<AdminAuditEntry>()
    private val auditRepo = mockk<AdminAuditLogRepository> { coEvery { put(any(), any()) } answers { written += firstArg<AdminAuditEntry>() } }
    private val audit = AdminAuditService(auditRepo, CoroutineScope(Dispatchers.Unconfined)) { NOW }
    private val counts = CustomerIndexStatus("2026-12-29T09:59:00Z", mapOf("memory" to CustomerIndexStatus.Kind("sync", 2, 0, 0, 0)))
    private val status = mockk<IndexStatusClient> { coEvery { of(any()) } returns counts }
    private val asked = mutableListOf<IndexEvent>()
    private val index = mockk<IndexEvents> {
        every { on } returns true
        every { now() } returns NOW
        coEvery { requestWith(any(), any()) } answers { asked += firstArg<IndexEvent>(); true }
    }

    private val olderItems = mockk<OlderItems> { coEvery { undecided(any()) } returns false }

    init {
        coEvery { world.profileRepo.getAccount(any()) } returns null
        coEvery { world.profileRepo.getAccount(ADA) } returns CustomerAccount(AccountClass.BYOK, null)
        every { world.profileRepo.reindexNoted(any(), any(), any()) } returns mockk()
    }

    private fun ApplicationTestBuilder.setUp(status: IndexStatusClient? = this@CustomerIndexRoutesTest.status) {
        with(world) { installServerBasics() }
        val service = CustomerIndexAdminService(world.profileRepo, index, olderItems, status)
        routing { registerCustomerIndexRoutes(service, AdminGuard(world.profiles, world.appConfig, audit = audit)) }
    }

    private suspend fun ApplicationTestBuilder.look(customer: String = ADA, token: String? = ADMIN_TOKEN) =
        client.get("/api/v1/admin/customers/$customer/index") { token?.let { bearerAuth(it) } }

    private suspend fun ApplicationTestBuilder.reindex(body: String = "{}", customer: String = ADA, token: String? = ADMIN_TOKEN) =
        client.post("/api/v1/admin/customers/$customer/index/reindex") {
            token?.let { bearerAuth(it) }
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.counts(): CustomerIndexStatus? =
        json()["status"]?.let { Json.decodeFromJsonElement(CustomerIndexStatus.serializer(), it) }
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    @Test
    fun `an admin sees what the index says of this customer`() = testApplication {
        setUp()
        val response = look()
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("no-store", response.headers[HttpHeaders.CacheControl])
        assertEquals(counts, response.counts())
        coVerify(exactly = 1) { status.of(ADA) }
        coVerify(exactly = 1) { status.of(any()) }
    }

    @Test
    fun `a stage without an index says so, and reindexes nothing`() = testApplication {
        every { index.on } returns false
        setUp()
        val answer = look().json()
        assertEquals("false", answer["setUp"]?.jsonPrimitive?.content)
        assertEquals(JsonNull, answer["status"] ?: JsonNull)

        val refused = reindex()
        assertEquals(HttpStatusCode.Conflict to "ADMIN_INDEX_NOT_IN_USE", refused.status to refused.code())
        assertEquals(emptyList(), asked)
    }

    @Test
    fun `an index that can't answer is a 503 with a code`() = testApplication {
        setUp()
        coEvery { status.of(ADA) } throws IndexStatusUnavailableException()
        val response = look()
        assertEquals(HttpStatusCode.ServiceUnavailable to "ADMIN_INDEX_STATUS_UNAVAILABLE", response.status to response.code())
    }

    @Test
    fun `without the function that knows the state only the state is missing`() = testApplication {
        setUp(status = null)
        val response = look()
        assertEquals(HttpStatusCode.ServiceUnavailable to "ADMIN_INDEX_STATUS_UNAVAILABLE", response.status to response.code())
        assertEquals(HttpStatusCode.Accepted, reindex().status)
    }

    @Test
    fun `items of another model's family are embedded again on nobody's word but the customer's`() = testApplication {
        setUp()
        assertEquals("false", look().json()["olderItemsUndecided"]?.jsonPrimitive?.content)
        coEvery { olderItems.undecided(ADA) } returns true
        assertEquals("true", look().json()["olderItemsUndecided"]?.jsonPrimitive?.content)
        for (body in listOf("{}", """{"kind": "memory"}""")) {
            val refused = reindex(body)
            assertEquals(HttpStatusCode.Conflict to "ADMIN_REINDEX_OLDER_ITEMS_UNDECIDED", refused.status to refused.code())
        }
        assertEquals(emptyList(), asked)
    }

    @Test
    fun `a reindex is for the customer in the path, all kinds or one`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Accepted, reindex().status)
        assertEquals(HttpStatusCode.Accepted, reindex("""{"kind": "memory"}""").status)
        assertEquals(
            listOf(IndexEvent(IndexEventType.REINDEX, ADA, occurredAt = NOW), IndexEvent(IndexEventType.REINDEX, ADA, IndexKind.MEMORY, occurredAt = NOW)),
            asked,
        )
        reindex("""{"customerId": "$BEN", "targetCustomerId": "$BEN"}""")
        assertFalse(asked.any { it.customerId != ADA }, "a customer named in the body changes nothing")
    }

    @Test
    fun `a second one that would overlap, an unknown kind and an unknown customer are refused`() = testApplication {
        setUp()
        val unknownKind = reindex("""{"kind": "note"}""")
        assertEquals(HttpStatusCode.BadRequest to "ADMIN_INDEX_KIND_UNKNOWN", unknownKind.status to unknownKind.code())
        for (response in listOf(reindex(customer = BEN), look(customer = BEN)))
            assertEquals(HttpStatusCode.NotFound to "PAYGO_CUSTOMER_NOT_FOUND", response.status to response.code())
        assertEquals(emptyList(), asked)
        coVerify(exactly = 0) { status.of(any()) }

        coEvery { index.requestWith(any(), any()) } returns false
        val tooSoon = reindex()
        assertEquals(HttpStatusCode.Conflict to "ADMIN_REINDEX_TOO_SOON", tooSoon.status to tooSoon.code())
    }

    @Test
    fun `both are audited with the customer as the target, refused ones too`() = testApplication {
        setUp()
        look(); reindex(); reindex(customer = BEN)
        assertEquals(
            listOf(
                listOf("GET", "/api/v1/admin/customers/{targetCustomerId}/index", ADA, "ok"),
                listOf("POST", "/api/v1/admin/customers/{targetCustomerId}/index/reindex", ADA, "ok"),
                listOf("POST", "/api/v1/admin/customers/{targetCustomerId}/index/reindex", BEN, "PAYGO_CUSTOMER_NOT_FOUND"),
            ),
            written.map { listOf(it.method, it.route, it.targetId, it.outcome) },
        )
        assertEquals(setOf(ADMIN_ID), written.map { it.adminCustomerId }.toSet())
    }

    @Test
    fun `nobody but an admin sees or starts anything, for their own account either`() = testApplication {
        setUp()
        for ((token, expected) in listOf(null to HttpStatusCode.Unauthorized, "forged" to HttpStatusCode.Unauthorized, USER_TOKEN to HttpStatusCode.Forbidden))
            for (customer in listOf(ADA, AdminTestWorld.USER_ID))
                assertEquals(listOf(expected, expected), listOf(look(customer, token).status, reindex("{}", customer, token).status), "$token $customer")
        assertEquals(emptyList(), asked)
        coVerify(exactly = 0) { status.of(any()) }
    }

    private companion object {
        const val ADA = "CU0123456789AB"
        const val BEN = "CUBA9876543210"
        val NOW: Instant = Instant.parse("2026-12-29T10:00:00Z")
    }
}
