package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.models.api.SealedCredential
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyContext
import com.genflowly.providers.SealingKeyProvider
import com.genflowly.providers.SealingUnavailableException
import com.genflowly.repository.CustomerCredentialsRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import io.mockk.verify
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.EncryptionAlgorithmSpec
import software.amazon.awssdk.services.kms.model.GetPublicKeyRequest
import software.amazon.awssdk.services.kms.model.GetPublicKeyResponse
import software.amazon.awssdk.services.kms.model.KeySpec
import software.amazon.awssdk.services.kms.model.KmsException
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Keys sealed on the device (P-UA-41, sealed key v1): the proxy hands out the sealing key's
 * public half, checks a sealed key's shape, sizes and key id, and stores it as it came. It
 * never decrypts one and never runs it through its own KMS key. The AES-GCM part of the shared
 * cross-language vector seals here as it does in every app; RSA key pairs are made in the test.
 */
class SealedToolCredentialsTest {

    private val keyArn = "arn:aws:kms:us-east-1:000000000000:key/test-sealing"
    private val kmsClient = mockk<KmsClient>()
    private val kms = mockk<KMSProvider>()
    private val repository = mockk<CustomerCredentialsRepository>(relaxed = true)
    private val stored = slot<String>()

    private fun service(sealingKeys: SealingKeyProvider? = SealingKeyProvider(kmsClient, keyArn)) = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true), sealingKeys = sealingKeys,
    )

    private val vector = Json.parseToJsonElement(
        javaClass.getResource("/sealing/sealing-v1-aes-vector.json")!!.readText()
    ).jsonObject
    private fun field(name: String) = vector.getValue(name).jsonPrimitive.content
    private val b64 = Base64.getEncoder()

    init {
        every { kmsClient.getPublicKey(any<GetPublicKeyRequest>()) } returns publicKeyResponse()
        coEvery { kms.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" }
        coEvery { repository.saveCustomerToolCredentials(any(), any(), any(), capture(stored), any()) } returns Unit
        coEvery { repository.getCustomerToolCredentials(any(), any()) } answers {
            mapOf("credentials" to AttributeValue.builder().s(stored.captured).build())
        }
    }

    private fun publicKeyResponse(spec: KeySpec = KeySpec.RSA_4096): GetPublicKeyResponse = GetPublicKeyResponse.builder()
        .keyId(keyArn)
        .keySpec(spec)
        .encryptionAlgorithms(EncryptionAlgorithmSpec.RSAES_OAEP_SHA_1, EncryptionAlgorithmSpec.RSAES_OAEP_SHA_256)
        .publicKey(SdkBytes.fromByteArray(rsa.public.encoded))
        .build()

    /** Seals [plaintext] as an app does: AES-256-GCM with the row's AAD, the key wrapped by RSA-OAEP-SHA256 (MGF1-SHA256). */
    private fun seal(
        plaintext: String,
        customerId: String,
        toolType: String,
        aesKey: ByteArray = Base64.getDecoder().decode(field("aesKey")),
        iv: ByteArray = Base64.getDecoder().decode(field("iv")),
    ): SealedCredential {
        val aes = Cipher.getInstance("AES/GCM/NoPadding")
        aes.init(Cipher.ENCRYPT_MODE, SecretKeySpec(aesKey, "AES"), GCMParameterSpec(128, iv))
        aes.updateAAD("gfy-tool-credential:v1\n$customerId\n$toolType".toByteArray())
        val ciphertext = aes.doFinal(plaintext.toByteArray())
        val wrap = Cipher.getInstance("RSA/ECB/OAEPPadding")
        wrap.init(Cipher.ENCRYPT_MODE, rsa.public, OAEP)
        return SealedCredential(1, keyArn, b64.encodeToString(wrap.doFinal(aesKey)), b64.encodeToString(iv), b64.encodeToString(ciphertext))
    }

    @Test
    fun `the shared vector's AES-GCM part seals to its ciphertext`() {
        assertEquals(field("aad"), "gfy-tool-credential:v1\n${field("customerId")}\n${field("toolType")}")
        val sealed = seal(field("plaintext"), field("customerId"), field("toolType"))
        assertEquals(field("ciphertext"), sealed.ciphertext)
        assertEquals(field("iv"), sealed.iv)
        assertEquals(SealedCredential.WRAPPED_KEY_BYTES, Base64.getDecoder().decode(sealed.wrappedKey).size)
    }

    @Test
    fun `a sealed key is stored as it came, behind its prefix, and never in plain text`() = runTest {
        val secret = "tvly-not-a-real-key-${"x".repeat(12)}"
        val sealed = seal("""{"api_key":"$secret"}""", "CU1", "WEB_SEARCH")

        val response = service().storeToolCredentials("CU1", "WEB_SEARCH", "api_key", credentials = null, sealed = sealed)

        assertTrue(response.toolCredentialStatus.connected)
        assertTrue(stored.captured.startsWith("sealed:v1:"))
        val json = String(Base64.getDecoder().decode(stored.captured.removePrefix("sealed:v1:")))
        assertEquals(
            """{"v":1,"keyId":"$keyArn","wrappedKey":"${sealed.wrappedKey}","iv":"${sealed.iv}","ciphertext":"${sealed.ciphertext}"}""",
            json,
        )
        assertFalse(secret in stored.captured || secret in json)
        coVerify(exactly = 0) { kms.encrypt(any(), any()) }

        val opened = open(Json.decodeFromString(SealedCredential.serializer(), json), "CU1", "WEB_SEARCH")
        assertEquals("""{"api_key":"$secret"}""", opened)
    }

    @Test
    fun `plain credentials still go through the proxy's KMS key`() = runTest {
        service().storeToolCredentials("CU1", "WEB_SEARCH", "api_key", mapOf("api_key" to "k"))

        assertEquals("""enc-{"api_key":"k"}""", stored.captured)
        // The retrieval server reads tool credentials without a context, so none is set (UA-510).
        coVerify { kms.encrypt(any(), KeyContext.UNBOUND) }
    }

    @Test
    fun `a sealed key of the wrong shape is refused by the field that's wrong, and nothing is stored`() = runTest {
        val good = seal("""{"token":"t"}""", "CU1", "LINEAR")
        fun bytes(n: Int) = b64.encodeToString(ByteArray(n))
        val cases = listOf(
            good.copy(v = 2) to "v",
            good.copy(wrappedKey = bytes(256)) to "wrappedKey",
            good.copy(wrappedKey = "!" + good.wrappedKey.drop(1)) to "wrappedKey",
            good.copy(iv = bytes(16)) to "iv",
            good.copy(ciphertext = bytes(16)) to "ciphertext",
            good.copy(ciphertext = bytes(8193)) to "ciphertext",
            good.copy(ciphertext = "a".repeat(1_000_000)) to "ciphertext",
        )
        for ((sealed, field) in cases) {
            val e = assertFailsWith<InvalidInputException>(field) {
                service().storeToolCredentials("CU1", "LINEAR", "api_key", credentials = null, sealed = sealed)
            }
            assertEquals(KeyMessage.KEY_SEALED_INVALID, e.serverMessage, field)
            assertEquals(mapOf("field" to field), e.params)
        }
        val both = assertFailsWith<InvalidInputException> {
            service().storeToolCredentials("CU1", "LINEAR", "api_key", mapOf("token" to "t"), sealed = good)
        }
        assertEquals(mapOf("field" to "credentials"), both.params)
        coVerify(exactly = 0) { repository.saveCustomerToolCredentials(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a key sealed for a key that isn't the current one is a conflict`() = runTest {
        val e = assertFailsWith<ConflictException> {
            service().storeToolCredentials("CU1", "LINEAR", "api_key", null, sealed = seal("{}", "CU1", "LINEAR").copy(keyId = "old-key"))
        }
        assertEquals(KeyMessage.KEY_SEALING_KEY_CHANGED, e.serverMessage)
        coVerify(exactly = 0) { repository.saveCustomerToolCredentials(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `without a sealing key a sealed key can't be stored, and a plain one still can`() = runTest {
        assertFailsWith<SealingUnavailableException> {
            service(sealingKeys = null).storeToolCredentials("CU1", "LINEAR", "api_key", null, sealed = seal("{}", "CU1", "LINEAR"))
        }
        assertFailsWith<SealingUnavailableException> {
            service(SealingKeyProvider(kmsClient, null)).sealingKey()
        }
        verify(exactly = 0) { kmsClient.getPublicKey(any<GetPublicKeyRequest>()) }

        service(sealingKeys = null).storeToolCredentials("CU1", "LINEAR", "api_key", mapOf("token" to "t"))
        assertEquals("""enc-{"token":"t"}""", stored.captured)
    }

    @Test
    fun `the public key is read from KMS once, and a failed read is tried again`() = runTest {
        every { kmsClient.getPublicKey(any<GetPublicKeyRequest>()) } throws KmsException.builder().message("throttled").build() andThen publicKeyResponse()
        val provider = SealingKeyProvider(kmsClient, keyArn)

        assertFailsWith<SealingUnavailableException> { provider.current() }
        val key = provider.current()
        provider.current()

        assertEquals(keyArn, key.keyId)
        assertEquals("RSAES_OAEP_SHA_256", key.algorithm)
        assertEquals(b64.encodeToString(rsa.public.encoded), key.publicKey)
        verify(exactly = 2) { kmsClient.getPublicKey(GetPublicKeyRequest.builder().keyId(keyArn).build()) }
    }

    @Test
    fun `a key that isn't RSA_4096 is never handed out`() = runTest {
        every { kmsClient.getPublicKey(any<GetPublicKeyRequest>()) } returns publicKeyResponse(KeySpec.RSA_2048)

        assertFailsWith<SealingUnavailableException> { SealingKeyProvider(kmsClient, keyArn).current() }
    }

    /** What the retrieval server does with a stored key, here only to show the test's sealer is the contract's. */
    private fun open(sealed: SealedCredential, customerId: String, toolType: String): String {
        val unwrap = Cipher.getInstance("RSA/ECB/OAEPPadding")
        unwrap.init(Cipher.DECRYPT_MODE, rsa.private, OAEP)
        val aesKey = unwrap.doFinal(Base64.getDecoder().decode(sealed.wrappedKey))
        val aes = Cipher.getInstance("AES/GCM/NoPadding")
        aes.init(Cipher.DECRYPT_MODE, SecretKeySpec(aesKey, "AES"), GCMParameterSpec(128, Base64.getDecoder().decode(sealed.iv)))
        aes.updateAAD("gfy-tool-credential:v1\n$customerId\n$toolType".toByteArray())
        return String(aes.doFinal(Base64.getDecoder().decode(sealed.ciphertext)))
    }

    companion object {
        val rsa: KeyPair = KeyPairGenerator.getInstance("RSA").apply { initialize(4096) }.generateKeyPair()
        val OAEP = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, PSource.PSpecified.DEFAULT)
    }
}
