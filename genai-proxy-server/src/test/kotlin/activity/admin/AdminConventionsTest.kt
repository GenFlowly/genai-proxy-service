package com.genflowly.activity.admin

import com.genflowly.models.SystemApiKeyListResponse
import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.GetRequestAgentMapResponse
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ReportReason
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.UsageRateCardRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.ContentReportService
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.RequestAgentMapAdminService
import com.genflowly.service.SystemApiKeyService
import com.genflowly.service.VendorAllowlist
import com.genflowly.service.VendorAllowlistService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.Select
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The admin API's conventions: list ETags from the System cache versions
 * with 304 before any table read, opaque page tokens, message codes on
 * every error and an X-Request-Id on every response.
 */
class AdminConventionsTest {

    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val systemKeys = mockk<SystemApiKeyService>(relaxed = true)
    private val allowlist = mockk<VendorAllowlistService>(relaxed = true)
    private val aiModels = mockk<AIModelsService>(relaxed = true)
    private val rateCard = mockk<UsageRateCardRepository>(relaxed = true)
    private val requestAgents = mockk<RequestAgentMapAdminService>(relaxed = true)
    private val reportsDb = mockk<DynamoDbClient>()
    private val reports = ContentReportService(
        ContentReportRepository(reportsDb), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
    )

    init {
        coEvery { versions.systemVersion(any()) } returns 7
        coEvery { systemKeys.listKeys(any()) } returns SystemApiKeyListResponse(emptyList())
        every { systemKeys.usageWindow() } returns 29_000_000L
        coEvery { aiModels.getProviderCatalog() } returns ProviderCatalogResponse(providers = emptyList())
        coEvery { allowlist.fresh() } returns VendorAllowlist.OPEN
        coEvery { requestAgents.listMapEntries() } returns GetRequestAgentMapResponse(entries = emptyList())
        every { reportsDb.queryPaginator(any<QueryRequest>()) } answers { QueryIterable(reportsDb, firstArg()) }
    }

    private fun ApplicationTestBuilder.setUp(world: AdminTestWorld = AdminTestWorld(rateLimiter = AdminRateLimiter(6_000, 1_000))) {
        with(world) { installServerBasics() }
        routing {
            registerSystemVendorApiKeysRoutes(systemKeys, aiModels, mockk<ModelCatalogService>(relaxed = true), world.guard, versions)
            registerVendorAllowlistRoutes(allowlist, aiModels, mockk<ModelCatalogService>(relaxed = true), world.guard, versions)
            registerUsageRateCardRoutes(rateCard, world.guard, versions)
            registerRequestAgentMapRoutes(requestAgents, world.guard, versions)
            registerContentReportsAdminRoutes(reports, world.guard, versions)
        }
    }

    private suspend fun ApplicationTestBuilder.read(path: String, ifNoneMatch: String? = null): HttpResponse =
        client.get(path) {
            bearerAuth(ADMIN_TOKEN)
            ifNoneMatch?.let { header(HttpHeaders.IfNoneMatch, it) }
        }

    @Test
    fun `a list carries its resource version as the ETag, and a matching If-None-Match is 304 without reading the table`() = testApplication {
        setUp()
        val first = read("/api/v1/admin/system-api-keys")
        assertEquals(HttpStatusCode.OK, first.status)
        assertEquals("\"SYSTEM_KEYS:7.29000000\"", first.headers[HttpHeaders.ETag])
        assertEquals("no-store", first.headers[HttpHeaders.CacheControl])

        val again = read("/api/v1/admin/system-api-keys", ifNoneMatch = "\"SYSTEM_KEYS:7.29000000\"")
        assertEquals(HttpStatusCode.NotModified, again.status)
        assertEquals("", again.bodyAsText())
        assertEquals("\"SYSTEM_KEYS:7.29000000\"", again.headers[HttpHeaders.ETag])
        coVerify(exactly = 1) { systemKeys.listKeys(any()) }

        coEvery { versions.systemVersion(Resource.SYSTEM_KEYS) } returns 8
        val changed = read("/api/v1/admin/system-api-keys", ifNoneMatch = "\"SYSTEM_KEYS:7.29000000\"")
        assertEquals(HttpStatusCode.OK, changed.status)
        assertEquals("\"SYSTEM_KEYS:8.29000000\"", changed.headers[HttpHeaders.ETag])
        coVerify(exactly = 2) { systemKeys.listKeys(any()) }

        every { systemKeys.usageWindow() } returns 29_000_001L
        val nextWindow = read("/api/v1/admin/system-api-keys", ifNoneMatch = "\"SYSTEM_KEYS:8.29000000\"")
        assertEquals(HttpStatusCode.OK, nextWindow.status)
        assertEquals("\"SYSTEM_KEYS:8.29000001\"", nextWindow.headers[HttpHeaders.ETag])
    }

