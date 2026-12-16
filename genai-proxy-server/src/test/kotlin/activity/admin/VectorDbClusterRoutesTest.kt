package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.di.AppScope
import com.genflowly.models.SystemApiKeyListResponse
import com.genflowly.models.SystemApiKeyView
import com.genflowly.models.SystemKeyStatus
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.ZillizRestClient
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.SystemVendorApiKeysRepository
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.FakeSystemKeyTable
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.PlatformKeyPool
import com.genflowly.service.SystemApiKeyService
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.http.headersOf
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The Vector DB page's API: clusters go through the key routes with kind=VECTOR_DB, and neither the endpoint nor the token ever comes back. */
class VectorDbClusterRoutesTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val table = FakeSystemKeyTable()
    private val kms = mockk<KMSProvider> {
        coEvery { encrypt(any()) } answers { "cipher:" + firstArg<String>() }
        coEvery { decrypt(any()) } answers { firstArg<String>().removePrefix("cipher:") }
    }
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val pool = PlatformKeyPool(table.repository, kms, AppScope(), versions)
    private val endpoint = "https://in03-secretcluster.serverless.gcp-us-west1.cloud.zilliz.com"
    private val token = "zt-good-ROUTE-0123456789"
    private var clusterUp = true
    private val zilliz = ZillizRestClient(
        HttpClient(MockEngine { request ->
            when {
                !clusterUp -> respondError(HttpStatusCode.ServiceUnavailable)
                request.headers[HttpHeaders.Authorization] != "Bearer $token" -> respondError(HttpStatusCode.Unauthorized)
                else -> respond("""{"code":0,"data":["notes_m"]}""", HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
            }
        }) { followRedirects = false },
    )
    private val service = SystemApiKeyService(
        kms, table.repository, mockk<SystemVendorApiKeysRepository>(relaxed = true), pool, mockk<RetrievalServerClient>(), versions,
        zilliz = zilliz,
    )

    init {
        coEvery { versions.systemVersion(Resource.SYSTEM_KEYS) } returns 3
        runBlocking { pool.refresh() }
    }

    private fun ApplicationTestBuilder.setUp() {
        val world = AdminTestWorld(rateLimiter = AdminRateLimiter(6_000, 1_000))
        with(world) { installServerBasics() }
        routing {
            registerSystemVendorApiKeysRoutes(
                service, mockk<AIModelsService>(relaxed = true), mockk<ModelCatalogService>(relaxed = true), world.guard, versions
            )
        }
    }

    private suspend fun ApplicationTestBuilder.add(apiKey: String = token, at: String = endpoint, bearer: String = ADMIN_TOKEN) =
        client.post("/api/v1/admin/system-api-keys") {
            bearerAuth(bearer)
            contentType(ContentType.Application.Json)
            setBody("""{"kind":"VECTOR_DB","aiVendor":"zilliz","apiKey":"$apiKey","endpoint":"$at","tier":"FREE"}""")
        }

    private fun code(body: String) = Json.parseToJsonElement(body).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `an admin adds a cluster and sees only its hint, never the endpoint or token`() = testApplication {
        setUp()
        val response = add()
        assertEquals(HttpStatusCode.Created, response.status)
        val body = response.bodyAsText()
        assertFalse("secretcluster" in body, body)
        assertFalse(token in body, body)
        assertFalse("cipher" in body, body)
        val view = json.decodeFromString<SystemApiKeyView>(body)
        assertEquals("in03-s…cloud.zilliz.com", view.endpointHint)
        assertEquals(SystemKeyStatus.ACTIVE, view.status)

        val listed = client.get("/api/v1/admin/system-api-keys?kind=VECTOR_DB") { bearerAuth(ADMIN_TOKEN) }.bodyAsText()
        assertFalse("secretcluster" in listed, listed)
        assertFalse(token in listed, listed)
        val list = json.decodeFromString<SystemApiKeyListResponse>(listed)
        assertEquals(0L, list.kinds.single().vendors.single().keys.single().assignedCustomers)
    }

    @Test
    fun `refusals answer with codes and never echo the endpoint or token`() = testApplication {
        setUp()
        val badEndpoint = add(at = "https://10.0.0.5:19530")
        assertEquals(HttpStatusCode.BadRequest, badEndpoint.status)
        assertEquals("ADMIN_VECTOR_DB_ENDPOINT_INVALID", code(badEndpoint.bodyAsText()))

        val refused = add(apiKey = "zt-wrong-000000000")
        assertEquals(HttpStatusCode.BadRequest, refused.status)
        assertEquals("ADMIN_KEY_REJECTED", code(refused.bodyAsText()))
        assertFalse("zt-wrong" in refused.bodyAsText())
        assertFalse("secretcluster" in refused.bodyAsText())

        clusterUp = false
        val down = add()
        assertEquals(HttpStatusCode.ServiceUnavailable, down.status)
        assertEquals("ADMIN_KEY_VALIDATION_UNAVAILABLE", code(down.bodyAsText()))
        assertTrue(table.rows.isEmpty())
    }

    @Test
    fun `a customer who is not an admin can't add a cluster`() = testApplication {
        setUp()
        val response = add(bearer = USER_TOKEN)
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertTrue(table.rows.isEmpty())
    }
}
