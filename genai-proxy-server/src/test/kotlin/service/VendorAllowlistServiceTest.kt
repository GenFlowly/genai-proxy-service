package com.genflowly.service

import com.genflowly.messages.AdminMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIVendor
import com.genflowly.models.api.AIVendorModelList
import com.genflowly.models.api.AllowedVendor
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.ProviderModelInfo
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.StoredVendorAllowlist
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertSame

class VendorAllowlistServiceTest {

    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val cacheVersions = mockk<CacheVersionService>(relaxed = true)
    private val now = Instant.parse("2026-12-16T09:00:00Z")
    private val service = VendorAllowlistService(profiles, cacheVersions) { now }

    private fun provider(id: String, vararg models: String) =
        ProviderInfo(id, id.replaceFirstChar { it.uppercase() }, native = id == "openai", models = models.map { ProviderModelInfo(it, supportsTools = true) })

    private val catalog = ProviderCatalogResponse(
        listOf(
            provider("openai", "gpt-5.4", "gpt-5.4-mini", "gpt-4o-2024-08-06"),
            provider("anthropic", "claude-opus-5-5", "claude-haiku-5-5"),
            provider("groq", "llama-4"),
        )
    )

    @Test
    fun `saving bare ids, the old shape, stores every model for each vendor and bumps the version`() = runTest {
        val saved = service.save(listOf(AllowedVendor(" OpenAI "), AllowedVendor("anthropic")), catalog, "CU-ADMIN")

        coVerify { profiles.saveVendorAllowlist(listOf("openai", "anthropic"), emptyMap(), "CU-ADMIN", now) }
        coVerify(exactly = 1) { cacheVersions.bumpSystem(CacheVersionRepository.Resource.VENDOR_ALLOWLIST) }
        assertEquals(setOf("openai", "anthropic"), saved.vendorIds)
        assertEquals(emptyMap(), saved.models)
        assertEquals("2026-12-16T09:00:00Z" to "CU-ADMIN", saved.updatedAt to saved.updatedBy)
    }

    @Test
    fun `saving model lists keeps them per vendor, trimmed and merged when a vendor is named twice`() = runTest {
        val saved = service.save(
            listOf(
                AllowedVendor("openai", listOf(" gpt-5.4 ", "gpt-5.4", "")),
                AllowedVendor("anthropic"),
                AllowedVendor("OPENAI", listOf("gpt-5.4-mini")),
            ),
            catalog, "CU-ADMIN"
        )

        coVerify {
            profiles.saveVendorAllowlist(listOf("openai", "anthropic"), mapOf("openai" to listOf("gpt-5.4", "gpt-5.4-mini")), "CU-ADMIN", now)
        }
        assertEquals(setOf("gpt-5.4", "gpt-5.4-mini"), saved.modelsOf("openai"))
        assertNull(saved.modelsOf("anthropic"))
    }

    @Test
    fun `an unknown vendor or a model its vendor doesn't list is refused before anything is written`() = runTest {
        val vendor = assertFailsWith<InvalidInputException> {
            service.save(listOf(AllowedVendor("openai"), AllowedVendor("nope")), catalog, "CU-ADMIN")
        }
        assertEquals(AdminMessage.ADMIN_VENDOR_IDS_UNKNOWN, vendor.serverMessage)
        assertEquals("nope", vendor.params["vendorIds"])

        val model = assertFailsWith<InvalidInputException> {
            service.save(listOf(AllowedVendor("anthropic", listOf("claude-opus-5-5", "gpt-5.4"))), catalog, "CU-ADMIN")
        }
        assertEquals(AdminMessage.ADMIN_VENDOR_MODELS_UNKNOWN, model.serverMessage)
        assertEquals("anthropic" to "gpt-5.4", model.params["vendor"] to model.params["models"])

        coVerify(exactly = 0) { profiles.saveVendorAllowlist(any(), any(), any(), any()) }
        coVerify(exactly = 0) { cacheVersions.bumpSystem(any()) }
    }

    @Test
    fun `a long list of unknown models is cut short in the message`() = runTest {
        val many = (1..30).map { "m-$it-" + "x".repeat(100) }
        val error = assertFailsWith<InvalidInputException> {
            service.save(listOf(AllowedVendor("groq", many)), catalog, "CU-ADMIN")
        }
        val named = error.params["models"].toString()
        assertEquals(10, named.split(", ").count { it.startsWith("m-") })
        assert(named.endsWith(", …")) { named }
        assert(named.length < 800) { named.length }
    }

    @Test
    fun `a row from before model lists reads as every model of each allowed vendor`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(listOf("OpenAI", "groq"))

        val allowlist = service.current()

