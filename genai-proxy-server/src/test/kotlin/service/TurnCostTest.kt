package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.ModelShare
import com.genflowly.models.OtherKeysUsage
import com.genflowly.models.retrieval.ModelUsage
import io.mockk.coEvery
import com.genflowly.observability.Metrics
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/** A turn with a helper or a For each vendor on another model: each part at its own model's rates. */
class TurnCostTest {

    private val catalog = mockk<ModelCatalogService>().also { c ->
        coEvery { c.getCatalogEntry(AIVendor.OPENAI, "gpt-5.4-nano") } returns
            ModelCatalogEntry("gpt-5.4-nano", null, null, inputCostPerMTok = 1.0, outputCostPerMTok = 2.0)
        coEvery { c.getCatalogEntry(AIVendor.of("xai"), "grok-4.3") } returns
            ModelCatalogEntry("grok-4.3", null, null, inputCostPerMTok = 10.0, outputCostPerMTok = 20.0)
        coEvery { c.getCatalogEntry(AIVendor.of("xai"), "grok-unpriced") } returns null
        coEvery { c.getCatalogEntry(AIVendor.OPENAI, "gpt-audio") } returns ModelCatalogEntry(
            "gpt-audio", null, null, inputCostPerMTok = 2.0, outputCostPerMTok = 8.0,
            cacheReadCostPerMTok = 0.5, inputAudioCostPerMTok = 32.0, outputAudioCostPerMTok = 64.0,
        )
    }
    private val costs = CostCalculationService(catalog)
    private val turn = TokenUsageBreakdown(inputTokens = 3_000_000, outputTokens = 1_000_000)

    @Test
    fun `the helper's tokens are priced at its model, the rest at the turn's`() = runTest {
        val helper = ModelUsage("xai", "grok-4.3", inputTokens = 1_000_000, outputTokens = 500_000)

        // Turn's own: 2M in × $1 + 0.5M out × $2 = $3; helper: 1M × $10 + 0.5M × $20 = $20.
        val split = costs.turnCost(AIVendor.OPENAI, "gpt-5.4-nano", turn, null, listOf(helper))
        assertEquals(23.0, split.costUsd)
        assertEquals(
            listOf(
                ModelShare(AIVendor.OPENAI, "gpt-5.4-nano", 2_000_000, 500_000, costUsd = 3.0),
                ModelShare(AIVendor.of("xai"), "grok-4.3", 1_000_000, 500_000, costUsd = 20.0),
            ),
            split.shares,
        )
        // Without the breakdown it was all at the turn's rates: 3M × $1 + 1M × $2, and there's nothing to split.
        val whole = costs.turnCost(AIVendor.OPENAI, "gpt-5.4-nano", turn, null, emptyList())
        assertEquals(5.0, whole.costUsd)
        assertEquals(emptyList(), whole.shares)
    }

    @Test
    fun `a part on a model with no pricing leaves the turn unpriced, never a guess`() = runTest {
        val part = ModelUsage("xai", "grok-unpriced", inputTokens = 1_000, outputTokens = 10)
        assertNull(costs.turnCost(AIVendor.OPENAI, "gpt-5.4-nano", turn, null, listOf(part)).costUsd)
    }

    @Test
    fun `reasoning on a part with no pricing leaves the reasoning cost unpriced too`() = runTest {
        val part = ModelUsage("xai", "grok-unpriced", 0, 0, reasoningTokens = 10)
        assertNull(costs.turnCost(AIVendor.OPENAI, "gpt-5.4-nano", turn, 500, listOf(part)).reasoningCostUsd)
    }

    @Test
    fun `a chat turn's audio share of each side is priced at the audio rates`() = runTest {
        val audioTurn = TokenUsageBreakdown(
            inputTokens = 3_000_000, outputTokens = 2_000_000, cacheReadTokens = 1_000_000,
            audioInputTokens = 1_000_000, audioOutputTokens = 1_000_000,
        )
        // In: 1M text × $2 + 1M audio × $32 + 1M cached × $0.5; out: 1M text × $8 + 1M audio × $64.
        assertEquals(106.5, costs.turnCost(AIVendor.OPENAI, "gpt-audio", audioTurn, null, emptyList()).costUsd)
        // Without audio buckets the same turn is all at the text rates.
        assertEquals(
            20.5,
            costs.turnCost(AIVendor.OPENAI, "gpt-audio", audioTurn.copy(audioInputTokens = null, audioOutputTokens = null), null, emptyList()).costUsd
        )
    }

    @Test
    fun `reasoning tokens are split the same way`() = runTest {
        val helper = ModelUsage("xai", "grok-4.3", 0, 0, reasoningTokens = 100_000)
        // Own 400k × $2 + helper 100k × $20.
        assertEquals(2.8, costs.turnCost(AIVendor.OPENAI, "gpt-5.4-nano", turn, 500_000, listOf(helper)).reasoningCostUsd)
    }

    @Test
    fun `each priced model's share is in the cost metrics under its vendor and model, whatever the parts' order`() = runTest {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
        val parts = listOf(
            ModelUsage("xai", "grok-unpriced", inputTokens = 1_000_000, outputTokens = 0),
            ModelUsage("xai", "grok-4.3", inputTokens = 1_000_000, outputTokens = 500_000),
        )

        val split = costs.turnCost(AIVendor.OPENAI, "gpt-5.4-nano", turn, null, parts)
        assertNull(split.costUsd)

        fun counted(name: String, vendor: String, model: String) =
            registry.find(name).tags("vendor", vendor, "model", model).counter()?.count()
        // Own: 1M in × $1 + 0.5M out × $2; grok-4.3: 1M × $10 + 0.5M × $20.
        assertEquals(2.0, counted("llm_cost_usd_total", "openai", "gpt-5.4-nano"))
        assertEquals(20.0, counted("llm_cost_usd_total", "xai", "grok-4.3"))
        assertEquals(1.0, counted("llm_cost_unpriced_total", "xai", "grok-unpriced"))
        // The rollup files the same costs under the same vendor and model.
        assertEquals(
            listOf(Triple("OPENAI", "gpt-5.4-nano", 2.0), Triple("xai", "grok-unpriced", null), Triple("xai", "grok-4.3", 20.0)),
            split.shares.map { Triple(it.vendor.name, it.model, it.costUsd) },
        )
    }

    @Test
    fun `calls on other platform keys are summed and priced at their models, without adding to the cost metrics`() = runTest {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
        val parts = listOf(
            ModelUsage("xai", "grok-4.3", inputTokens = 100_000, outputTokens = 50_000, tokensReadFromCache = 10, tokensWrittenToCache = 5),
            ModelUsage("openai", "gpt-5.4-nano", inputTokens = 1_000_000, outputTokens = 0),
        )

        // xai: 0.1M × $10 + 0.05M × $20 = $2; openai: 1M × $1 = $1.
        assertEquals(OtherKeysUsage(1_100_000, 50_000, 10, 5, 3.0), costs.otherKeysUsage(parts))
        assertNull(costs.otherKeysUsage(emptyList()))
        assertNull(costs.otherKeysUsage(listOf(ModelUsage("xai", "grok-unpriced", 10, 1)))!!.costUsd)
        val scraped = registry.scrape()
        assertFalse("llm_cost_usd_total" in scraped, scraped)
        assertFalse("llm_cost_unpriced_total" in scraped, scraped)
    }
}
