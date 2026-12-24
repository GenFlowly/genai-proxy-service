package com.genflowly.service

import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.api.AIConfigPreferences
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * UA-637: the one model an account embeds with follows its embedding key — the chosen model when it is the
 * key's vendor's, else the vendor's default; none without a key.
 */
class AccountEmbeddingModelServiceTest {

    private val credentials = mockk<CustomerCredentialsRepository>()
    private val profiles = mockk<CustomerProfileRepository>()
    private val service = AccountEmbeddingModelService(credentials, profiles, mapOf("openai" to "text-embedding-3-large"))

    private fun keys(vararg vendors: EmbeddingVendor) {
        EmbeddingVendor.entries.forEach { vendor ->
            coEvery { credentials.getCustomerApiKey(vendor.name, "CU-1") } returns if (vendor in vendors) "enc-${vendor.name}" else null
        }
    }

    private fun chosen(model: String?) {
        coEvery { profiles.getAIConfigPreferences("CU-1") } returns AIConfigPreferences(embeddingModel = model)
    }

    @Test
    fun `no embedding key, no model`() = runTest {
        keys(EmbeddingVendor.HUGGINGFACE)
        chosen("voyage-4-large")
        assertNull(service.resolve("CU-1"))
    }

    @Test
    fun `the chosen model is the account's when its vendor's key is there`() = runTest {
        keys(EmbeddingVendor.OPENAI, EmbeddingVendor.VOYAGE)
        chosen("text-embedding-3-small")
        val model = service.resolve("CU-1")!!
        assertEquals(EmbeddingVendor.OPENAI to "openai/text-embedding-3-small", model.vendor to model.id)
    }

    @Test
    fun `a chosen model whose vendor has no key gives way to the keyed vendor's default`() = runTest {
        keys(EmbeddingVendor.OPENAI)
        chosen("voyage-4-large")
        assertEquals("openai/text-embedding-3-large", service.resolve("CU-1")!!.id)
    }

    @Test
    fun `without a choice Voyage comes before OpenAI, each with its default`() = runTest {
        keys(EmbeddingVendor.OPENAI, EmbeddingVendor.VOYAGE)
        chosen(null)
        assertEquals("voyage/voyage-4-large", service.resolve("CU-1")!!.id)
        keys(EmbeddingVendor.OPENAI)
        assertEquals("openai/text-embedding-3-large", service.resolve("CU-1")!!.id)
    }

    @Test
    fun `preferences that can't be read leave the key's default`() = runTest {
        keys(EmbeddingVendor.VOYAGE)
        coEvery { profiles.getAIConfigPreferences("CU-1") } throws IllegalStateException("ddb down")
        assertEquals("voyage/voyage-4-large", service.resolve("CU-1")!!.id)
    }
}
