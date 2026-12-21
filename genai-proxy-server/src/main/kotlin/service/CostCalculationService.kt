package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.ModelShare
import com.genflowly.models.OtherKeysUsage
import com.genflowly.models.retrieval.ModelUsage
import com.genflowly.observability.Metrics
import com.genflowly.observability.metricVendor
import mu.KotlinLogging
import kotlin.math.roundToLong

private val logger = KotlinLogging.logger {}

/**
 * The vendor-reported token counts for one generation turn, in the vendors'
 * own billing buckets.
 *
 * Text-only turns carry the langchain-normalized totals: [inputTokens]
 * INCLUDES the [cacheReadTokens] and [tokensWrittenToCache] subsets.
 *
 * A text turn on an audio model reports the audio share of each side as
 * [audioInputTokens] (part of [inputTokens], never cached) and
 * [audioOutputTokens] (part of [outputTokens]), priced at the audio rates.
 *
 * Voice turns additionally carry the modality breakdown ([inputTextTokens]
 * etc.); there, input_*_tokens include the cached_*_tokens subsets, matching
 * the OpenAI Realtime / Gemini Live usage payloads.
 */
data class TokenUsageBreakdown(
    val inputTokens: Int?,
    val outputTokens: Int?,
    val cacheReadTokens: Int? = null,
    val tokensWrittenToCache: Int? = null,
    val audioInputTokens: Int? = null,
    val audioOutputTokens: Int? = null,
    val inputTextTokens: Int? = null,
    val inputAudioTokens: Int? = null,
    val cachedTextTokens: Int? = null,
    val cachedAudioTokens: Int? = null,
    val outputTextTokens: Int? = null,
    val outputAudioTokens: Int? = null
)

/**
 * Computes the exact USD cost of a generation turn: the vendor-reported token
 * buckets priced at the AIModelCatalog rates (USD per 1M tokens). This is the
 * same arithmetic the vendors' own billing dashboards apply — no vendor API
 * returns a dollar amount per request.
 *
 * Returns null (never a guess) when the model has no catalog pricing; the
 * catalog is refreshed daily from the live LiteLLM price map and can be
 * corrected through the admin panel.
 */