        assertEquals(setOf("openai", "groq"), allowlist.vendorIds)
        assertEquals(true, allowlist.configured)
        assertEquals(listOf("openai", "groq"), allowlist.filter(catalog).providers.map { it.id })
        assertEquals(3, allowlist.filter(catalog).providers.first().models.size)
    }

    @Test
    fun `never saved, saved empty or unreadable means every vendor and every model`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns null
        assertSame(catalog, VendorAllowlistService(profiles).current().filter(catalog))

        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(emptyList(), updatedAt = "2026-12-01T00:00:00Z")
        val empty = VendorAllowlistService(profiles).current()
        assertEquals(false, empty.configured)
        assertEquals("2026-12-01T00:00:00Z", empty.updatedAt)
        assertSame(catalog, empty.filter(catalog))

        coEvery { profiles.getVendorAllowlist() } throws RuntimeException("ddb down")
        assertSame(VendorAllowlist.OPEN, VendorAllowlistService(profiles).current())
    }

    @Test
    fun `the catalog customers see keeps allowed vendors, each narrowed to its model list`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(
            allowedVendors = listOf("openai", "anthropic"),
            vendorModels = mapOf("openai" to listOf("gpt-5.4"), "groq" to listOf("llama-4")),
        )

        val filtered = service.current().filter(catalog)

        assertEquals(listOf("openai", "anthropic"), filtered.providers.map { it.id })
        assertEquals(listOf("gpt-5.4"), filtered.providers[0].models.map { it.name })
        assertEquals(listOf("claude-opus-5-5", "claude-haiku-5-5"), filtered.providers[1].models.map { it.name })
        assertEquals(mapOf("openai" to setOf("gpt-5.4")), service.current().models, "a hidden vendor's list is dropped")
    }

    @Test
    fun `the model picker's lists are narrowed by the stored vendor names, legacy vendors included`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(
            allowedVendors = listOf("openai", "anthropic", "groq"),
            vendorModels = mapOf("anthropic" to listOf("claude-opus-5-5"), "groq" to listOf("llama-4")),
        )

        val lists = service.current().filterModelLists(
            listOf(
                AIVendorModelList(AIVendor.OPENAI, listOf("gpt-5.4", "whisper-1")),
                AIVendorModelList(AIVendor.CLAUDE, listOf("claude-opus-5-5", "claude-haiku-5-5")),
                AIVendorModelList(AIVendor.of("groq"), listOf("llama-4", "mixtral")),
            )
        )

        assertEquals(
            listOf(listOf("gpt-5.4", "whisper-1"), listOf("claude-opus-5-5"), listOf("llama-4")),
            lists.map { it.modelsList }
        )
    }

    @Test
    fun `a model list the catalog no longer has any of shows every model rather than none`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(
            allowedVendors = listOf("openai", "anthropic"),
            vendorModels = mapOf("openai" to listOf("gpt-3-retired"), "anthropic" to listOf("claude-opus-5-5", "claude-2-retired")),
        )
        val allowlist = service.current()

        val filtered = allowlist.filter(catalog)
        assertEquals(3, filtered.providers[0].models.size)
        assertEquals(listOf("claude-opus-5-5"), filtered.providers[1].models.map { it.name })
        val lists = allowlist.filterModelLists(listOf(AIVendorModelList(AIVendor.OPENAI, listOf("gpt-5.4", "gpt-5.4-mini"))))
        assertEquals(listOf("gpt-5.4", "gpt-5.4-mini"), lists.single().modelsList)
    }

    @Test
    fun `the allowlist is read once per cache window and a save drops the cached copy`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(listOf("openai"))

        repeat(3) { service.current() }
        coVerify(exactly = 1) { profiles.getVendorAllowlist() }

        service.save(listOf(AllowedVendor("groq")), catalog, "CU-ADMIN")
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(listOf("groq"))
        assertEquals(setOf("groq"), service.current().vendorIds)
        assertEquals(true, service.isAllowed(AIVendor.of("groq")))
        assertEquals(false, service.isAllowed(AIVendor.OPENAI))
    }

    @Test
    fun `the admin page's read skips the cache, refreshes it, and fails rather than reading as all-allowed`() = runTest {
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(listOf("openai"))
        service.current()
        coEvery { profiles.getVendorAllowlist() } returns StoredVendorAllowlist(listOf("groq"))

        assertEquals(setOf("groq"), service.fresh().vendorIds)
        assertEquals(setOf("groq"), service.current().vendorIds)
        coVerify(exactly = 2) { profiles.getVendorAllowlist() }

        coEvery { profiles.getVendorAllowlist() } throws RuntimeException("ddb down")
        assertFailsWith<RuntimeException> { service.fresh() }
    }
}