    @Test
    fun `every admin list is versioned by its own resource`() = testApplication {
        setUp()
        every { reportsDb.query(any<QueryRequest>()) } returns QueryResponse.builder().items(emptyList()).count(0).build()
        mapOf(
            "/api/v1/admin/system-api-keys" to "SYSTEM_KEYS:7.29000000",
            "/api/v1/admin/vendor-allowlist" to "VENDOR_ALLOWLIST:7",
            "/api/v1/admin/usage-rate-card" to "RATE_CARD:7",
            "/api/v1/admin/request-agent-map" to "REQUEST_AGENTS:7",
            "/api/v1/admin/reports" to "REPORTS:7",
        ).forEach { (path, tag) ->
            val response = read(path)
            assertEquals(HttpStatusCode.OK, response.status, path)
            assertEquals("\"$tag\"", response.headers[HttpHeaders.ETag], path)
            assertEquals(HttpStatusCode.NotModified, read(path, ifNoneMatch = "W/\"$tag\", \"other\"").status, path)
        }
    }

    @Test
    fun `without a readable version the list is served without an ETag`() = testApplication {
        setUp()
        coEvery { versions.systemVersion(Resource.SYSTEM_KEYS) } returns null
        val response = read("/api/v1/admin/system-api-keys", ifNoneMatch = "\"SYSTEM_KEYS:7\"")
        assertEquals(HttpStatusCode.OK, response.status)
        assertNull(response.headers[HttpHeaders.ETag])
    }

    @Test
    fun `a rate-card change bumps the rate card's version`() = testApplication {
        setUp()
        client.put("/api/v1/admin/usage-rate-card") {
            bearerAuth(ADMIN_TOKEN)
            contentType(ContentType.Application.Json)
            setBody("""{"category":"web_search","rateKey":"basic","usdRate":0.008}""")
        }
        coVerify(exactly = 1) { versions.bumpSystem(Resource.RATE_CARD) }
    }

    @Test
    fun `reports page through three pages with an opaque token, and a forged token is a 400 with a code`() = testApplication {
        setUp()
        val all = (1..5).map { report("E$it", "2026-12-0${it}T00:00:00Z") }.reversed()
        every { reportsDb.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            if (request.select() == Select.COUNT) return@answers QueryResponse.builder().count(5).build()
            val start = request.exclusiveStartKey()?.get("entityId")?.s()
            val from = if (start == null) 0 else all.indexOfFirst { it.getValue("entityId").s() == start } + 1
            val slice = all.drop(from).take(request.limit())
            QueryResponse.builder().items(slice).apply {
                if (from + slice.size < all.size) lastEvaluatedKey(slice.last().filterKeys { it in KEY_ATTRIBUTES })
            }.build()
        }

        val seen = mutableListOf<String>()
        var cursor: String? = null
        var pages = 0
        do {
            val response = read("/api/v1/admin/reports?status=OPEN&limit=2" + (cursor?.let { "&cursor=$it" } ?: ""))
            assertEquals(HttpStatusCode.OK, response.status)
            val body = Json.parseToJsonElement(response.bodyAsText()).jsonObject
            seen += body.getValue("reports").let { Json.decodeFromJsonElement(kotlinx.serialization.builtins.ListSerializer(ContentReportResponse.serializer()), it) }.map { it.entityId }
            cursor = body["nextCursor"]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonPrimitive?.content
            pages++
        } while (cursor != null)

        assertEquals(3, pages)
        assertEquals(listOf("E5", "E4", "E3", "E2", "E1"), seen)

        val forged = read("/api/v1/admin/reports?status=RESOLVED&cursor=" + firstCursorFor("OPEN"))
        assertEquals(HttpStatusCode.BadRequest, forged.status)
        assertTrue(forged.bodyAsText().contains("\"code\":\"REPORT_INVALID_CURSOR\""), forged.bodyAsText())
    }

