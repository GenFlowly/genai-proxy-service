package com.genflowly.service

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.admin.respondJwtChallenge
import com.genflowly.config.AppConfig
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.repository.DeveloperApiKeyRepository
import com.genflowly.repository.UsageRollupRepository
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.authenticate
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.auth.jwt.jwt
import io.ktor.server.auth.principal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.security.MessageDigest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Developer API keys expire (UA-705): a new key carries expiresAt, a key past it is refused
 * with KEY_DEVELOPER_EXPIRED, a key from before expiry gets one at its first use, and the
 * key is never stored in a form that could be read back.
 */
class DeveloperApiKeyExpiryTest {

    private val now = Instant.parse("2026-12-25T10:00:00Z")
    private val clock = Clock.fixed(now, ZoneOffset.UTC)
    private val keys = mockk<DeveloperApiKeyRepository>(relaxed = true)
    private val appConfig = mockk<AppConfig>(relaxed = true).also { every { it.developerApiKeyTtlDays } returns 30 }
    private val service = DeveloperApiKeyService(keys, appConfig, AppScope(), mockk<UsageRollupRepository>(), clock)

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun hash(key: String) = MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun stored(key: String, expiresAt: String?) {
        coEvery { keys.getDeveloperApiKeyByHash(hash(key)) } returns buildMap {
            put("keyId", s("K1"))
            put("customerId", s("CU-1"))
            put("revoked", AttributeValue.builder().bool(false).build())
            expiresAt?.let { put("expiresAt", s(it)) }
        }
    }

    @Test
    fun `a new key expires after the configured days and is stored as its hash alone`() = runTest {
        val savedHash = slot<String>()
        val savedExpiry = slot<String>()
        coEvery { keys.saveDeveloperApiKey(capture(savedHash), any(), "CU-1", "CI", any(), capture(savedExpiry)) } returns Unit

        val created = service.createKey("CU-1", "CI")

        assertEquals("2027-01-24T10:00:00Z", created.expiresAt)
        assertEquals(created.expiresAt, savedExpiry.captured)
        assertEquals(hash(created.apiKey), savedHash.captured)
    }

    @Test
    fun `a key past its expiry is refused as expired, one before it is accepted`() = runTest {
        val expired = "gfy_" + "e".repeat(40)
        val live = "gfy_" + "l".repeat(40)
        stored(expired, "2026-12-25T10:00:00Z")
        stored(live, "2026-12-25T10:00:01Z")

        assertIs<DeveloperApiKeyCheck.Expired>(service.check(expired))
        assertNull(service.authenticate(expired))
        assertEquals(ApiKeyPrincipal("CU-1", "K1"), service.authenticate(live))
    }

    @Test
    fun `a key from before expiry keeps working and gets one at its first use, once`() = runTest {
        val legacy = "gfy_" + "o".repeat(40)
        stored(legacy, expiresAt = null)
        coEvery { keys.setExpiryIfAbsent(any(), any()) } returns true

        assertEquals(ApiKeyPrincipal("CU-1", "K1"), service.authenticate(legacy))
        assertEquals(ApiKeyPrincipal("CU-1", "K1"), service.authenticate(legacy))

        coVerify(timeout = 5_000, exactly = 1) { keys.setExpiryIfAbsent(hash(legacy), "2027-01-24T10:00:00Z") }
    }

    @Test
    fun `the list shows each key's expiry`() = runTest {
        coEvery { keys.queryDeveloperApiKeysByCustomer("CU-1") } returns listOf(
            mapOf("keyId" to s("K1"), "name" to s("CI"), "prefix" to s("gfy_K1"), "expiresAt" to s("2027-01-24T10:00:00Z")),
            mapOf("keyId" to s("K2"), "name" to s("Old"), "prefix" to s("gfy_K2")),
        )
        val listing = DeveloperApiKeyService(keys, appConfig, AppScope(), mockk(relaxed = true), clock).listKeys("CU-1")

        assertEquals(listOf("2027-01-24T10:00:00Z", null), listing.map { it.expiresAt })
    }

    @Test
    fun `an expired key on a route that takes keys is a 401 with its code, an unknown key a plain 401`() = testApplication {
        val expired = "gfy_" + "e".repeat(40)
        stored(expired, "2026-12-01T00:00:00Z")
        coEvery { keys.getDeveloperApiKeyByHash(hash("gfy_" + "u".repeat(40))) } returns null
        install(ContentNegotiation) { json() }
        install(Authentication) {
            jwt("auth0") {
                verifier(JWT.require(Algorithm.HMAC256("test-only-secret")).build())
                validate { JWTPrincipal(it.payload) }
                challenge { scheme, realm -> call.respondJwtChallenge(scheme, realm) }
            }
            bearer("apiKey") { authenticate { credential -> developerApiKeyPrincipal(service, credential.token) } }
        }
        routing {
            authenticate("auth0", "apiKey") {
                get("/api/v1/conversations") { call.respondText(call.principal<ApiKeyPrincipal>()?.customerId ?: "jwt") }
            }
        }

        val refused = client.get("/api/v1/conversations") { bearerAuth(expired) }
        assertEquals(HttpStatusCode.Unauthorized, refused.status)
        assertEquals("KEY_DEVELOPER_EXPIRED", Json.parseToJsonElement(refused.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)

        val unknown = client.get("/api/v1/conversations") { bearerAuth("gfy_" + "u".repeat(40)) }
        assertEquals(HttpStatusCode.Unauthorized, unknown.status)
        assertTrue("KEY_DEVELOPER_EXPIRED" !in unknown.bodyAsText())
    }
}
