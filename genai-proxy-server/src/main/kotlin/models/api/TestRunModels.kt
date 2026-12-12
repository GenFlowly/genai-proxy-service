package com.genflowly.models.api

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** A test run kept with its agent: what was asked, what ran it and how it went. */
@Serializable
data class SavedTestRun(
    /** The run's key within its agent ("<startedAt>#<runId>"), newest sorting last. */
    val id: String,
    val graphId: String,
    val question: String,
    /** The agent version it ran. */
    val version: Int,
    /** It ran the person's draft, which started from [version]. */
    val draft: Boolean = false,
    val vendor: String,
    val model: String,
    val startedAt: String,
    val durationMs: Long? = null,
    /** done, stopped or failed. */
    val status: String,
    val inputTokens: Long? = null,
    val outputTokens: Long? = null,
    val costUsd: Double? = null,
)

@Serializable
data class SavedTestRunsResponse(val runs: List<SavedTestRun>)

/** A saved run with its response and its activity log, as it ran. */
@Serializable
data class SavedTestRunDetail(
    val run: SavedTestRun,
    val response: String,
    /** The run's activity events, in order. */
    val activity: List<JsonElement> = emptyList(),
    val error: String? = null,
    val stopReason: String? = null,
    /** Each llm step's full system message, prompt and response, by step id; null when none sent any. */
    val details: JsonObject? = null,
)

@Serializable
data class DeletedTestRunsResponse(val deleted: Int)