    @Test
    fun `an unexpected failure is a 500 with a code and no exception text`() = testApplication {
        setUp()
        coEvery { systemKeys.listKeys(any()) } throws IllegalStateException("table SystemVendorApiKeys is gone")

        val response = read("/api/v1/admin/system-api-keys")

        assertEquals(HttpStatusCode.InternalServerError, response.status)
        val body = response.bodyAsText()
        assertTrue(body.contains("\"code\":\"INTERNAL_ERROR\""), body)
        assertFalse("SystemVendorApiKeys" in body, body)
    }

    @Test
    fun `every response carries X-Request-Id, the caller's own when it is a short token`() = testApplication {
        var now = 0L
        setUp(AdminTestWorld(rateLimiter = AdminRateLimiter(perMinute = 60, burst = 1, nanoTime = { now })))
        suspend fun call(token: String?, requestId: String?, ifNoneMatch: String? = null) = client.get("/api/v1/admin/system-api-keys") {
            token?.let { bearerAuth(it) }
            requestId?.let { header(HttpHeaders.XRequestId, it) }
            ifNoneMatch?.let { header(HttpHeaders.IfNoneMatch, it) }
        }

        val responses = listOf(
            call(ADMIN_TOKEN, "panel-req-1") to "panel-req-1",
            call(ADMIN_TOKEN, "panel-req-2") to "panel-req-2",
            call(USER_TOKEN, "panel-req-3") to "panel-req-3",
            call(null, "panel-req-4") to "panel-req-4",
        )
        now += 2_000_000_000L
        val notModified = call(ADMIN_TOKEN, "panel-req-5", ifNoneMatch = "\"SYSTEM_KEYS:7.29000000\"")
        val spaced = call(USER_TOKEN, "bad id {\"x\":1}")
        val huge = call(USER_TOKEN, "a".repeat(2_000))

        assertEquals(
            listOf(HttpStatusCode.OK, HttpStatusCode.TooManyRequests, HttpStatusCode.Forbidden, HttpStatusCode.Unauthorized),
            responses.map { it.first.status }
        )
        responses.forEach { (response, id) -> assertEquals(id, response.headers[HttpHeaders.XRequestId]) }
        assertEquals(HttpStatusCode.NotModified, notModified.status)
        assertEquals("panel-req-5", notModified.headers[HttpHeaders.XRequestId])
        listOf(spaced, huge).forEach { response ->
            val generated = assertNotNull(response.headers[HttpHeaders.XRequestId])
            assertTrue(Regex("[0-9a-f]{16}").matches(generated), generated)
        }
    }

    private fun firstCursorFor(status: String): String =
        com.genflowly.utils.PageCursor.encode(
            mapOf("entityId" to s("E5"), "reporterCustomerId" to s("CU-R"), "status" to s(status), "createdAt" to s("x"))
        )!!

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()

    private fun report(entityId: String, createdAt: String) = mapOf(
        "entityId" to s(entityId),
        "reporterCustomerId" to s("CU-R"),
        "entityType" to s(ReportedEntityType.CONVERSATION.name),
        "reason" to s(ReportReason.SPAM.name),
        "contentSnapshot" to s("text"),
        "status" to s(ReportStatus.OPEN.name),
        "createdAt" to s(createdAt),
    )

    private companion object {
        val KEY_ATTRIBUTES = setOf("entityId", "reporterCustomerId", "status", "createdAt")
    }
}
