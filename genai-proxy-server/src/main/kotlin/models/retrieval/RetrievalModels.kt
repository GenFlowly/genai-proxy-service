package com.genflowly.models.retrieval

import com.genflowly.messages.ServerMessage
import com.genflowly.messages.errorResponse
import com.genflowly.models.AIVendor
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.TokenBuckets
import com.genflowly.service.KeyFailure
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Exchange types for the Python retrieval-server: streaming chunks, generation
 * results and the tool/image payload shapes shared between
 * RetrievalServerClient and its callers. Wire-format payloads that never leave
 * the client remain private to providers/RetrievalServerClient.kt.
 */

/**
 * Not a vendor reason: a durable run's stream was lost (the retrieval-server
 * stayed unreachable, or the run ended without its terminal event). Persisted
 * on the reply so the clients show an "interrupted" note with Regenerate.
 */
const val STOP_REASON_INTERRUPTED = "interrupted"

/** The activity event carrying one llm step's full texts, kept apart from the log ([StreamChunk.ActivityDetail]). */
const val ACTIVITY_STEP_DETAIL = "step.detail"

/** The live-only activity event with a running step's text so far ([StreamChunk.Activity.liveOnly]). */
const val ACTIVITY_STEP_TEXT = "step.text"

sealed class StreamChunk {
    data class Content(val text: String) : StreamChunk()
    /**
     * The generation round that just streamed ended in tool calls executed
     * in-graph — its streamed Content was a tool-call preamble ("Let me look
     * up…"), not answer text, and a fresh generation round follows. Consumers
     * accumulating Content into answer text must discard what they hold: the
     * orchestrator resets its persistence buffer, the web app clears the
     * visible text. The preamble survives in the activity log's llm step
     * (`reasoning`).
     */
    object ContentReset : StreamChunk()
    /**
     * The durable run crashed and DBOS reran it from the top: every event
     * relayed so far (text, activity, usage, tool calls, sources) belongs to
     * the abandoned attempt and is repeated by the rerun. Consumers discard
     * all of it; clients see it as a content reset. Only emitted on the
     * durable /runs stream.
     */
    object RunRestarted : StreamChunk()
    /**
     * The vendor's raw finish reason for the round that ended the turn
     * (end_turn / stop / max_tokens / refusal / content_filter / …), streamed
     * verbatim so the client can always show why generation stopped — a refusal
     * returns empty content, so without this it would look like a silent blank.
     * Persisted on the Message so it survives a reload.
     */
    data class StopReason(val reason: String) : StreamChunk()
    /**
     * Raw JSON of one activity event (contract v2, genai-engine
     * activity/schema.py): {"v","at","type",...}. The turn's events, in order,
     * are the thinking panel's data; persisted as Message.activityJson.
     * [liveOnly] marks an event clients see live but no log keeps
     * (`step.text`, a running step's text so far): it is relayed and never
     * persisted, neither on the message nor in a test run's record.
     */
    data class Activity(val json: String, val liveOnly: Boolean = false) : StreamChunk()
    /**
     * Raw JSON of one `step.detail` activity event: the full system message,
     * prompt and response of one llm step, too large and too private for the
     * activity log. Never relayed to a client and never in
     * Message.activityJson; the turn's details are kept apart, readable by
     * the message's author only.
     */
    data class ActivityDetail(val json: String) : StreamChunk()
    /** Raw JSON array of tool calls the model made: [{"id","name","args"}] */
    data class ToolCalls(val json: String) : StreamChunk()
    /**
     * Raw JSON array of files built-in tools produced during the turn (e.g.
     * generated PDFs), already stored in the attachments bucket:
     * [{"artifact_id","key","media_type","filename","size_bytes"}]. Emitted
     * when the graph's TOOL_EXECUTOR node completes.
     */
    data class GeneratedArtifacts(val json: String) : StreamChunk()
    /**
     * Raw JSON array of the sources backing the [n] citation markers in the
     * generated text: [{"index","title","url","origin","ref"?, ...}] (see
     * Message.webSourcesJson). Emitted when a TOOL_EXECUTOR round surfaces
     * citable tool sources (web_search, search_knowledge_base) and once more
     * at the end of the turn with the cited ones. Relayed untouched.
     */
    data class WebSources(val json: String) : StreamChunk()
    data class Usage(
        val inputTokens: Int,
        val outputTokens: Int,
        val totalTokens: Int,
        val tokensReadFromCache: Int,
        /** Prompt-cache write (cache_creation) tokens — billed at the cache-write rate. */
        val tokensWrittenToCache: Int = 0,
        /** Reasoning/thinking tokens — a subset of [outputTokens], billed at the output rate. */
        val reasoningTokens: Int = 0,
        /** The part of these tokens spent on models other than the turn's. */
        val byModel: List<ModelUsage> = emptyList(),
        /** Audio tokens of the prompt, a subset of [inputTokens]. */
        val audioInputTokens: Int = 0,
        /** Audio tokens of the reply, a subset of [outputTokens]. */
        val audioOutputTokens: Int = 0,
        /** Every other count the vendors reported, by the vendor's own name (see TokenBuckets). */
        val extraTokens: Map<String, Long> = emptyMap(),
        /** The part of these tokens that ran on platform keys the retrieval server picked itself. */
        val onOtherKeys: List<ModelUsage> = emptyList(),
    ) : StreamChunk()

