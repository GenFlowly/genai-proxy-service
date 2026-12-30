package com.genflowly.service

import com.genflowly.messages.SearchMessage
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.CustomerEntitlements
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.EmbeddingModelCatalogRepository
import com.genflowly.repository.ProbedModels
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * Entitlements follow the stored credentials: a vector DB connection, an
 * embedding key that can embed, and a web search key. A profile from before
 * the flags gets them derived once and saved.
 */
class CustomerEntitlementServiceTest {

    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val credentials = mockk<CustomerCredentialsRepository>()
    private val catalog = mockk<EmbeddingModelCatalogRepository>()
    private val service = CustomerEntitlementService(profiles, credentials, catalog, path = EmbeddingPath(byTheIndex = false))

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun stored(
        vectorDb: Boolean = false,
        keys: List<Map<String, AttributeValue>> = emptyList(),
        webSearch: Map<String, AttributeValue>? = null,
        rejectedByProbe: Set<String> = emptySet(),
    ) {
        coEvery { credentials.hasVectorDBConfig("CU1") } returns vectorDb
        coEvery { credentials.getCustomerVendorItems("CU1") } returns keys
        coEvery { credentials.getCustomerToolCredentials("CU1", "WEB_SEARCH") } returns webSearch
        coEvery { catalog.getProbed("CU1", any()) } answers {
            if (secondArg<String>() in rejectedByProbe) ProbedModels(emptyList(), null, "fp", authFailed = true) else null
        }
    }

    private fun key(vendor: String, valid: Boolean? = null) = buildMap {
        put("aiVendor", s(vendor))
        put("apiKey", s("enc-$vendor"))
        valid?.let { put("isAPIKeyValid", AttributeValue.builder().bool(it).build()) }
    }

    @Test
    fun `stored flags are used as they are`() = runTest {
        coEvery { profiles.getEntitlements("CU1") } returns ALL_ENTITLEMENTS

        assertEquals(ALL_ENTITLEMENTS, service.get("CU1"))
        coVerify(exactly = 0) { credentials.hasVectorDBConfig(any()) }
        coVerify(exactly = 0) { profiles.saveEntitlements(any(), any()) }
    }

    @Test
    fun `a profile from before the flags gets them derived and saved`() = runTest {
        coEvery { profiles.getEntitlements("CU1") } returns null
        stored(vectorDb = true, keys = listOf(key("VOYAGE")), webSearch = mapOf("credentials" to s("enc")))

        assertEquals(ALL_ENTITLEMENTS, service.get("CU1"))
        coVerify { profiles.saveEntitlements("CU1", ALL_ENTITLEMENTS) }
    }

    @Test
    fun `only a valid key for a vendor that embeds, which the probe accepted, enables embedding`() = runTest {
        stored(keys = listOf(key("HUGGINGFACE"), key("CLAUDE")))
        assertEquals(false, service.refresh("CU1").isEmbeddingCreationEnabled)

        stored(keys = listOf(key("VOYAGE", valid = false)))
        assertEquals(false, service.refresh("CU1").isEmbeddingCreationEnabled)

        stored(keys = listOf(key("OPENAI")), rejectedByProbe = setOf("OPENAI"))
        assertEquals(false, service.refresh("CU1").isEmbeddingCreationEnabled)

        stored(keys = listOf(key("OPENAI")))
        assertEquals(true, service.refresh("CU1").isEmbeddingCreationEnabled)
    }

    @Test
    fun `web search settings saved without a key don't enable web search`() = runTest {
        stored(webSearch = mapOf("settings" to s("""{"max_searches_per_turn":"3"}""")))

        assertEquals(false, service.refresh("CU1").isWebSearchEnabled)
    }

    @Test
    fun `flags that can't be read are unknown, and nothing is said about the search`() = runTest {
        coEvery { profiles.getEntitlements("CU1") } throws IllegalStateException("throttled")

        assertNull(service.getOrNull("CU1"))
        assertNull(service.searchNotice("CU1", "keyword_only"))
    }

    @Test
    fun `a PAYGO customer indexes on the platform whatever they stored, and is not asked for a key`() = runTest {
        val accounts = mockk<CustomerAccountCache> { every { paygoEnabled } returns true }
        val withAccounts = CustomerEntitlementService(profiles, credentials, catalog, accounts, EmbeddingPath(byTheIndex = false))
        coEvery { profiles.getEntitlements("CU1") } returns CustomerEntitlements()

        coEvery { accounts.accountOf("CU1") } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        val paygo = withAccounts.get("CU1")
        assertEquals(true, paygo.canIndex)
        assertEquals(false, paygo.isWebSearchEnabled)
        assertNull(withAccounts.searchNotice("CU1", "keyword_only"))
        coVerify(exactly = 0) { profiles.saveEntitlements(any(), any()) }

        coEvery { accounts.accountOf("CU1") } returns CustomerAccount(AccountClass.BYOK, null)
        assertEquals(CustomerEntitlements(), withAccounts.get("CU1"))
        coEvery { accounts.accountOf("CU1") } returns CustomerAccount.UNCLASSIFIED
        assertEquals(CustomerEntitlements(), withAccounts.get("CU1"))
    }

    @Test
    fun `with PAYGO off a PAYGO customer gets their stored flags, with no class read`() = runTest {
        val accounts = mockk<CustomerAccountCache> { every { paygoEnabled } returns false }
        val off = CustomerEntitlementService(profiles, credentials, catalog, accounts, EmbeddingPath(byTheIndex = false))
        val stored = CustomerEntitlements(isVectorDbStoringEnabled = true)
        coEvery { profiles.getEntitlements("CU1") } returns stored

        assertEquals(stored, off.get("CU1"))
        assertEquals(SearchMessage.SEARCH_KEYWORD_ONLY, off.searchNotice("CU1", "keyword_only"))
        coVerify(exactly = 0) { accounts.accountOf(any()) }
    }

    @Test
    fun `a search by words alone says what a key adds to who lacks only that, and nothing else does`() = runTest {
        coEvery { profiles.getEntitlements("CU1") } returns CustomerEntitlements(isVectorDbStoringEnabled = true)
        assertEquals(SearchMessage.SEARCH_KEYWORD_ONLY, service.searchNotice("CU1", "keyword_only"))
        for (mode in listOf("hybrid", "semantic_only", null)) assertNull(service.searchNotice("CU1", mode))

        // A key alone would add nothing without a vector DB.
        coEvery { profiles.getEntitlements("CU1") } returns CustomerEntitlements()
        assertNull(service.searchNotice("CU1", "keyword_only"))

        // With a key, by words alone means the vendor or the cluster is away: no key would help.
        coEvery { profiles.getEntitlements("CU1") } returns
            CustomerEntitlements(isVectorDbStoringEnabled = true, isEmbeddingCreationEnabled = true)
        assertNull(service.searchNotice("CU1", "keyword_only"))
    }
}
