package com.genflowly.providers

import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.core.SdkBytes
import software.amazon.awssdk.services.kms.KmsClient
import software.amazon.awssdk.services.kms.model.EncryptRequest
import software.amazon.awssdk.services.kms.model.EncryptResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Every stored vendor key is encrypted under its row's EncryptionContext
 * (UA-510), the same context the retrieval server and the lambdas read it
 * with; the tables read without one get none.
 */
class KMSProviderTest {

    private val request = slot<EncryptRequest>()
    private val kms = mockk<KmsClient> {
        every { encrypt(capture(request)) } returns EncryptResponse.builder().ciphertextBlob(SdkBytes.fromUtf8String("blob")).build()
    }
    private val provider = KMSProvider(kms, KotlinLogging.logger("KMSProviderTest"), "alias/test")

    @Test
    fun `a customer key is bound to its customer and vendor, staging suffix dropped`() = runTest {
        provider.encrypt("sk-one", KeyContext.customerKey("CU1", "OPENAI#PENDING"))

        assertEquals(mapOf("customerId" to "CU1", "vendor" to "OPENAI"), request.captured.encryptionContext())
        assertEquals("alias/test", request.captured.keyId())
    }

    @Test
    fun `a platform key is bound to its key id`() = runTest {
        provider.encrypt("sk-two", KeyContext.platformKey("SAK1"))

        assertEquals(mapOf("keyId" to "SAK1"), request.captured.encryptionContext())
    }

    @Test
    fun `an unbound secret carries no context`() = runTest {
        provider.encrypt("{\"token\":\"t\"}", KeyContext.UNBOUND)

        assertTrue(request.captured.encryptionContext().isEmpty())
    }
}
