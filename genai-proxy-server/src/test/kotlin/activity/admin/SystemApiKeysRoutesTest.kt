package com.genflowly.activity.admin

import com.genflowly.activity.admin.AdminTestWorld.Companion.ADMIN_TOKEN
import com.genflowly.activity.admin.AdminTestWorld.Companion.USER_TOKEN
import com.genflowly.di.AppScope
import com.genflowly.models.SystemApiKeyListResponse
import com.genflowly.models.SystemApiKeyView
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.ValidateSystemApiKeyResponse
import com.genflowly.models.api.EmbeddingProviderCatalogResponse
import com.genflowly.models.api.EmbeddingProviderInfo
import com.genflowly.models.api.EmbeddingProviderModelInfo
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.ProviderModelInfo
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.service.AIModelsService
import com.genflowly.service.CacheVersionService
import com.genflowly.service.FakeSystemKeyTable
import com.genflowly.service.ModelCatalogService
import com.genflowly.service.PlatformKeyPool
import com.genflowly.service.SystemApiKeyService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.header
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
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The platform key admin API end to end over a fake table: who may call
 * it, what each route answers, and that the key never comes back.
 */
class SystemApiKeysRoutesTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val table = FakeSystemKeyTable()
    private val kms = mockk<KMSProvider> {
        coEvery { encrypt(any()) } answers { "cipher:" + firstArg<String>() }
        coEvery { decrypt(any()) } answers { firstArg<String>().removePrefix("cipher:") }
    }
    private val retrieval = mockk<RetrievalServerClient>()
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val pool = PlatformKeyPool(table.repository, kms, AppScope(), versions)
    private val service = SystemApiKeyService(kms, table.repository, pool, retrieval, versions)
    private val goodKey = "sk-good-ROUTE-0123456789"

    init {
        coEvery { versions.systemVersion(Resource.SYSTEM_KEYS) } returns 3
        // The retrieval server reads the row by id (UA-507); the fake decides from the stored ciphertext.
        coEvery { retrieval.validateStoredKey(any(), any(), any(), any(), any()) } answers {
            val key = table.rows.getValue(arg<String?>(4)!!).encryptedKey.removePrefix("cipher:")
            when {
                key.startsWith("sk-good") -> KeyValidationResult(valid = true)
                key.startsWith("sk-down") -> KeyValidationResult(valid = false, error = "down", unavailable = true)
                else -> KeyValidationResult(valid = false, error = "invalid x-api-key ${key.take(6)}***${key.takeLast(4)} ($key)")
            }
        }
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(
            listOf(ProviderInfo("openai", "OpenAI", true, listOf(ProviderModelInfo("gpt-5-mini", true))))
        )
        coEvery { retrieval.getEmbeddingProviderCatalog() } returns EmbeddingProviderCatalogResponse(
            listOf(EmbeddingProviderInfo("voyage", listOf(EmbeddingProviderModelInfo("voyage-4-large"))))
        )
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

    private suspend fun ApplicationTestBuilder.send(
        method: String,
        path: String,
        body: String? = null,
        token: String = ADMIN_TOKEN,
        ifNoneMatch: String? = null,
    ): HttpResponse {
        val build: io.ktor.client.request.HttpRequestBuilder.() -> Unit = {
            bearerAuth(token)
            ifNoneMatch?.let { header(HttpHeaders.IfNoneMatch, it) }
            body?.let {
                contentType(ContentType.Application.Json)
                setBody(it)
            }
        }
        return when (method) {
            "GET" -> client.get(path, build)
            "PATCH" -> client.patch(path, build)
            "DELETE" -> client.delete(path, build)
            else -> client.post(path, build)
        }
    }

    private suspend fun ApplicationTestBuilder.create(
        vendor: String = "openai",
        apiKey: String = goodKey,
        kind: String = "LLM",
        extra: String = "",
    ) = send("POST", "/api/v1/admin/system-api-keys", """{"kind":"$kind","aiVendor":"$vendor","apiKey":"$apiKey","tier":"FREE"$extra}""")

    private suspend fun HttpResponse.code(): String? =
        Json.parseToJsonElement(bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `an admin adds a key and gets the row back without the key`() = testApplication {
        setUp()
        val response = create(extra = ""","lockedModel":"gpt-5-mini","label":"main"""")

        assertEquals(HttpStatusCode.Created, response.status)
        val body = response.bodyAsText()
        assertFalse(goodKey in body, body)
        assertFalse("cipher" in body, body)
        val view = json.decodeFromString<SystemApiKeyView>(body)
        assertEquals("6789", view.keyLast4)
        assertEquals("main", view.label)
        assertEquals("gpt-5-mini", view.lockedModel)
        assertEquals(SystemKeyStatus.ACTIVE, view.status)
        coVerify { versions.bumpSystem(Resource.SYSTEM_KEYS) }
    }

    @Test
    fun `a customer who is not an admin can't list, add, change or validate keys`() = testApplication {
        setUp()
        listOf(
            send("GET", "/api/v1/admin/system-api-keys", token = USER_TOKEN),
            send("POST", "/api/v1/admin/system-api-keys", """{"kind":"LLM","aiVendor":"openai","apiKey":"$goodKey"}""", token = USER_TOKEN),
            send("PATCH", "/api/v1/admin/system-api-keys/SAK000000000001", """{"label":"x"}""", token = USER_TOKEN),
            send("POST", "/api/v1/admin/system-api-keys/SAK000000000001/validate", token = USER_TOKEN),
        ).forEach { response ->
            assertEquals(HttpStatusCode.Forbidden, response.status)
            assertEquals("ADMIN_ACCESS_REQUIRED", response.code())
        }
        assertTrue(table.rows.isEmpty())
        coVerify(exactly = 0) { retrieval.validateStoredKey(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `refusals answer with codes and store nothing`() = testApplication {
        setUp()
        val cases = listOf(
            create(vendor = "acme") to "ADMIN_AI_VENDOR_UNKNOWN",
            create(kind = "VECTOR_DB") to "UNSUPPORTED_KIND",
            create(kind = "TOASTER") to "ADMIN_KEY_KIND_UNKNOWN",
            create(extra = ""","lockedModel":"gpt-9"""") to "ADMIN_KEY_MODEL_UNKNOWN",
            create(kind = "EMBEDDING", vendor = "voyage", extra = ""","lockedModel":"voyage-0"""") to "ADMIN_KEY_MODEL_UNKNOWN",
            create(apiKey = "sk-bad-aaaaaaaaaa") to "ADMIN_KEY_REJECTED",
        )
        cases.forEach { (response, code) ->
            assertEquals(HttpStatusCode.BadRequest, response.status, code)
            assertEquals(code, response.code())
        }
        val rejected = create(apiKey = "sk-bad-aaaaaaaaaa")
        val body = rejected.bodyAsText()
        "sk-bad-aaaaaaaaaa".windowed(4).forEach { assertFalse(it in body, body) }
        assertTrue("\"detail\":\"invalid x-api-key [redacted] ([redacted])\"" in body, body)

        val down = create(apiKey = "sk-down-aaaaaaaaa")
        assertEquals(HttpStatusCode.ServiceUnavailable, down.status)
        assertEquals("ADMIN_KEY_VALIDATION_UNAVAILABLE", down.code())
        assertTrue(table.rows.isEmpty())
    }

    @Test
    fun `the list groups keys by kind and vendor and answers 304 on repeat`() = testApplication {
        setUp()
        create()
        create(kind = "EMBEDDING", vendor = "voyage")

        val first = send("GET", "/api/v1/admin/system-api-keys")
        assertEquals(HttpStatusCode.OK, first.status)
        val etag = first.headers[HttpHeaders.ETag]!!
        val list = json.decodeFromString<SystemApiKeyListResponse>(first.bodyAsText())
        assertEquals(SystemKeyKind.entries, list.kinds.map { it.kind })
        assertEquals(listOf("openai"), list.kinds[0].vendors.map { it.aiVendor })
        assertEquals(listOf("voyage"), list.kinds[1].vendors.map { it.aiVendor })
        assertFalse("apiKeyStatuses" in first.bodyAsText())
        assertFalse(goodKey in first.bodyAsText())

        assertEquals(HttpStatusCode.NotModified, send("GET", "/api/v1/admin/system-api-keys", ifNoneMatch = etag).status)

        val embeddings = json.decodeFromString<SystemApiKeyListResponse>(send("GET", "/api/v1/admin/system-api-keys?kind=embedding").bodyAsText())
        assertEquals(listOf(SystemKeyKind.EMBEDDING), embeddings.kinds.map { it.kind })

        val unknown = send("GET", "/api/v1/admin/system-api-keys?kind=toaster")
        assertEquals(HttpStatusCode.BadRequest, unknown.status)
        assertEquals("ADMIN_KEY_KIND_UNKNOWN", unknown.code())
    }

    @Test
    fun `a patch parks a key, removes its lock with null, and refuses what it can't set`() = testApplication {
        setUp()
        val keyId = json.decodeFromString<SystemApiKeyView>(create(extra = ""","lockedModel":"gpt-5-mini"""").bodyAsText()).keyId

        val parked = send("PATCH", "/api/v1/admin/system-api-keys/$keyId", """{"status":"STANDBY","lockedModel":null,"tier":"PAID"}""")
        assertEquals(HttpStatusCode.OK, parked.status)
        val view = json.decodeFromString<SystemApiKeyView>(parked.bodyAsText())
        assertEquals(SystemKeyStatus.STANDBY, view.status)
        assertNull(view.lockedModel)

        assertEquals("ADMIN_KEY_STATUS_NOT_SETTABLE", send("PATCH", "/api/v1/admin/system-api-keys/$keyId", """{"status":"RETIRED"}""").code())
        assertEquals("ADMIN_KEY_PATCH_EMPTY", send("PATCH", "/api/v1/admin/system-api-keys/$keyId", "{}").code())
        assertEquals("INVALID_REQUEST_FORMAT", send("PATCH", "/api/v1/admin/system-api-keys/$keyId", """{"label":7}""").code())
        val missing = send("PATCH", "/api/v1/admin/system-api-keys/SAK0000000000ff", """{"label":"x"}""")
        assertEquals(HttpStatusCode.NotFound, missing.status)
        assertEquals("ADMIN_KEY_NOT_FOUND", missing.code())
    }

    @Test
    fun `validate reports the vendor's answer and flags a refused key`() = testApplication {
        setUp()
        val keyId = json.decodeFromString<SystemApiKeyView>(create().bodyAsText()).keyId
        val ok = send("POST", "/api/v1/admin/system-api-keys/$keyId/validate")
        assertEquals(HttpStatusCode.OK, ok.status)
        assertTrue(json.decodeFromString<ValidateSystemApiKeyResponse>(ok.bodyAsText()).valid)

        table.rows[keyId] = table.rows.getValue(keyId).copy(encryptedKey = "cipher:sk-revoked-aaaaaaaa")
        val refused = json.decodeFromString<ValidateSystemApiKeyResponse>(send("POST", "/api/v1/admin/system-api-keys/$keyId/validate").bodyAsText())
        assertFalse(refused.valid)
        assertEquals(SystemKeyStatus.INVALID, refused.key.status)
        assertFalse("sk-revoked" in (refused.detail ?: ""))
    }

    @Test
    fun `the old page's routes are gone`() = testApplication {
        setUp()
        val oldBody = send("POST", "/api/v1/admin/system-api-keys", """{"aiVendor":"OPENAI","apiKey":"$goodKey"}""")
        assertEquals(HttpStatusCode.BadRequest, oldBody.status)
        assertEquals("INVALID_REQUEST_FORMAT", oldBody.code())
        assertFalse(goodKey in oldBody.bodyAsText())

        val config = send("POST", "/api/v1/admin/system-api-keys/config", """{"aiVendor":"OPENAI","model":"gpt-5","priority":1}""")
        assertEquals(HttpStatusCode.NotFound, config.status)
        assertEquals(HttpStatusCode.NotFound, send("DELETE", "/api/v1/admin/system-api-keys/OPENAI").status)
        assertTrue(table.rows.isEmpty())
    }

    @Test
    fun `rotate returns the new key and the retiring one, and retire works without a body`() = testApplication {
        setUp()
        val keyId = json.decodeFromString<SystemApiKeyView>(create().bodyAsText()).keyId
        val newKey = "sk-good-NEXT-aaaaaaaa"

        val rotated = send("POST", "/api/v1/admin/system-api-keys/$keyId/rotate", """{"apiKey":"$newKey","graceDays":2}""")
        assertEquals(HttpStatusCode.Created, rotated.status)
        assertFalse(newKey in rotated.bodyAsText())
        val body = json.decodeFromString<com.genflowly.models.RotateSystemApiKeyResponse>(rotated.bodyAsText())
        assertEquals(SystemKeyStatus.RETIRING, body.previous.status)
        assertEquals(SystemKeyStatus.ACTIVE, body.key.status)

        val retired = send("POST", "/api/v1/admin/system-api-keys/$keyId/retire", """{"now":true}""")
        assertEquals(SystemKeyStatus.RETIRED, json.decodeFromString<SystemApiKeyView>(retired.bodyAsText()).status)
        val parked = send("POST", "/api/v1/admin/system-api-keys/${body.key.keyId}/retire")
        assertEquals(SystemKeyStatus.RETIRING, json.decodeFromString<SystemApiKeyView>(parked.bodyAsText()).status)

        val again = send("POST", "/api/v1/admin/system-api-keys/$keyId/rotate", """{"apiKey":"$newKey"}""")
        assertEquals(HttpStatusCode.Conflict, again.status)
        assertEquals("ADMIN_KEY_NOT_ROTATABLE", again.code())
        assertEquals("ADMIN_KEY_GRACE_DAYS_INVALID", send("POST", "/api/v1/admin/system-api-keys/$keyId/retire", """{"graceDays":-1}""").code())
        assertEquals(HttpStatusCode.Forbidden, send("POST", "/api/v1/admin/system-api-keys/$keyId/rotate", """{"apiKey":"$newKey"}""", token = USER_TOKEN).status)
    }

    @Test
    fun `a key's usage comes back per day, and a bad days value is refused`() = testApplication {
        setUp()
        val keyId = json.decodeFromString<SystemApiKeyView>(create().bodyAsText()).keyId

        val report = send("GET", "/api/v1/admin/system-api-keys/$keyId/usage?days=7")
        assertEquals(HttpStatusCode.OK, report.status)
        val body = json.decodeFromString<com.genflowly.models.SystemApiKeyUsageResponse>(report.bodyAsText())
        assertEquals(7, body.daily.size)
        assertEquals(30, json.decodeFromString<com.genflowly.models.SystemApiKeyUsageResponse>(
            send("GET", "/api/v1/admin/system-api-keys/$keyId/usage").bodyAsText()
        ).days)

        assertEquals("ADMIN_KEY_USAGE_DAYS_INVALID", send("GET", "/api/v1/admin/system-api-keys/$keyId/usage?days=x").code())
        assertEquals("ADMIN_KEY_USAGE_DAYS_INVALID", send("GET", "/api/v1/admin/system-api-keys/$keyId/usage?days=400").code())
        assertEquals("ADMIN_KEY_NOT_FOUND", send("GET", "/api/v1/admin/system-api-keys/SAK0000000000ff/usage").code())
        assertEquals(HttpStatusCode.Forbidden, send("GET", "/api/v1/admin/system-api-keys/$keyId/usage", token = USER_TOKEN).status)
    }

    @Test
    fun `the list's ETag follows the key version and the usage window`() = testApplication {
        setUp()
        val before = service.usageWindow()
        val etag = send("GET", "/api/v1/admin/system-api-keys").headers[HttpHeaders.ETag]!!
        val window = Regex("^\"SYSTEM_KEYS:3\\.(\\d+)\"$").find(etag)?.groupValues?.get(1)?.toLong()
        assertTrue(window != null && window in before..service.usageWindow(), etag)
    }
}
