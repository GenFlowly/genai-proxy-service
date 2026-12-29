package com.genflowly.activity

import com.genflowly.activity.customer.registerEmbeddingKeyRoutes
import com.genflowly.activity.customer.registerStoreApiKeyRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/**
 * A customer's own key refused by the vendor, or not checkable: the answer
 * carries only our code, never the vendor's words or any part of the key.
 */
class CustomerKeyRoutesTest {

    private val retrieval = mockk<RetrievalServerClient>()
    private val credentials = mockk<CustomerCredentialsRepository>(relaxed = true) {
        coEvery { deleteStagedApiKey(any(), any(), any()) } returns true
    }
    private val service = CustomerCredentialsService(
        mockk<KMSProvider>(relaxed = true), credentials, mockk(relaxed = true), mockk(relaxed = true), retrieval,
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true)
    )

    /** A made-up key, assembled here so the secret scanner sees no key literal. */
    private val key = "sk-proj-" + ('A'..'Z').joinToString("") + "e2e" + "WuIo"
    private val vendorRejection =
        "Incorrect API key provided: sk-proj-****${key.takeLast(4)}. You can find your API key at https://platform.openai.com/account/api-keys."

    /** The JSON body of a POST to [route] with [body], as a customer on an API key. */
    private fun post(route: String, body: String): Pair<HttpStatusCode, String> {
        var result: Pair<HttpStatusCode, String>? = null
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("apiKey") { authenticate { null } }
                bearer("auth0") { authenticate { ApiKeyPrincipal(CUSTOMER) } }
            }
            routing {
                registerStoreApiKeyRoutes(service, mockk<CustomerProfileService>())
                registerEmbeddingKeyRoutes(service, mockk<CustomerProfileService>())
            }
            val response = client.post(route) {
                bearerAuth("gfy_test")
                contentType(ContentType.Application.Json)
                setBody(body)
            }
            result = response.status to response.bodyAsText()
        }
        return result!!
    }

    private fun assertNoVendorText(body: String) {
        listOf("Incorrect", "platform.openai.com", "sk-", "WuIo", key.takeLast(8), "detail", "unavailable").forEach {
            assertFalse(it in body, "'$it' in $body")
        }
    }

    private fun status(body: String, field: String): JsonObject = Json.parseToJsonElement(body).jsonObject.getValue(field).jsonObject

    @Test
    fun `an LLM key the vendor rejects comes back as KEY_REJECTED with no vendor text and is not stored`() {
        coEvery { retrieval.validateStoredKey("openai", any(), "OPENAI", true, null) } returns KeyValidationResult(valid = false, error = vendorRejection)

        val (code, body) = post("/api/v1/store-api-key", """{"aiVendor":"OPENAI","apiKey":"$key"}""")

        assertEquals(HttpStatusCode.OK, code)
        val apiKeyStatus = status(body, "apiKeyStatus")
        assertEquals("KEY_REJECTED", apiKeyStatus["code"]?.jsonPrimitive?.content)
        assertEquals("false", apiKeyStatus["updateSuccessful"]?.jsonPrimitive?.content)
        assertNoVendorText(body)
        // Staged for the check, never promoted to the vendor's row.
        coVerify(exactly = 0) { credentials.promoteStagedApiKey(any(), any(), any()) }
        coVerify { credentials.deleteStagedApiKey(any(), "OPENAI", any()) }
    }

    @Test
    fun `an LLM key that can't be checked comes back as KEY_VALIDATION_UNAVAILABLE`() {
        coEvery { retrieval.validateStoredKey("openai", any(), "OPENAI", true, null) } returns
            KeyValidationResult(valid = false, error = "Key validation service unavailable", unavailable = true)

        val (_, body) = post("/api/v1/store-api-key", """{"aiVendor":"OPENAI","apiKey":"$key"}""")

        assertEquals("KEY_VALIDATION_UNAVAILABLE", status(body, "apiKeyStatus")["code"]?.jsonPrimitive?.content)
        assertNoVendorText(body)
    }

    @Test
    fun `an embedding key the vendor rejects comes back as KEY_REJECTED with no vendor text`() {
        coEvery { retrieval.validateStoredKey("voyage", any(), "VOYAGE", true, null) } returns KeyValidationResult(valid = false, error = vendorRejection)

        val (code, body) = post("/api/v1/store-embedding-key", """{"vendor":"VOYAGE","apiKey":"$key"}""")

        assertEquals(HttpStatusCode.OK, code)
        val keyStatus = status(body, "keyStatus")
        assertEquals("KEY_REJECTED", keyStatus["code"]?.jsonPrimitive?.content)
        assertEquals("false", keyStatus["updateSuccessful"]?.jsonPrimitive?.content)
        assertNoVendorText(body)
        coVerify(exactly = 0) { credentials.promoteStagedApiKey(any(), any(), any()) }
        coVerify { credentials.deleteStagedApiKey(any(), "VOYAGE", any()) }
    }

    private companion object {
        const val CUSTOMER = "CU-keys"
    }
}
