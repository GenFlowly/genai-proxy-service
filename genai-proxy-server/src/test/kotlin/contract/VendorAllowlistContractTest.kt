package com.genflowly.contract

import com.genflowly.DynamoDBConstants.AI_MODEL_CATALOG_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.api.AllowedVendor
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.ProviderModelInfo
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ModelCatalogRate
import com.genflowly.repository.ModelCatalogRepository
import com.genflowly.repository.StoredVendorAllowlist
import com.genflowly.service.VendorAllowlistService
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * The vendor allowlist item and the model catalog's per-vendor rates on
 * DynamoDB Local: saves in both shapes, a row written before model lists,
 * and the Query the allowlist page's model table reads.
 */
@Tag("contract")
class VendorAllowlistContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("VendorAllowlistContractTest")
    private val profiles = CustomerProfileRepository(ddb, logger)
    private val catalogRows = ModelCatalogRepository(ddb, logger)
    private val at = Instant.parse("2026-12-16T09:00:00Z")

    private val catalog = ProviderCatalogResponse(
        listOf(
            ProviderInfo("openai", "OpenAI", true, listOf(ProviderModelInfo("gpt-5.4", true), ProviderModelInfo("gpt-5.4-mini", true))),
            ProviderInfo("anthropic", "Anthropic", true, listOf(ProviderModelInfo("claude-opus-5-5", true))),
        )
    )

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE, AI_MODEL_CATALOG_TABLE)
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun rawItem(): Map<String, AttributeValue> =
        ddb.getItem { it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf(CUSTOMER_ID_KEY to s("SYSTEM#VENDOR_ALLOWLIST"))) }.item()

    @Test
    fun `nothing saved reads as null`() = runTest {
        assertNull(profiles.getVendorAllowlist())
    }

    @Test
    fun `model lists sit beside the vendor list, which keeps its original shape`() = runTest {
        profiles.saveVendorAllowlist(listOf("openai", "anthropic"), mapOf("openai" to listOf("gpt-5.4"), "anthropic" to emptyList()), "CU-ADMIN", at)

        assertEquals(
            StoredVendorAllowlist(listOf("openai", "anthropic"), mapOf("openai" to listOf("gpt-5.4")), at.toString(), "CU-ADMIN"),
            profiles.getVendorAllowlist()
        )
        val raw = rawItem()
        assertEquals(listOf("openai", "anthropic"), raw.getValue("allowedVendors").l().map { it.s() })
        assertEquals(setOf("openai"), raw.getValue("vendorModels").m().keys)
    }

    @Test
    fun `a save without model lists removes the ones saved before`() = runTest {
        profiles.saveVendorAllowlist(listOf("openai"), mapOf("openai" to listOf("gpt-5.4")), "CU-ADMIN", at)
        profiles.saveVendorAllowlist(listOf("openai"), emptyMap(), "CU-OTHER", at.plusSeconds(60))

        assertEquals(StoredVendorAllowlist(listOf("openai"), emptyMap(), at.plusSeconds(60).toString(), "CU-OTHER"), profiles.getVendorAllowlist())
        assertFalse("vendorModels" in rawItem())
    }

    @Test
    fun `a row saved before model lists reads as every model of each vendor`() = runTest {
        ddb.putItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).item(
                mapOf(
                    CUSTOMER_ID_KEY to s("SYSTEM#VENDOR_ALLOWLIST"),
                    "allowedVendors" to AttributeValue.builder().l(s("openai"), s("anthropic")).build(),
                    "updatedBy" to s("CU-OLD"),
                    "updatedAt" to s("2026-11-01T00:00:00Z"),
                )
            )
        }

        val allowlist = VendorAllowlistService(profiles).current()

        assertEquals(setOf("openai", "anthropic"), allowlist.vendorIds)
        assertEquals(emptyMap(), allowlist.models)
        assertEquals("CU-OLD", allowlist.updatedBy)
        assertEquals(listOf(2, 1), allowlist.filter(catalog).providers.map { it.models.size })
    }

    @Test
    fun `the service saves and reads back a model list per vendor`() = runTest {
        val service = VendorAllowlistService(profiles) { at }
        service.save(listOf(AllowedVendor("openai", listOf("gpt-5.4-mini")), AllowedVendor("anthropic")), catalog, "CU-ADMIN")

        val fresh = VendorAllowlistService(profiles).current()

        assertEquals(mapOf("openai" to setOf("gpt-5.4-mini")), fresh.models)
        assertEquals(listOf(listOf("gpt-5.4-mini"), listOf("claude-opus-5-5")), fresh.filter(catalog).providers.map { p -> p.models.map { it.name } })
        assertEquals(at.toString() to "CU-ADMIN", fresh.updatedAt to fresh.updatedBy)
    }

    @Test
    fun `a vendor's rates are one Query on its rows, with the time each was stored`() = runTest {
        catalogRows.saveModelCatalogEntries(
            "OPENAI",
            listOf(
                ModelCatalogEntry("gpt-5.4", 128_000, 1_050_000, 2.0, 12.0, cacheReadCostPerMTok = 0.2),
                ModelCatalogEntry("gpt-5.4-mini", null, null, 0.25, null),
            ),
            at,
        )
        catalogRows.saveModelCatalogEntries("CLAUDE", listOf(ModelCatalogEntry("claude-opus-5-5", 64_000, 1_000_000, 5.0, 25.0)), at)

        assertEquals(
            listOf(
                ModelCatalogRate("gpt-5.4", 1_050_000, 2.0, 12.0, at.toString()),
                ModelCatalogRate("gpt-5.4-mini", null, 0.25, null, at.toString()),
            ),
            catalogRows.listVendorRates("OPENAI")
        )
        assertEquals(emptyList(), catalogRows.listVendorRates("groq"))
    }
}
