package com.genflowly.service

import com.genflowly.activity.customer.registerEmbeddingKeyRoutes
import com.genflowly.activity.customer.registerStoreApiKeyRoutes
import com.genflowly.activity.customer.registerStoreVectorDBConfigRoutes
import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.EmbeddingVendor
import com.genflowly.observability.Metrics
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.KeySave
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
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * UA-635 / UA-593: every LLM, embedding or vector-DB key that reaches the proxy in plaintext is
 * counted by kind, and with REFUSE_PLAINTEXT_VENDOR_KEYS on it is refused with
 * KEY_PLAINTEXT_REFUSED before anything is encrypted or stored; the three routes answer 400.
 * Sealed values with the flag on are covered in SealedVendorKeysTest.
 */
class PlaintextVendorKeysTest {

    private val kms = mockk<KMSProvider>()
    private val repository = mockk<CustomerCredentialsRepository>(relaxed = true)
    private val retrieval = mockk<RetrievalServerClient>()
    private val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT).also { Metrics.init(it, service = "test-svc") }
    private val secret = "sk-not-a-real-key-" + "y".repeat(16)

    init {
        coEvery { kms.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" }
        coEvery { retrieval.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = true)
        coEvery { repository.promoteStagedApiKey(any(), any(), any(), any()) } returns KeySave.Saved(emptyMap())
        coEvery { repository.saveCustomerVectorDBConfig(any(), any(), any(), any(), any()) } returns KeySave.Saved(emptyMap())
    }

    private val holds = BackgroundRunHolds()

    private fun service(refuse: Boolean) = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), retrieval,
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true), refusePlaintextVendorKeys = refuse, holds = holds,
    )

    private fun counted(kind: String) =
        registry.find("key_plaintext_received_total").tags("kind", kind).counter()?.count() ?: 0.0

    @Test
    fun `with the flag off a plain key of every kind is still stored, and counted by kind`() = runTest {
        val service = service(refuse = false)

        assertTrue(service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = secret).updateSuccessful)
        assertTrue(service.validateAndStoreEmbeddingKey("CU1", EmbeddingVendor.VOYAGE, apiKey = secret).updateSuccessful)
        assertTrue(service.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint = "https://in03-abc.cloud.zilliz.com", token = "t").updateSuccessful)

        assertEquals(1.0, counted("llm"))
        assertEquals(1.0, counted("embedding"))
        assertEquals(1.0, counted("vector_db"))
        coVerify { repository.promoteStagedApiKey("CU1", "OPENAI", "enc-$secret", any()) }
        coVerify { repository.promoteStagedApiKey("CU1", "VOYAGE", "enc-$secret", any()) }
        coVerify { repository.saveCustomerVectorDBConfig("CU1", "Zilliz", "enc-https://in03-abc.cloud.zilliz.com", "enc-t", any()) }
    }

    @Test
    fun `a key that is saved ends what the customer's background runs hold back from, a refused one doesn't`() = runTest {
        val service = service(refuse = false)
        for (customer in listOf("CU1", "CU2")) {
            holds.modelGone(customer, AIVendor.OPENAI, "gpt-4")
            holds.pauseBackfill(customer)
        }
        fun held(customer: String) = holds.isModelGone(customer, AIVendor.OPENAI, "gpt-4") to holds.isBackfillPaused(customer)

        coEvery { retrieval.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = false)
        coEvery { repository.deleteStagedApiKey(any(), any(), any()) } returns true
        service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = secret)
        assertEquals(true to true, held("CU1"))

        coEvery { retrieval.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = true)
        service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = secret)
        assertEquals(false to false, held("CU1"))
        assertEquals(true to true, held("CU2"))
    }

    @Test
    fun `with the flag on a plain key of every kind is counted, then refused before anything is encrypted or stored`() = runTest {
        val service = service(refuse = true)

        val llm = assertFailsWith<InvalidInputException> { service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = secret) }
        val embedding = assertFailsWith<InvalidInputException> { service.validateAndStoreEmbeddingKey("CU1", EmbeddingVendor.VOYAGE, apiKey = secret) }
        val vectorDb = assertFailsWith<InvalidInputException> { service.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint = "https://in03-abc.cloud.zilliz.com", token = "t") }

        for (refused in listOf(llm, embedding, vectorDb)) assertEquals(KeyMessage.KEY_PLAINTEXT_REFUSED, refused.serverMessage)
        assertEquals(1.0, counted("llm"))
        assertEquals(1.0, counted("embedding"))
        assertEquals(1.0, counted("vector_db"))
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
        coVerify(exactly = 0) { repository.saveStagedApiKey(any(), any(), any()) }
        coVerify(exactly = 0) { repository.saveCustomerVectorDBConfig(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `the three routes answer a refused plain key with 400 and the code the apps translate`() {
        val service = service(refuse = true)

        val llm = post(service, "/api/v1/store-api-key", """{"aiVendor":"OPENAI","apiKey":"$secret"}""")
        val embedding = post(service, "/api/v1/store-embedding-key", """{"vendor":"VOYAGE","apiKey":"$secret"}""")
        val vectorDb = post(service, "/api/v1/store-vector-db-config", """{"vendor":"Zilliz","endpoint":"https://in03-abc.cloud.zilliz.com","token":"t"}""")

        for ((status, body) in listOf(llm, embedding, vectorDb)) {
            assertEquals(HttpStatusCode.BadRequest, status, body)
            assertTrue("\"code\":\"KEY_PLAINTEXT_REFUSED\"" in body, body)
            assertTrue(secret !in body, "the key never comes back in the answer")
        }
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
    }

    private fun post(service: CustomerCredentialsService, route: String, body: String): Pair<HttpStatusCode, String> {
        var result: Pair<HttpStatusCode, String>? = null
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("apiKey") { authenticate { null } }
                bearer("auth0") { authenticate { ApiKeyPrincipal("CU1") } }
            }
            routing {
                registerStoreApiKeyRoutes(service, mockk<CustomerProfileService>())
                registerEmbeddingKeyRoutes(service, mockk<CustomerProfileService>())
                registerStoreVectorDBConfigRoutes(service, mockk<CustomerProfileService>())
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
}