class CostCalculationService(
    private val modelCatalogService: ModelCatalogService
) {

    suspend fun computeCostUsd(vendor: AIVendor, model: String, usage: TokenUsageBreakdown): Double? =
        cost(vendor, model, usage, counted = true)

    /**
     * The tokens of [parts] (a turn's calls on platform keys other than its own, see
     * [com.genflowly.models.Message.usageOnOtherKeys]) and their cost, each part at its model's rates; the cost
     * is null when a part has no catalog pricing. Null for no parts. Those calls are already
     * in the turn's cost, so nothing here adds to the cost metrics.
     */
    suspend fun otherKeysUsage(parts: List<ModelUsage>): OtherKeysUsage? {
        if (parts.isEmpty()) return null
        var costUsd: Double? = 0.0
        for (part in parts) {
            if (part.inputTokens == 0 && part.outputTokens == 0) continue
            val partCost = cost(
                AIVendor.of(part.vendor), part.model,
                TokenUsageBreakdown(
                    inputTokens = part.inputTokens,
                    outputTokens = part.outputTokens,
                    cacheReadTokens = part.tokensReadFromCache,
                    tokensWrittenToCache = part.tokensWrittenToCache,
                ),
                counted = false,
            )
            costUsd = if (partCost == null) null else costUsd?.plus(partCost)
        }
        return OtherKeysUsage(
            inputTokens = parts.sumOf { it.inputTokens.toLong() },
            outputTokens = parts.sumOf { it.outputTokens.toLong() },
            cacheReadTokens = parts.sumOf { it.tokensReadFromCache.toLong() },
            cacheWriteTokens = parts.sumOf { it.tokensWrittenToCache.toLong() },
            costUsd = costUsd?.let { (it * 1e10).roundToLong() / 1e10 },
        )
    }

    /** [computeCostUsd]; [counted] adds the result to the cost metrics, as only a turn's own total does. */
    private suspend fun cost(vendor: AIVendor, model: String, usage: TokenUsageBreakdown, counted: Boolean): Double? {
        if ((usage.inputTokens ?: 0) == 0 && (usage.outputTokens ?: 0) == 0) return null

        val entry = modelCatalogService.getCatalogEntry(vendor, model)
        if (entry?.inputCostPerMTok == null && entry?.outputCostPerMTok == null) {
            if (counted) {
                // Alarmed on: these turns are silently missing from cost tracking.
                Metrics.count(
                    "llm_cost_unpriced_total",
                    1.0,
                    "vendor" to vendor.metricVendor(), "model" to model,
                )
                logger.warn { "No catalog pricing for ${vendor.name}/$model — costUsd not computed" }
            }
            return null
        }

        val inRate = entry.inputCostPerMTok ?: 0.0
        val outRate = entry.outputCostPerMTok ?: 0.0
        // Missing cache rates fall back to the base input rate (never cheaper
        // than reality); missing audio rates fall back to the text rates.
        val cacheReadRate = entry.cacheReadCostPerMTok ?: inRate
        val cacheWriteRate = entry.cacheWriteCostPerMTok ?: inRate
        val inAudioRate = entry.inputAudioCostPerMTok ?: inRate
        val outAudioRate = entry.outputAudioCostPerMTok ?: outRate
        val cacheReadAudioRate = entry.cacheReadAudioCostPerMTok ?: cacheReadRate

        val hasModalityBreakdown = listOf(
            usage.inputTextTokens, usage.inputAudioTokens,
            usage.outputTextTokens, usage.outputAudioTokens
        ).any { (it ?: 0) > 0 }

        val cost = if (hasModalityBreakdown) {
            val cachedText = usage.cachedTextTokens ?: 0
            val cachedAudio = usage.cachedAudioTokens ?: 0
            val freshText = ((usage.inputTextTokens ?: 0) - cachedText).coerceAtLeast(0)
            val freshAudio = ((usage.inputAudioTokens ?: 0) - cachedAudio).coerceAtLeast(0)
            perMTok(freshText, inRate) +
                perMTok(freshAudio, inAudioRate) +
                perMTok(cachedText, cacheReadRate) +
                perMTok(cachedAudio, cacheReadAudioRate) +
                perMTok(usage.outputTextTokens ?: 0, outRate) +
                perMTok(usage.outputAudioTokens ?: 0, outAudioRate)
        } else {
            val cacheRead = usage.cacheReadTokens ?: 0
            val cacheWrite = usage.tokensWrittenToCache ?: 0
            val uncached = ((usage.inputTokens ?: 0) - cacheRead - cacheWrite).coerceAtLeast(0)
            val audioIn = (usage.audioInputTokens ?: 0).coerceIn(0, uncached)
            val audioOut = (usage.audioOutputTokens ?: 0).coerceIn(0, (usage.outputTokens ?: 0).coerceAtLeast(0))
            val fresh = uncached - audioIn
            perMTok(fresh, inRate) +
                perMTok(audioIn, inAudioRate) +
                perMTok(cacheRead, cacheReadRate) +
                perMTok(cacheWrite, cacheWriteRate) +
                perMTok((usage.outputTokens ?: 0) - audioOut, outRate) +
                perMTok(audioOut, outAudioRate)
        }

        // 10 decimal places — far below a micro-cent, avoids float noise in DDB
        val rounded = (cost * 1e10).roundToLong() / 1e10
        // One emission point covers every caller (non-streaming, streaming,
        // voice) — the exact-cost counter behind the spend dashboards/alarms.
        if (counted) {
            Metrics.count(
                "llm_cost_usd_total",
                rounded,
                "vendor" to vendor.metricVendor(), "model" to model,
            )
        }
        return rounded
    }

    /**
     * A turn's cost, and the turn split by model ([ModelShare]s, its own model
     * first, a model with no tokens left out); [shares] is empty when the turn
     * ran on its own model alone.
     */
    data class TurnCost(val costUsd: Double?, val reasoningCostUsd: Double?, val shares: List<ModelShare>)

    /**
     * A turn's cost when part of it may have run on other models ([byModel]: a
     * helper, a For each vendor, a step with its own model): each model's share
     * at its own rates, the rest at the turn's. Every share goes to the cost
     * metrics under its own vendor and model (an unpriced one to
     * `llm_cost_unpriced_total`), as the usage rollup files it. The turn's
     * [TurnCost.costUsd] (and reasoning cost) is null when a share is unpriced:
     * never a partial sum.
     */
    suspend fun turnCost(
        vendor: AIVendor,
        model: String,
        usage: TokenUsageBreakdown,
        reasoningTokens: Int?,
        byModel: List<ModelUsage>,
    ): TurnCost {
        val others = byModel.groupBy { AIVendor.of(it.vendor) to it.model }
            .filterKeys { it != vendor to model }
            .map { (owner, parts) ->
                Triple(
                    owner,
                    TokenUsageBreakdown(
                        inputTokens = parts.sumOf { it.inputTokens },
                        outputTokens = parts.sumOf { it.outputTokens },
                        cacheReadTokens = parts.sumOf { it.tokensReadFromCache },
                        tokensWrittenToCache = parts.sumOf { it.tokensWrittenToCache },
                    ),
                    parts.sumOf { it.reasoningTokens },
                )
            }
        fun rest(total: Int?, bucket: (TokenUsageBreakdown) -> Int?) =
            ((total ?: 0) - others.sumOf { bucket(it.second) ?: 0 }).coerceAtLeast(0)
        val own = if (others.isEmpty()) usage else TokenUsageBreakdown(
            inputTokens = rest(usage.inputTokens) { it.inputTokens },
            outputTokens = rest(usage.outputTokens) { it.outputTokens },
            cacheReadTokens = rest(usage.cacheReadTokens) { it.cacheReadTokens },
            tokensWrittenToCache = rest(usage.tokensWrittenToCache) { it.tokensWrittenToCache },
            audioInputTokens = usage.audioInputTokens,
            audioOutputTokens = usage.audioOutputTokens,
        )
        val ownReasoning = ((reasoningTokens ?: 0) - others.sumOf { it.third }).coerceAtLeast(0)

        val shares = (listOf(Triple(vendor to model, own, ownReasoning)) + others).mapNotNull { (owner, tokens, reasoning) ->
            val billed = (tokens.inputTokens ?: 0) + (tokens.outputTokens ?: 0) > 0
            if (!billed && reasoning == 0) return@mapNotNull null
            ModelShare(
                vendor = owner.first,
                model = owner.second,
                inputTokens = tokens.inputTokens ?: 0,
                outputTokens = tokens.outputTokens ?: 0,
                cacheReadTokens = tokens.cacheReadTokens ?: 0,
                cacheWriteTokens = tokens.tokensWrittenToCache ?: 0,
                reasoningTokens = reasoning,
                costUsd = if (billed) cost(owner.first, owner.second, tokens, counted = true) else null,
                reasoningCostUsd = computeReasoningCostUsd(owner.first, owner.second, reasoning),
            )
        }
        fun total(of: List<ModelShare>, part: (ModelShare) -> Double?): Double? {
            if (of.isEmpty()) return null
            val parts = of.map { part(it) ?: return null }
            return (parts.sum() * 1e10).roundToLong() / 1e10
        }
        return TurnCost(
            costUsd = total(shares.filter { it.inputTokens + it.outputTokens > 0 }) { it.costUsd },
            reasoningCostUsd = total(shares.filter { it.reasoningTokens > 0 }) { it.reasoningCostUsd },
            shares = if (others.isEmpty()) emptyList() else shares,
        )
    }

    /**
     * USD spent on reasoning/thinking tokens alone. These are a subset of the
     * output bucket (already inside computeCostUsd's total — never add the
     * two), priced at the output rate like any other output token. Null when
     * no reasoning tokens were reported or the model has no output pricing.
     */
    suspend fun computeReasoningCostUsd(vendor: AIVendor, model: String, reasoningTokens: Int?): Double? {
        if (reasoningTokens == null || reasoningTokens == 0) return null
        val outRate = modelCatalogService.getCatalogEntry(vendor, model)?.outputCostPerMTok ?: return null
        return (perMTok(reasoningTokens, outRate) * 1e10).roundToLong() / 1e10
    }

    private fun perMTok(tokens: Int, ratePerMTok: Double): Double =
        tokens * ratePerMTok / 1_000_000.0
}
