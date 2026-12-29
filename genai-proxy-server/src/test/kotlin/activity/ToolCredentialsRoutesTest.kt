package com.genflowly.activity

import com.genflowly.activity.customer.registerToolCredentialsRoutes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.SealedCredential
import com.genflowly.models.api.StoreToolCredentialsResponse
import com.genflowly.models.api.ToolCredentialStatus
import com.genflowly.providers.SealingKey
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** The sealing key route, and the store route's answers for a sealed key. */
class ToolCredentialsRoutesTest {

    private val service = mockk<CustomerCredentialsService> { coEvery { setOnFor(any(), any()) } returns "website" }
    private val sealed = SealedCredential(1, "key-1", "d3JhcA==", "aXY=", "Y3Q=")
    private val sealedBody = """{"toolType":"LINEAR","authType":"api_key","sealed":{"v":1,"keyId":"key-1","wrappedKey":"d3JhcA==","iv":"aXY=","ciphertext":"Y3Q="}}"""

    private fun call(get: Boolean, path: String, body: String = "", userAgent: String = "ktor-client"): Pair<HttpStatusCode, String> {
        var result: Pair<HttpStatusCode, String>? = null
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("apiKey") { authenticate { null } }
                bearer("auth0") { authenticate { ApiKeyPrincipal(CUSTOMER) } }
            }
            routing { registerToolCredentialsRoutes(service, mockk<CustomerProfileService>()) }
            val response = if (get) {
                client.get(path) { bearerAuth("gfy_test") }
            } else {
                client.post(path) {
                    bearerAuth("gfy_test")
                    header(HttpHeaders.UserAgent, userAgent)
                    contentType(ContentType.Application.Json)
                    setBody(body)
                }
            }
            result = response.status to response.bodyAsText()
        }
        return result!!
    }

    private fun field(body: String, name: String) = Json.parseToJsonElement(body).jsonObject[name]?.jsonPrimitive?.content

    @Test
    fun `the sealing key comes back as its id, algorithm and public key`() {
        coEvery { service.sealingKey() } returns SealingKey("arn:key", "RSAES_OAEP_SHA_256", "TUlJ")

        val (status, body) = call(get = true, path = "/api/v1/tool-credentials/sealing-key")

        assertEquals(HttpStatusCode.OK, status)
        assertEquals("arn:key", field(body, "keyId"))
        assertEquals("RSAES_OAEP_SHA_256", field(body, "algorithm"))
        assertEquals("TUlJ", field(body, "publicKey"))
        // The apps name the addresses a key is for only to a server that says it takes them (UA-810).
        assertEquals("true", field(body, "takesAddresses"))
        // So with the stored key it knew (UA-890): a server that doesn't know a field refuses the request.
        assertEquals("true", field(body, "takesKnownSavedAt"))
    }

    @Test
    fun `without a sealing key the route answers 503 KEY_SEALING_UNAVAILABLE`() {
        coEvery { service.sealingKey() } throws SealingUnavailableException()

        val (status, body) = call(get = true, path = "/api/v1/tool-credentials/sealing-key")

        assertEquals(HttpStatusCode.ServiceUnavailable, status)
        assertEquals("KEY_SEALING_UNAVAILABLE", field(body, "code"))
    }

    @Test
    fun `a sealed key reaches the service as it was sent`() {
        coEvery { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed) } returns
            StoreToolCredentialsResponse(ToolCredentialStatus(toolType = "LINEAR", authType = "api_key", connected = true))

        val (status, _) = call(get = false, path = "/api/v1/tool-credentials", body = sealedBody)

        assertEquals(HttpStatusCode.OK, status)
        coVerify { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed) }
    }

    @Test
    fun `the addresses a key is for reach the service as they were sent, and their refusal the app (UA-810)`() {
        val withAddresses = sealedBody.dropLast(1) + ",\"addresses\":[\"https://mcp.linear.app\"]}"
        coEvery { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed, listOf("https://mcp.linear.app")) } returns
            StoreToolCredentialsResponse(
                ToolCredentialStatus(toolType = "LINEAR", authType = "api_key", connected = true, addresses = listOf("https://mcp.linear.app")),
            )

        val (status, body) = call(get = false, path = "/api/v1/tool-credentials", body = withAddresses)

        assertEquals(HttpStatusCode.OK, status)
        val stored = Json.parseToJsonElement(body).jsonObject.getValue("toolCredentialStatus").jsonObject.getValue("addresses").jsonArray
        assertEquals(listOf("https://mcp.linear.app"), stored.map { it.jsonPrimitive.content })

        coEvery { service.storeToolCredentials(any(), any(), any(), any(), any(), any(), any()) } throws
            InvalidInputException(KeyMessage.KEY_ADDRESS_INVALID, mapOf("address" to "https://nas.local"))
        val (refused, why) = call(get = false, path = "/api/v1/tool-credentials", body = withAddresses)
        assertEquals(HttpStatusCode.BadRequest, refused)
        assertEquals("KEY_ADDRESS_INVALID", field(why, "code"))
        assertEquals("https://nas.local", Json.parseToJsonElement(why).jsonObject.getValue("params").jsonObject.getValue("address").jsonPrimitive.content)
    }

    @Test
    fun `the service hears which key the Mac app sends, and its refusal says nothing about the stored one (UA-810)`() {
        val stored = StoreToolCredentialsResponse(ToolCredentialStatus(toolType = "LINEAR", authType = "api_key", connected = true))
        coEvery { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed, null, fromMac = false) } returns stored
        coEvery { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed, null, fromMac = true) } throws
            InvalidInputException(KeyMessage.KEY_TYPE_ON_WEBSITE)

        for (other in listOf("Mozilla/5.0 (Macintosh) Chrome/143.0", "AI Wrapper/1.0.64 iOS")) {
            assertEquals(HttpStatusCode.OK, call(get = false, path = "/api/v1/tool-credentials", body = sealedBody, userAgent = other).first, other)
        }
        val mac = "GenflowlyDesktop/0.1.24 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
        for (userAgent in listOf(mac, "Mozilla/5.0 (Macintosh) Chrome/143.0 $mac")) {
            val (status, body) = call(get = false, path = "/api/v1/tool-credentials", body = sealedBody, userAgent = userAgent)
            assertEquals(HttpStatusCode.BadRequest, status)
            val answer = Json.parseToJsonElement(body).jsonObject.filterValues { it != JsonNull && it != JsonObject(emptyMap()) }
            assertEquals(
                mapOf("code" to "KEY_TYPE_ON_WEBSITE", "error" to KeyMessage.KEY_TYPE_ON_WEBSITE.english),
                answer.mapValues { it.value.jsonPrimitive.content },
            )
        }
    }

    @Test
    fun `the key the sender knew reaches the service as it was sent, and the answer names the new one (UA-890)`() {
        for (known in listOf("2026-12-28T09:15:02.123456Z", "none")) {
            coEvery { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed, null, knownSavedAt = known) } returns
                StoreToolCredentialsResponse(ToolCredentialStatus("LINEAR", "api_key", connected = true, savedAt = "2026-12-28T10:00:00Z"))

            val (status, body) = call(get = false, path = "/api/v1/tool-credentials", body = sealedBody.dropLast(1) + ",\"knownSavedAt\":\"$known\"}")

            assertEquals(HttpStatusCode.OK, status, known)
            val answer = Json.parseToJsonElement(body).jsonObject.getValue("toolCredentialStatus").jsonObject
            assertEquals("2026-12-28T10:00:00Z", answer.getValue("savedAt").jsonPrimitive.content)
        }
    }

    @Test
    fun `another stored key is a 409 with a code of its own, which says nothing about that key (UA-890)`() {
        coEvery { service.storeToolCredentials(CUSTOMER, "LINEAR", "api_key", null, null, sealed, null, knownSavedAt = "none") } throws
            ConflictException(KeyMessage.KEY_CHANGED_MEANWHILE, mapOf("name" to "LINEAR"))

        val (status, body) = call(get = false, path = "/api/v1/tool-credentials", body = sealedBody.dropLast(1) + ",\"knownSavedAt\":\"none\"}")

        assertEquals(HttpStatusCode.Conflict, status)
        val answer = Json.parseToJsonElement(body).jsonObject.filterValues { it != JsonNull }
        assertEquals(setOf("code", "error", "params"), answer.keys)
        assertEquals("KEY_CHANGED_MEANWHILE", field(body, "code"))
        assertEquals(mapOf("name" to "LINEAR"), answer.getValue("params").jsonObject.mapValues { it.value.jsonPrimitive.content })
    }

    @Test
    fun `a refused sealed key answers 400, 409 or 503 with its code`() {
        val answers = listOf(
            InvalidInputException(KeyMessage.KEY_SEALED_INVALID, mapOf("field" to "iv")) to HttpStatusCode.BadRequest,
            ConflictException(KeyMessage.KEY_SEALING_KEY_CHANGED) to HttpStatusCode.Conflict,
            SealingUnavailableException() to HttpStatusCode.ServiceUnavailable,
        )
        for ((failure, expected) in answers) {
            coEvery { service.storeToolCredentials(any(), any(), any(), any(), any(), any()) } throws failure

            val (status, body) = call(get = false, path = "/api/v1/tool-credentials", body = sealedBody)

            assertEquals(expected, status)
            assertEquals((failure as com.genflowly.messages.HasServerMessage).serverMessage.name, field(body, "code"))
        }
    }

    private companion object {
        const val CUSTOMER = "CU-tools"
    }
}
