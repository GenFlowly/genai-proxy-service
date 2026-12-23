package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.api.EmbeddingProviderCatalogResponse
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.ProviderModelInfo
import com.genflowly.models.api.VendorCatalogModel
import com.genflowly.repository.ModelCatalogRate
import com.genflowly.models.retrieval.VendorModelMetadata
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.ModelCatalogRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ModelCatalogServiceTest {

    private val systemKeys = mockk<SystemApiKeyService>()
    private val catalogRepo = mockk<ModelCatalogRepository>(relaxed = true)
    private val retrieval = mockk<RetrievalServerClient>()
    private val now = Instant.parse("2026-12-16T06:00:00Z")
    private val service = ModelCatalogService(systemKeys, catalogRepo, retrieval) { now }

    private fun priced(name: String, input: Double?, output: Double?, context: Int? = null) =
        ProviderModelInfo(name, supportsTools = true, maxInputTokens = context, inputCostPerMTok = input, outputCostPerMTok = output)

    private fun givenSystemKeys(vararg keys: Pair<AIVendor, String>) {
        coEvery { systemKeys.catalogKeys() } returns keys.map { (vendor, key) -> CatalogKey(vendor, "SAK-$key") }
        coEvery { systemKeys.markRejected(any(), any()) } returns true
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(emptyList())
        coEvery { retrieval.getEmbeddingProviderCatalog() } returns EmbeddingProviderCatalogResponse(emptyList())
    }

    @Test
    fun `the refresh runs on one pool key per vendor`() = runTest {
        givenSystemKeys(AIVendor.CLAUDE to "sk-ant", AIVendor.OPENAI to "sk-oai")
        coEvery { retrieval.fetchModelMetadata(any()) } returns emptyList()

        service.refreshCatalog()

        coVerify {
            retrieval.fetchModelMetadata(match { keys ->
                keys.map { it.vendor to it.keyId } == listOf(AIVendor.CLAUDE to "SAK-sk-ant", AIVendor.OPENAI to "SAK-sk-oai")
            })
        }
    }

    @Test
    fun `a key the vendor rejects is marked invalid, other failures leave keys alone`() = runTest {
        givenSystemKeys(AIVendor.CLAUDE to "sk-ant", AIVendor.OPENAI to "sk-oai")
        coEvery { retrieval.fetchModelMetadata(any()) } returns listOf(
            VendorModelMetadata(AIVendor.CLAUDE, emptyList(), error = "401 Unauthorized: invalid x-api-key", authFailed = true),
            VendorModelMetadata(AIVendor.OPENAI, emptyList(), error = "503 Service Unavailable")
        )

        service.refreshCatalog()

        coVerify(exactly = 1) { systemKeys.markRejected("SAK-sk-ant", any()) }
        coVerify(exactly = 0) { systemKeys.markRejected("SAK-sk-oai", any()) }
    }

    @Test
    fun `failing to mark a key invalid doesn't abort the refresh`() = runTest {
        givenSystemKeys(AIVendor.CLAUDE to "sk-ant")
        coEvery { systemKeys.markRejected(any(), any()) } throws RuntimeException("ddb down")
        coEvery { retrieval.fetchModelMetadata(any()) } returns listOf(
            VendorModelMetadata(AIVendor.CLAUDE, emptyList(), error = "401 Unauthorized", authFailed = true)
        )

        assertEquals(emptyList(), service.refreshCatalog())
        coVerify { retrieval.getProviderCatalog() }
    }

    @Test
    fun `a single-vendor refresh asks only that vendor's key and prices no other vendor`() = runTest {
        givenSystemKeys(AIVendor.CLAUDE to "sk-ant", AIVendor.OPENAI to "sk-oai")
        val entry = ModelCatalogEntry("gpt-5.4", maxOutputTokens = 128_000, maxInputTokens = 1_000_000, inputCostPerMTok = 2.5)
        coEvery { retrieval.fetchModelMetadata(any()) } returns listOf(VendorModelMetadata(AIVendor.OPENAI, listOf(entry)))
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(listOf(
            ProviderInfo("openai", "OpenAI", true, listOf(priced("gpt-5.4", 2.5, 15.0))),
            ProviderInfo("groq", "Groq", false, listOf(priced("llama-4", 0.1, 0.2))),
        ))

        val refreshed = service.refreshCatalog(AIVendor.OPENAI)

        assertEquals(listOf(VendorCatalogRefresh(AIVendor.OPENAI, 1, now)), refreshed)
        coVerify(exactly = 1) {
            retrieval.fetchModelMetadata(match { keys -> keys.map { it.vendor to it.keyId } == listOf(AIVendor.OPENAI to "SAK-sk-oai") })
        }
        coVerify(exactly = 1) { catalogRepo.saveModelCatalogEntries("OPENAI", listOf(entry), now) }
        coVerify(exactly = 0) { catalogRepo.saveModelCatalogEntries("groq", any(), any()) }
        coVerify(exactly = 0) { retrieval.getEmbeddingProviderCatalog() }
    }

    @Test
    fun `a single-vendor refresh without a platform key prices the vendor from the provider catalog`() = runTest {
        givenSystemKeys(AIVendor.OPENAI to "sk-oai")
        coEvery { retrieval.fetchModelMetadata(emptyList()) } returns emptyList()
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(listOf(
            ProviderInfo("openai", "OpenAI", true, listOf(priced("gpt-5.4", 2.5, 15.0))),
            ProviderInfo("groq", "Groq", false, listOf(priced("llama-4", 0.1, 0.2), priced("llama-4", 0.1, 0.2), priced("free-model", null, null))),
        ))

        val refreshed = service.refreshCatalog(AIVendor.of("groq"))

        assertEquals(listOf(VendorCatalogRefresh(AIVendor.of("groq"), 1, now)), refreshed)
        coVerify(exactly = 1) {
            catalogRepo.saveModelCatalogEntries("groq", listOf(ModelCatalogEntry("llama-4", null, null, 0.1, 0.2)), now)
        }
        coVerify(exactly = 0) { catalogRepo.saveModelCatalogEntries("OPENAI", any(), any()) }
    }

    @Test
    fun `a full refresh reports every vendor it stored and refreshes the embedding catalog`() = runTest {
        givenSystemKeys()
        coEvery { retrieval.fetchModelMetadata(emptyList()) } returns emptyList()
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(listOf(
            ProviderInfo("openai", "OpenAI", true, listOf(priced("gpt-5.4", 2.5, 15.0))),
            ProviderInfo("groq", "Groq", false, listOf(priced("llama-4", 0.1, 0.2))),
        ))

        val refreshed = service.refreshCatalog()

        assertEquals(listOf(AIVendor.OPENAI to 1, AIVendor.of("groq") to 1), refreshed.map { it.vendor to it.modelsStored })
        coVerify(exactly = 1) { retrieval.getEmbeddingProviderCatalog() }
    }

    @Test
    fun `a vendor's models carry the model catalog's rates, else the provider catalog's, and the newest refresh time`() = runTest {
        coEvery { catalogRepo.listVendorRates("CLAUDE") } returns listOf(
            ModelCatalogRate("claude-opus-5-5", 1_000_000, 5.0, 25.0, "2026-12-15T06:00:00.5Z"),
            ModelCatalogRate("claude-haiku-5-5", null, null, 5.0, "2026-12-15T06:00:00Z"),
            ModelCatalogRate("voyage-like-embedding", null, 0.1, null, "2026-12-16T00:00:00Z"),
        )
        val provider = ProviderInfo("anthropic", "Anthropic", true, listOf(
            priced("claude-opus-5-5", 15.0, 75.0, context = 200_000).copy(supportsVision = true, supportsPdfInput = true),
            priced("claude-haiku-5-5", 1.0, 4.0, context = 200_000),
            priced("claude-new", 3.0, 15.0),
        ))

        val response = service.vendorModels(provider)

        assertEquals("anthropic", response.vendor)
        assertEquals("2026-12-15T06:00:00.500Z", response.ratesAsOf)
        assertEquals(
            listOf(
                VendorCatalogModel("claude-opus-5-5", true, true, true, 1_000_000, 5.0, 25.0),
                VendorCatalogModel("claude-haiku-5-5", true, false, false, 200_000, 1.0, 5.0),
                VendorCatalogModel("claude-new", true, false, false, null, 3.0, 15.0),
            ),
            response.models
        )
    }

    @Test
    fun `a vendor without catalog rows has no rates time`() = runTest {
        coEvery { catalogRepo.listVendorRates("groq") } returns emptyList()
        assertNull(service.vendorModels(ProviderInfo("groq", "Groq", false, listOf(priced("llama-4", 0.1, 0.2)))).ratesAsOf)
    }
}
