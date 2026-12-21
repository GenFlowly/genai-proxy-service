package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.ModelCatalogEntry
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
        assertEquals(23.0, costs.computeTurnCostUsd(AIVendor.OPENAI, "gpt-5.4-nano", turn, listOf(helper)))
        // Without the breakdown it was all at the turn's rates: 3M × $1 + 1M × $2.
        assertEquals(5.0, costs.computeTurnCostUsd(AIVendor.OPENAI, "gpt-5.4-nano", turn, emptyList()))
    }

    @Test
    fun `a part on a model with no pricing leaves the turn unpriced, never a guess`() = runTest {
        val part = ModelUsage("xai", "grok-unpriced", inputTokens = 1_000, outputTokens = 10)
        assertNull(costs.computeTurnCostUsd(AIVendor.OPENAI, "gpt-5.4-nano", turn, listOf(part)))
    }

    @Test
    fun `reasoning on a part with no pricing leaves the reasoning cost unpriced too`() = runTest {
        val part = ModelUsage("xai", "grok-unpriced", 0, 0, reasoningTokens = 10)
        assertNull(costs.computeTurnReasoningCostUsd(AIVendor.OPENAI, "gpt-5.4-nano", 500, listOf(part)))
    }

    @Test
    fun `a chat turn's audio share of each side is priced at the audio rates`() = runTest {
        val audioTurn = TokenUsageBreakdown(
            inputTokens = 3_000_000, outputTokens = 2_000_000, cacheReadTokens = 1_000_000,
            audioInputTokens = 1_000_000, audioOutputTokens = 1_000_000,
        )
        // In: 1M text × $2 + 1M audio × $32 + 1M cached × $0.5; out: 1M text × $8 + 1M audio × $64.
        assertEquals(106.5, costs.computeTurnCostUsd(AIVendor.OPENAI, "gpt-audio", audioTurn, emptyList()))
        // Without audio buckets the same turn is all at the text rates.
        assertEquals(
            20.5,
            costs.computeTurnCostUsd(AIVendor.OPENAI, "gpt-audio", audioTurn.copy(audioInputTokens = null, audioOutputTokens = null), emptyList())
        )
    }

    @Test
    fun `reasoning tokens are split the same way`() = runTest {
        val helper = ModelUsage("xai", "grok-4.3", 0, 0, reasoningTokens = 100_000)
        // Own 400k × $2 + helper 100k × $20.
        assertEquals(2.8, costs.computeTurnReasoningCostUsd(AIVendor.OPENAI, "gpt-5.4-nano", 500_000, listOf(helper)))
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
