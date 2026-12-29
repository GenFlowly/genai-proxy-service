package com.genflowly.service

import com.genflowly.activity.customer.registerEmbeddingKeyRoutes
import com.genflowly.activity.customer.registerStoreApiKeyRoutes
import com.genflowly.activity.customer.registerStoreVectorDBConfigRoutes
import com.genflowly.di.AppScope
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.api.SealedCredential
import com.genflowly.observability.Metrics
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SealingKeyProvider
import com.genflowly.models.api.CustomerDevice
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerDeviceRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.KeySave
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.header
import io.ktor.http.HttpHeaders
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
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.spec.MGF1ParameterSpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.EncryptionAlgorithmSpec
import software.amazon.awssdk.services.kms.model.GetPublicKeyRequest
import software.amazon.awssdk.services.kms.model.GetPublicKeyResponse
import software.amazon.awssdk.services.kms.model.KeySpec
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * LLM keys, embedding keys and the vector DB connection sealed on the device (UA-635): the
 * proxy stages or stores the sealed value as it came, never runs it through its own KMS key,
 * and still checks a staged key with the vendor by id. Plain values keep today's path.
 */
class SealedVendorKeysTest {

    private val keyArn = "arn:aws:kms:us-east-1:000000000000:key/test-sealing"
    private val kmsClient = mockk<KmsClient>()
    private val kms = mockk<KMSProvider>()
    private val repository = mockk<CustomerCredentialsRepository>(relaxed = true)
    private val retrieval = mockk<RetrievalServerClient>()
    private val devices = mockk<CustomerDeviceRepository>()
    private val staged = slot<String>()
    private val service = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), retrieval,
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true),
        sealingKeys = SealingKeyProvider(kmsClient, keyArn), devices = devices,
    )
    private val secret = "sk-not-a-real-key-" + "y".repeat(16)

    init {
        every { kmsClient.getPublicKey(any<GetPublicKeyRequest>()) } returns GetPublicKeyResponse.builder()
            .keyId(keyArn).keySpec(KeySpec.RSA_4096)
            .encryptionAlgorithms(EncryptionAlgorithmSpec.RSAES_OAEP_SHA_256)
            .publicKey(SdkBytes.fromByteArray(rsa.public.encoded))
            .build()
        coEvery { kms.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" }
        coEvery { repository.saveStagedApiKey(any(), any(), capture(staged)) } returns Unit
        coEvery { repository.deleteStagedApiKey(any(), any(), any()) } returns true
        coEvery { repository.promoteStagedApiKey(any(), any(), any(), any()) } returns SAVED
        coEvery { repository.saveCustomerApiKey(any(), any(), any(), any()) } returns SAVED
        coEvery { repository.saveCustomerVectorDBConfig(any(), any(), any(), any(), any()) } returns SAVED
        coEvery { retrieval.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = true)
        coEvery { devices.get(any(), any()) } returns null
    }

    /** Seals [plaintext] as an app does, under the row's AAD. */
    private fun seal(plaintext: String, aad: String): SealedCredential {
        val aesKey = ByteArray(32) { it.toByte() }
        val iv = ByteArray(12) { (it + 1).toByte() }
        val aes = Cipher.getInstance("AES/GCM/NoPadding")
        aes.init(Cipher.ENCRYPT_MODE, SecretKeySpec(aesKey, "AES"), GCMParameterSpec(128, iv))
        aes.updateAAD(aad.toByteArray())
        val wrap = Cipher.getInstance("RSA/ECB/OAEPPadding")
        wrap.init(Cipher.ENCRYPT_MODE, rsa.public, OAEP)
        val b64 = Base64.getEncoder()
        return SealedCredential(1, keyArn, b64.encodeToString(wrap.doFinal(aesKey)), b64.encodeToString(iv), b64.encodeToString(aes.doFinal(plaintext.toByteArray())))
    }

    private fun storedJson(stored: String): String {
        assertTrue(stored.startsWith(SealedCredential.STORED_PREFIX), stored.take(12))
        return String(Base64.getDecoder().decode(stored.removePrefix(SealedCredential.STORED_PREFIX)))
    }

    @Test
    fun `a sealed LLM key is staged as it came, checked by id and promoted`() = runTest {
        val sealed = seal(secret, "gfy-vendor-key:v1\nCU1\nCLAUDE")

        val status = service.validateAndStoreVendorKey("CU1", AIVendor.CLAUDE, apiKey = null, sealed = sealed)

        assertTrue(status.updateSuccessful)
        assertEquals(Json.encodeToString(sealed), storedJson(staged.captured))
        assertFalse(secret in staged.captured)
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
        coVerify { retrieval.validateStoredKey("anthropic", "CU1", "CLAUDE", true, null) }
        coVerify { repository.promoteStagedApiKey("CU1", "CLAUDE", staged.captured) }
    }

    @Test
    fun `a sealed LLM key the vendor refuses is removed again, never promoted`() = runTest {
        coEvery { retrieval.validateStoredKey(any(), any(), any(), true, null) } returns KeyValidationResult(valid = false, error = "nope")

        val status = service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = null, sealed = seal(secret, "gfy-vendor-key:v1\nCU1\nOPENAI"))

        assertFalse(status.updateSuccessful)
        assertEquals(KeyMessage.KEY_REJECTED.name, status.code)
        coVerify(exactly = 0) { repository.promoteStagedApiKey(any(), any(), any()) }
        coVerify { repository.deleteStagedApiKey("CU1", "OPENAI", staged.captured) }
    }

    @Test
    fun `a sealed embedding key is staged as it came, and a sealed Hub token is stored as it came`() = runTest {
        val stored = slot<String>()
        coEvery { repository.saveCustomerApiKey(any(), any(), capture(stored)) } returns SAVED

        service.validateAndStoreEmbeddingKey("CU1", EmbeddingVendor.VOYAGE, apiKey = null, sealed = seal(secret, "gfy-vendor-key:v1\nCU1\nVOYAGE"))
        coVerify { retrieval.validateStoredKey("voyage", "CU1", "VOYAGE", true, null) }
        storedJson(staged.captured)

        service.validateAndStoreEmbeddingKey("CU1", EmbeddingVendor.HUGGINGFACE, apiKey = null, sealed = seal("hf_sealed", "gfy-vendor-key:v1\nCU1\nHUGGINGFACE"))
        storedJson(stored.captured)
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
    }

    @Test
    fun `a sealed vector DB connection is one blob under the endpoint and no token`() = runTest {
        val endpoint = slot<String>()
        val token = slot<String?>()
        coEvery { repository.saveCustomerVectorDBConfig("CU1", "Zilliz", capture(endpoint), captureNullable(token)) } returns SAVED
        val document = """{"endpoint":"https://in01.zillizcloud.com","token":"zt-not-real"}"""

        service.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint = null, token = null, sealed = seal(document, "gfy-vectordb:v1\nCU1\nZilliz"))

        storedJson(endpoint.captured)
        assertNull(token.captured)
        assertFalse("zillizcloud" in endpoint.captured)
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
    }

    @Test
    fun `sealed values pass with the plaintext refusal on, and are never counted as plaintext`() = runTest {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT).also { Metrics.init(it, service = "test-svc") }
        val refusing = CustomerCredentialsService(
            kms, repository, mockk(relaxed = true), mockk(relaxed = true), retrieval,
            mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true),
            sealingKeys = SealingKeyProvider(kmsClient, keyArn), refusePlaintextVendorKeys = true,
        )

        assertTrue(refusing.validateAndStoreVendorKey("CU1", AIVendor.CLAUDE, apiKey = null, sealed = seal(secret, "gfy-vendor-key:v1\nCU1\nCLAUDE")).updateSuccessful)
        assertTrue(refusing.validateAndStoreEmbeddingKey("CU1", EmbeddingVendor.VOYAGE, apiKey = null, sealed = seal(secret, "gfy-vendor-key:v1\nCU1\nVOYAGE")).updateSuccessful)
        assertTrue(refusing.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint = null, token = null, sealed = seal("{}", "gfy-vectordb:v1\nCU1\nZilliz")).updateSuccessful)

        storedJson(staged.captured)
        assertNull(registry.find("key_plaintext_received_total").counter())
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
    }

    @Test
    fun `plain values keep today's path through the proxy's KMS key`() = runTest {
        service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = secret)
        assertEquals("enc-$secret", staged.captured)

        service.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint = "https://in03-abc.cloud.zilliz.com", token = "t")
        coVerify { repository.saveCustomerVectorDBConfig("CU1", "Zilliz", "enc-https://in03-abc.cloud.zilliz.com", "enc-t") }
    }

    @Test
    fun `both a plain and a sealed key, or neither, is refused before anything is staged`() = runTest {
        val sealed = seal(secret, "gfy-vendor-key:v1\nCU1\nOPENAI")
        val both = assertFailsWith<InvalidInputException> { service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = secret, sealed = sealed) }
        assertEquals(KeyMessage.KEY_SEALED_INVALID, both.serverMessage)
        val neither = assertFailsWith<InvalidInputException> { service.validateAndStoreVendorKey("CU1", AIVendor.OPENAI, apiKey = " ") }
        assertEquals(GeneralMessage.MISSING_PARAMETER, neither.serverMessage)
        val sealedAndTyped = assertFailsWith<InvalidInputException> {
            service.storeCustomerVectorDBConfig("CU1", "Zilliz", endpoint = "https://in03-abc.cloud.zilliz.com", token = null, sealed = seal("{}", "gfy-vectordb:v1\nCU1\nZilliz"))
        }
        assertEquals(KeyMessage.KEY_SEALED_INVALID, sealedAndTyped.serverMessage)
        coVerify(exactly = 0) { repository.saveStagedApiKey(any(), any(), any()) }
        coVerify(exactly = 0) { repository.saveCustomerVectorDBConfig(any(), any(), any(), any()) }
    }

    @Test
    fun `the routes take a sealed body in place of the plain field`() {
        val llm = Json.encodeToString(seal(secret, "gfy-vendor-key:v1\n$CUSTOMER\nOPENAI"))
        val embedding = Json.encodeToString(seal(secret, "gfy-vendor-key:v1\n$CUSTOMER\nVOYAGE"))
        val vectorDb = Json.encodeToString(seal("""{"endpoint":"e","token":"t"}""", "gfy-vectordb:v1\n$CUSTOMER\nZilliz"))
        val vectorDbEndpoint = slot<String>()
        coEvery { repository.saveCustomerVectorDBConfig(CUSTOMER, "Zilliz", capture(vectorDbEndpoint), null) } returns SAVED

        val (llmStatus, llmBody) = post("/api/v1/store-api-key", """{"aiVendor":"OPENAI","sealed":$llm}""")
        val (embeddingStatus, embeddingBody) = post("/api/v1/store-embedding-key", """{"vendor":"VOYAGE","sealed":$embedding}""")
        val (vectorDbStatus, vectorDbBody) = post("/api/v1/store-vector-db-config", """{"vendor":"Zilliz","sealed":$vectorDb}""")

        assertEquals(HttpStatusCode.OK, llmStatus, llmBody)
        assertEquals(HttpStatusCode.OK, embeddingStatus, embeddingBody)
        assertEquals(HttpStatusCode.OK, vectorDbStatus, vectorDbBody)
        assertTrue("\"updateSuccessful\":true" in llmBody, llmBody)
        assertTrue("\"updateSuccessful\":true" in embeddingBody, embeddingBody)
        storedJson(staged.captured)
        storedJson(vectorDbEndpoint.captured)
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }
    }

    @Test
    fun `a key saved from a Mac is recorded as set on that Mac, one from anywhere else on the website`() {
        val mac = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
        coEvery { devices.get(CUSTOMER, mac) } returns DeviceRecord(
            CustomerDevice(mac, "Studio", "0.4.3", "2026-12-20T00:00:00Z", "2026-12-24T00:00:00Z"), "pk", "ES256",
        )
        val llm = Json.encodeToString(seal(secret, "gfy-vendor-key:v1\n$CUSTOMER\nOPENAI"))
        val hub = Json.encodeToString(seal(secret, "gfy-vendor-key:v1\n$CUSTOMER\nHUGGINGFACE"))
        val vectorDb = Json.encodeToString(seal("""{"endpoint":"e","token":"t"}""", "gfy-vectordb:v1\n$CUSTOMER\nZilliz"))
        val fromMac = "GenflowlyDesktop/0.4.3 runner/$mac"

        assertEquals(HttpStatusCode.OK, post("/api/v1/store-api-key", """{"aiVendor":"OPENAI","sealed":$llm}""", fromMac).first)
        assertEquals(HttpStatusCode.OK, post("/api/v1/store-embedding-key", """{"vendor":"HUGGINGFACE","sealed":$hub}""", fromMac).first)
        assertEquals(HttpStatusCode.OK, post("/api/v1/store-vector-db-config", """{"vendor":"Zilliz","sealed":$vectorDb}""", fromMac).first)
        coVerify { repository.promoteStagedApiKey(CUSTOMER, "OPENAI", any(), "Studio") }
        coVerify { repository.saveCustomerApiKey(CUSTOMER, "HUGGINGFACE", any(), "Studio") }
        coVerify { repository.saveCustomerVectorDBConfig(CUSTOMER, "Zilliz", any(), null, "Studio") }

        // A Mac the account never registered, and a browser: the website.
        val unknownMac = "GenflowlyDesktop/0.4.3 runner/00000000-0000-4000-8000-000000000000"
        assertEquals(HttpStatusCode.OK, post("/api/v1/store-api-key", """{"aiVendor":"OPENAI","sealed":$llm}""", unknownMac).first)
        assertEquals(HttpStatusCode.OK, post("/api/v1/store-vector-db-config", """{"vendor":"Zilliz","sealed":$vectorDb}""").first)
        coVerify(exactly = 1) { repository.promoteStagedApiKey(CUSTOMER, "OPENAI", any(), "website") }
        coVerify(exactly = 1) { repository.saveCustomerVectorDBConfig(CUSTOMER, "Zilliz", any(), null, "website") }
    }

    private fun post(route: String, body: String, userAgent: String? = null): Pair<HttpStatusCode, String> {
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
                registerStoreVectorDBConfigRoutes(service, mockk<CustomerProfileService>())
            }
            val response = client.post(route) {
                bearerAuth("gfy_test")
                contentType(ContentType.Application.Json)
                userAgent?.let { header(HttpHeaders.UserAgent, it) }
                setBody(body)
            }
            result = response.status to response.bodyAsText()
        }
        return result!!
    }

    companion object {
        val SAVED = KeySave.Saved(emptyMap())
        private const val CUSTOMER = "CU-sealed"
        val rsa: KeyPair = KeyPairGenerator.getInstance("RSA").apply { initialize(4096) }.generateKeyPair()
        val OAEP = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, PSource.PSpecified.DEFAULT)
    }
}