    /**
     * Generation failed mid-stream: the retrieval server's concise,
     * user-facing description of the vendor error (quota exceeded, key
     * rejected, ...). errorType is its machine class (rate_limit, auth,
     * context_length, model_not_found, provider_error). [code] and [params]
     * name the message the apps translate; [detail] is the vendor's own words.
     */
    data class Error(
        val message: String,
        val errorType: String? = null,
        val code: String? = null,
        val params: Map<String, String> = emptyMap(),
        val detail: String? = null,
    ) : StreamChunk() {
        companion object {
            fun of(
                message: ServerMessage,
                errorType: String,
                params: Map<String, String> = emptyMap(),
                detail: String? = null,
            ): Error {
                val body = errorResponse(message, params, detail)
                return Error(body.error, errorType, body.code, body.params.orEmpty(), body.detail)
            }
        }
    }

    /**
     * A durable run paused on an in-graph interrupt() and is awaiting human /
     * client input (DURABLE_AGENTS_DBOS_PLAN §5.4). Raw JSON of the interrupt
     * payload: {"type","node","prompt",...}. Deliver the response via the runs
     * client's resume(). Only emitted on the durable /runs reattach stream.
     */
    data class AwaitingInput(val json: String) : StreamChunk() {
        /** For logs: the request's kind and id, never what it shows the person (a draft, a call's arguments, a question). */
        fun logSummary(): String {
            val request = runCatching { Json.parseToJsonElement(json) as? JsonObject }.getOrNull()
            fun field(key: String) = (request?.get(key) as? JsonPrimitive)?.contentOrNull
            return "type=${field("type")} request_id=${field("request_id")}"
        }
    }

    /**
     * Opens a durable run's stream for this client: the run to reattach to
     * after a dropped connection, the seq it replays after, and how long the
     * turn has been going ([elapsedMs], the activity log's `at` clock; null
     * before its first event or from an older retrieval server). Only emitted
     * on the durable /runs stream, once per client stream.
     */
    data class RunStarted(val runId: String, val fromSeq: Long, val elapsedMs: Long?) : StreamChunk()

    /**
     * The run_events seq of the event whose chunks follow. Carries no client
     * frame of its own: [NdjsonFramer] stamps it on the frames after it, so a
     * client can reattach from the last one it applied. Only emitted on the
     * durable /runs stream.
     */
    data class Position(val seq: Long) : StreamChunk()

    /**
     * The run's stream is open but quiet, mostly while the run waits on the
     * person: retrieval sends an SSE comment every few seconds. Relayed as a
     * bare space, which clients skip, so no idle timeout on either hop ends a
     * reply that is only waiting. Only emitted on the durable /runs stream.
     */
    object KeepAlive : StreamChunk()
}

