package com.genflowly.models.api

import com.genflowly.models.ModelCostShare
import kotlinx.serialization.Serializable

/** Token usage + exact cost for a single message (GET /api/v1/message/usage). */
@Serializable
data class MessageUsageResponse(
    val inputTokens: Int? = null,
    val outputTokens: Int? = null,
    val totalTokens: Int? = null,
    val tokensReadFromCache: Int? = null,
    /** Reasoning/thinking tokens — a subset of outputTokens, not additional to it. */
    val reasoningTokens: Int? = null,
    val costUsd: Double? = null,
    /** USD spent on the reasoning subset — already included in costUsd, never add the two. */
    val reasoningCostUsd: Double? = null,
    /**
     * The turn split by model when it also ran on others (a helper, a For each
     * vendor, a step with its own model), its own model first; the totals
     * above stay the whole turn's. Null when it ran on one model.
     */
    val usageByModel: List<ModelCostShare>? = null
)
