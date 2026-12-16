package com.genflowly.models.api

import kotlinx.serialization.Serializable

/**
 * GET /api/v1/admin/customers/usage: one customer's usage between [from]
 * and [to] (UTC dates, both inclusive), from their CustomerAIUsage rollup.
 * Usage only, never content. Web search dollars are estimates from the
 * rate card; vector DB carries counts only. Buckets a turn did not report
 * (and every bucket before it was tracked) read as 0.
 */
@Serializable
data class AdminCustomerUsageResponse(
    val customerId: String,
    val from: String,
    val to: String,
    val totals: AdminUsageTotals,
    /** One row per LLM vendor and model, most expensive first. */
    val llm: List<AdminLlmUsage>,
    /** One row per embedding vendor and model, most expensive first. */
    val embeddings: List<AdminEmbeddingUsage>,
    /** One row per vector DB operation, most frequent first. */
    val vectorDb: List<AdminVectorDbUsage>,
    /** One row per web search depth. */
    val webSearch: List<AdminWebSearchUsage>,
    /** One row per UTC date and category that has usage, oldest first. */
    val byDay: List<AdminUsageDay>,
    /** Every vendor-named bucket seen in [llm], sorted: the table's extra columns. */
    val extraBuckets: List<String>,
)

@Serializable
data class AdminUsageTotals(
    /** LLM + embeddings + the web search estimate. */
    val costUsd: Double,
    val llmCostUsd: Double,
    val embeddingCostUsd: Double,
    /** An estimate from the rate card, never a vendor bill. */
    val webSearchCostUsd: Double,
    val llmRequests: Long,
    val llmTokens: Long,
    val embeddingCalls: Long,
    val embeddingTokens: Long,
    val vectorDbOperations: Long,
    val webSearches: Long,
    val webSearchCredits: Long,
)

/** Every bucket of one LLM vendor and model. Cache, reasoning and audio tokens are parts of input or output. */
@Serializable
data class AdminLlmUsage(
    val vendor: String,
    val model: String,
    val requests: Long,
    val inputTokens: Long,
    val outputTokens: Long,
    val totalTokens: Long,
    val cacheReadTokens: Long,
    val cacheWriteTokens: Long,
    val reasoningTokens: Long,
    val audioInputTokens: Long,
    val audioOutputTokens: Long,
    /** The vendor-named buckets, by the vendor's name. */
    val extra: Map<String, Long>,
    val costUsd: Double,
    /** The part of [costUsd] spent on reasoning tokens. */
    val reasoningCostUsd: Double,
)

@Serializable
data class AdminEmbeddingUsage(
    val vendor: String,
    val model: String,
    /** Vendor API calls (a batch job counts the requests it served). */
    val calls: Long,
    val tokens: Long,
    val costUsd: Double,
)

/** One vector DB operation (the MilvusClient method) and how often it ran; no dollars. */
@Serializable
data class AdminVectorDbUsage(
    val vendor: String,
    val operation: String,
    val count: Long,
)

@Serializable
data class AdminWebSearchUsage(
    val vendor: String,
    val depth: String,
    val searches: Long,
    val credits: Long,
    /** Credits × the rate card's rate for [depth]. */
    val costUsd: Double,
    val isEstimate: Boolean = true,
)

/**
 * One UTC date of one category: [count] is requests (llm), calls
 * (embedding), operations (vector_db) or searches (web_search); [tokens]
 * only for llm and embedding; [costUsd] absent for vector_db (an estimate
 * for web_search).
 */
@Serializable
data class AdminUsageDay(
    val date: String,
    val category: String,
    val count: Long,
    val tokens: Long? = null,
    val costUsd: Double? = null,
)