/**
 * Map one retrieval-server SSE event object (the parsed JSON of a `data: {...}`
 * line) to a StreamChunk, or null when it carries no recognized event key (or
 * a recognized key with an empty/blank payload that should be skipped).
 *
 * Shared by the streaming `/retrieve` reader and the durable `/runs` reattach
 * stream: both transports emit the identical event vocabulary
 * (content / content_reset / stop_reason / activity / web_sources /
 * generated_artifacts / tool_calls / awaiting_input / error / usage). Key
 * precedence and the null/empty guards mirror the original inline reader exactly.
 * (`awaiting_input` is durable-runs-only — the /retrieve stream never emits it.)
 */
fun parseRetrievalEvent(jsonObj: JsonObject): StreamChunk? = when {
    jsonObj.containsKey("content") -> {
        val content = jsonObj["content"]?.jsonPrimitive?.content
        if (!content.isNullOrEmpty()) StreamChunk.Content(content) else null
    }
    jsonObj.containsKey("content_reset") -> StreamChunk.ContentReset
    jsonObj.containsKey("stop_reason") -> {
        val reason = jsonObj["stop_reason"]?.jsonPrimitive?.content
        if (!reason.isNullOrBlank()) StreamChunk.StopReason(reason) else null
    }
    jsonObj.containsKey("activity") -> {
        val event = jsonObj["activity"]
        if (event is JsonObject) {
            when ((event["type"] as? JsonPrimitive)?.contentOrNull) {
                ACTIVITY_STEP_DETAIL -> StreamChunk.ActivityDetail(event.toString())
                ACTIVITY_STEP_TEXT -> StreamChunk.Activity(event.toString(), liveOnly = true)
                else -> StreamChunk.Activity(event.toString())
            }
        } else null
    }
    jsonObj.containsKey("web_sources") -> {
        val webSources = jsonObj["web_sources"]
        if (webSources != null && webSources !is JsonNull) StreamChunk.WebSources(webSources.toString()) else null
    }
    jsonObj.containsKey("generated_artifacts") -> {
        val artifacts = jsonObj["generated_artifacts"]
        if (artifacts != null && artifacts !is JsonNull) StreamChunk.GeneratedArtifacts(artifacts.toString()) else null
    }
    jsonObj.containsKey("tool_calls") -> {
        val toolCalls = jsonObj["tool_calls"]
        if (toolCalls != null && toolCalls !is JsonNull) StreamChunk.ToolCalls(toolCalls.toString()) else null
    }
    jsonObj.containsKey("awaiting_input") -> {
        val payload = jsonObj["awaiting_input"]
        if (payload != null && payload !is JsonNull) StreamChunk.AwaitingInput(payload.toString()) else null
    }
    jsonObj.containsKey("error") -> {
        val message = jsonObj["error"]?.jsonPrimitive?.content
        if (!message.isNullOrBlank()) StreamChunk.Error(
            message = message,
            errorType = jsonObj["error_type"]?.jsonPrimitive?.content,
            code = (jsonObj["code"] as? JsonPrimitive)?.contentOrNull,
            params = (jsonObj["params"] as? JsonObject)
                ?.mapNotNull { (key, value) -> (value as? JsonPrimitive)?.contentOrNull?.let { key to it } }
                ?.toMap()
                .orEmpty(),
            detail = (jsonObj["detail"] as? JsonPrimitive)?.contentOrNull,
        ) else null
    }
    jsonObj.containsKey("usage") -> {
        val usageObj = jsonObj["usage"]!!.jsonObject
        StreamChunk.Usage(
            inputTokens = usageObj["input_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            outputTokens = usageObj["output_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            totalTokens = usageObj["total_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            tokensReadFromCache = usageObj["cache_read_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            tokensWrittenToCache = usageObj["cache_creation_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            reasoningTokens = usageObj["reasoning_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            byModel = usageByModel(usageObj),
            audioInputTokens = usageObj["audio_input_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            audioOutputTokens = usageObj["audio_output_tokens"]?.jsonPrimitive?.intOrNull ?: 0,
            extraTokens = usageExtras(usageObj),
            onOtherKeys = usageOnOtherKeys(usageObj),
        )
    }
    else -> null
}

/**
 * The usage payload's `extra` part: token counts the vendor reported under
 * its own names, as whole positive numbers with names [TokenBuckets] accepts.
 */
fun usageExtras(usage: JsonObject?): Map<String, Long> {
    val extra = usage?.get("extra") as? JsonObject ?: return emptyMap()
    return TokenBuckets.sanitize(
        extra.mapNotNull { (name, value) -> (value as? JsonPrimitive)?.longOrNull?.let { name to it } }.toMap()
    )
}

/**
 * Tokens a turn spent on a model other than its own: a helper, a For each
 * vendor, a step with its own model. Priced at that model's rates.
 */
data class ModelUsage(
    val vendor: String,
    val model: String,
    val inputTokens: Int,
    val outputTokens: Int,
    val tokensReadFromCache: Int = 0,
    val tokensWrittenToCache: Int = 0,
    val reasoningTokens: Int = 0,
)

/** The usage payload's `by_model` part: "provider/model" to that model's token buckets. */
fun usageByModel(usage: JsonObject?): List<ModelUsage> = modelParts(usage, "by_model")

/**
 * The usage payload's `other_keys` part, same shape as `by_model`: the calls of the run
 * that ran on a platform key the retrieval server's own pool picked (a helper or a step
 * on another vendor), which it adds to that key's usage itself. Empty from a retrieval
 * server that doesn't send it.
 */
fun usageOnOtherKeys(usage: JsonObject?): List<ModelUsage> = modelParts(usage, "other_keys")

private fun modelParts(usage: JsonObject?, part: String): List<ModelUsage> =
    (usage?.get(part) as? JsonObject)?.mapNotNull { (key, value) ->
        val buckets = value as? JsonObject ?: return@mapNotNull null
        val vendor = key.substringBefore('/')
        val model = key.substringAfter('/', "")
        if (vendor.isBlank() || model.isBlank()) return@mapNotNull null
        fun n(bucket: String) = buckets[bucket]?.jsonPrimitive?.intOrNull ?: 0
        ModelUsage(vendor, model, n("input_tokens"), n("output_tokens"), n("cache_read_tokens"),
            n("cache_creation_tokens"), n("reasoning_tokens"))
    }.orEmpty()

data class RetrievalResult(
    val text: String?,
    val inputTokens: Int?,
    val outputTokens: Int?,
    val totalTokens: Int?,
    val tokensReadFromCache: Int?,
    /** Prompt-cache write (cache_creation) tokens — billed at the cache-write rate. */
    val tokensWrittenToCache: Int? = null,
    /** Reasoning/thinking tokens — a subset of outputTokens, billed at the output rate. */
    val reasoningTokens: Int? = null,
    /** The part of these tokens spent on models other than the turn's. */
    val byModel: List<ModelUsage> = emptyList(),
    /** Audio tokens of the prompt, a subset of [inputTokens]. */
    val audioInputTokens: Int? = null,
    /** Audio tokens of the reply, a subset of [outputTokens]. */
    val audioOutputTokens: Int? = null,
    /** Every other count the vendors reported, by the vendor's own name (see TokenBuckets). */
    val extraTokens: Map<String, Long> = emptyMap(),
    /** The part of these tokens that ran on platform keys the retrieval server picked itself. */
    val onOtherKeys: List<ModelUsage> = emptyList(),
    /** JSON array of tool calls the model made, null when it answered directly */
    val toolCallsJson: String? = null,
    /** JSON array of artifacts built-in tools produced (see StreamChunk.GeneratedArtifacts) */
    val generatedArtifactsJson: String? = null,
    /**
     * User-facing reason the turn could not run (e.g. an attachment that could
     * not be decoded as an image), set instead of [text] when the
     * retrieval-server rejected the request with a readable message.
     */
    val errorMessage: String? = null,
    /**
     * Why a run produced nothing (an agent-graph run, or a non-streamed
     * turn): the retrieval server's or the vendor's error text, cut short.
     * Never shown.
     */
    val failure: String? = null,
    /** What the failed run says about the key it ran on. */
    val keyFailure: KeyFailure = KeyFailure.classify(failure),
    /** An agent-graph run failed because the vendor has no such model for this account. */
    val modelGone: Boolean = false,
)

/** Image reference passed to the retrieval-server, which fetches the bytes from S3 itself. */
@Serializable
data class ImageRef(
    @SerialName("s3_key") val s3Key: String,
    @SerialName("media_type") val mediaType: String
)

/**
 * Non-image document (PDF today) passed to the retrieval-server, which fetches
 * the bytes from S3 and feeds the model a native document block, page images,
 * or extracted text depending on the chosen model's capabilities. Carries the
 * display filename so the model and any error message can name the document.
 */
@Serializable
data class FileRef(
    @SerialName("s3_key") val s3Key: String,
    @SerialName("media_type") val mediaType: String,
    val filename: String? = null
)

@Serializable
data class ConversationMessage(
    val role: String,
    val content: String,
    val images: List<ImageRef> = emptyList(),
    /** Non-image documents (PDFs) the user attached on this turn; replayed as a
     *  lightweight note in later turns rather than re-sent in full. */
    val files: List<FileRef> = emptyList(),
    /** Assistant turns: [{"id","name","args"}] tool calls the model made */
    @SerialName("tool_calls") val toolCalls: kotlinx.serialization.json.JsonElement? = null,
    /** User turns: [{"tool_call_id","content"}] results the caller executed */
    @SerialName("tool_results") val toolResults: kotlinx.serialization.json.JsonElement? = null,
    /**
     * Assistant turns, from what the reply stored: the sources its [n] markers cite, the files
     * its tools produced and the lookups it ran. The retrieval server ends the replayed turn
     * with them, so a later turn can still tell what [2] was.
     */
    val sources: List<HistorySource> = emptyList(),
    @SerialName("file_names") val fileNames: List<String> = emptyList(),
    @SerialName("tools_run") val toolsRun: List<HistoryToolCall> = emptyList(),
)

/** One entry of a past reply's source list, as much of it as the replay names. */
@Serializable
data class HistorySource(
    val index: Int,
    val title: String = "",
    val url: String = "",
    /** web | knowledge | attachment | training */
    val origin: String? = null,
)

/** One tool call a past reply ran: the tool, and its query when it took one. */
@Serializable
data class HistoryToolCall(val name: String, val query: String? = null)

@Serializable
data class PayloadToolDefinition(
    val name: String,
    val description: String = "",
    val parameters: kotlinx.serialization.json.JsonObject? = null,
    val type: String? = null,
    val options: kotlinx.serialization.json.JsonObject? = null
)

@Serializable
data class PayloadToolResult(
    @SerialName("tool_call_id") val toolCallId: String,
    val content: String,
    val images: List<PayloadToolResultImage> = emptyList()
)

@Serializable
data class PayloadToolResultImage(
    val data: String? = null,
    @SerialName("s3_key") val s3Key: String? = null,
    @SerialName("media_type") val mediaType: String = "image/png",
    /** true when a base64 screenshot was stripped at persistence time (history replay) */
    val omitted: Boolean = false
)

/** Per-vendor model metadata as returned by the retrieval-server's /models/metadata. */
data class VendorModelMetadata(
    val vendor: AIVendor,
    val models: List<ModelCatalogEntry>,
    /** Non-null when the vendor fetch failed on the retrieval-server side. */
    val error: String? = null,
    /** The vendor rejected the key itself (HTTP 401/403), not a transient failure. */
    val authFailed: Boolean = false
)
