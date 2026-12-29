package com.genflowly.models

import com.genflowly.models.AIVendor
import java.util.UUID
import kotlinx.serialization.Serializable

data class Message(
    val messageId: String = UUID.randomUUID().toString(),
    val conversationId: String,
    val text: String,
    /** Image attachments referenced by this message; bytes live in S3 */
    val attachments: List<AttachmentRef> = emptyList(),
    /**
     * Assistant messages: JSON array of tool calls the model made —
     * [{"id","name","args"}]. Needed to replay tool-use turns to the vendors.
     */
    val toolCallsJson: String? = null,
    /**
     * User messages: JSON array of caller-executed tool results —
     * [{"tool_call_id","content"}] — answering the previous assistant's calls.
     */
    val toolResultsJson: String? = null,
    /**
     * Assistant messages: JSON array of the sources backing the [n] citation
     * markers in the text, the reply's one citation store —
     * [{"index","title","url","origin","ref"?, ...}]. `origin` is web,
     * knowledge (a note, conversation or email of the customer's; no url),
     * attachment or training (the model's own knowledge); `ref`
     * ({"type","key","messageId"?,"page"?}) names the item a source without
     * a page opens. Stored and served exactly as the retrieval server wrote
     * it. Null when the turn cited nothing.
     */
    val webSourcesJson: String? = null,
    val client: String,
    val role: String,
    val customerId: String,
    var sequence: Int? = 0,
    val systemPrompt: String,
    val aiConfig: List<AIConfig>,
    /** The message this one follows. A new prompt gets a stored one with its number ([com.genflowly.service.ConversationService.addMessageInConversation]). */
    var previousMessageId: String?,
    val instructionId: String? = null,
    val instructionVersion: String? = null,
    val inputTokens: Int? = null,
    val outputTokens: Int? = null,
    val totalTokens: Int? = null,
    val tokensReadFromCache: Int? = null,
    /** Prompt-cache write (cache_creation) tokens for this turn; billed at the cache-write rate. */
    val tokensWrittenToCache: Int? = null,
    /**
     * Reasoning/thinking tokens for this turn — a subset of [outputTokens]
     * (already included in it and in costUsd), broken out for spend
     * granularity. Null for pre-feature records and non-reasoning models.
     */
    val reasoningTokens: Int? = null,
    /** Audio tokens of the prompt, a subset of [inputTokens]. Null when the turn reported none. */
    val audioInputTokens: Int? = null,
    /** Audio tokens of the reply, a subset of [outputTokens]. Null when the turn reported none. */
    val audioOutputTokens: Int? = null,
    /**
     * Every other token count the vendor reported, keyed by the vendor's own
     * name (`accepted_prediction_tokens`, `cache_1h`, ...): rolled up as
     * `extra.<name>` beside the fixed buckets. Names are checked by
     * [TokenBuckets.sanitize].
     */
    val extraTokens: Map<String, Long> = emptyMap(),
    /**
     * Exact USD cost of this turn: the vendor-reported token buckets (text /
     * audio / cached, from the API response) priced at the AIModelCatalog
     * rates. Null when the model has no catalog pricing at persist time.
     */
    val costUsd: Double? = null,
    /**
     * USD spent on the [reasoningTokens] subset (output rate × reasoning
     * tokens). Already included in [costUsd] — never add the two.
     */
    val reasoningCostUsd: Double? = null,
    /**
     * Facts learned about the user from this exchange, written by the async
     * memory extraction: JSON [{"memoryId","text"},...]. null = extraction
     * still pending (or never triggered); "[]" = terminal, nothing learned.
     */
    val learnedFactsJson: String? = null,
    /**
     * Assistant messages: the turn's activity log, the retrieval server's
     * `activity` events in stream order (contract v2) — JSON
     * [{"v":2,"at","type",...}]. The thinking panel's data; clients reduce it
     * into steps, timings and sources. Null for user messages.
     */
    val activityJson: String? = null,
    /**
     * Assistant messages: the vendor's raw finish reason for the turn
     * (end_turn / stop / max_tokens / refusal / content_filter / …), streamed
     * as the "sr" chunk and persisted so a reload can still explain why
     * generation ended — a refusal has empty text, so this is the only record
     * of it. "cancelled" when the user stopped it (the text may be empty).
     * Null for user messages and records predating the feature.
     */
    val stopReason: String? = null,
    /**
     * Assistant messages: how the turn failed, when it did — the stream's error as JSON
     * {"error","code","params","detail"}, the apps translating it by its code. A failed turn
     * is saved even with no text, so a reload still says what happened. Null otherwise.
     */
    val errorJson: String? = null,
    /**
     * The developer API key whose request produced this turn (user and
     * assistant message alike); null for turns from the apps. The usage
     * rollup attributes the turn's cost to this key.
     */
    val developerKeyId: String? = null,
    /**
     * Assistant messages: the platform key (SystemApiKeys keyId) the turn ran
     * on, when it ran on one rather than the customer's own key. Internal:
     * the usage rollup adds the turn to that key's SystemApiKeyUsage day.
     */
    val platformKeyId: String? = null,
    /**
     * Assistant messages on a [platformKeyId]: the part of the turn that ran on
     * other platform keys, which the retrieval server picked and recorded on
     * those keys itself (a helper or a step on another vendor). The usage
     * rollup leaves it out of [platformKeyId]'s usage, so every token is on
     * exactly one key. Internal and never stored.
     */
    val usageOnOtherKeys: OtherKeysUsage? = null,
    /**
     * Assistant messages whose turn also ran on other models (a helper, a For
     * each vendor, a step with its own model): the turn split by model, each
     * share priced at its model's rates. The usage rollup files each share
     * under its own vendor and model, and the apps show one line for each.
     * Empty when the turn ran on its own model alone. Stored on the message
     * row as its [ModelCostShare]s, so a message read back carries no cache
     * write or reasoning split.
     */
    val usageByModel: List<ModelShare> = emptyList(),
    /**
     * Assistant messages: a context snapshot folds the branch up to this reply
     * (ContextSnapshots "SNAP#<messageId>"), so building a later turn's thread
     * finds the snapshots on its branch from the messages it reads anyway.
     */
    val contextSnapshot: Boolean = false,
    /**
     * A fork's copy: the message it was copied from. The copy is indexed
     * under its own id, so knowledge search needs both ids to leave out an
     * exchange that is already in the prompt.
     */
    val forkedFromMessageId: String? = null,
    /**
     * ISO-8601 instant stamped by the repository's withTimestamps on write.
     * Read-only: populated when loading from DDB, ignored on create (the
     * provider always stamps its own value).
     */
    val createdAt: String? = null,
    /**
     * When the row was written, server time, whoever wrote it (the proxy or the engine);
     * [createdAt] on every row but a sync push's, which keeps the Mac's time. Read-only, as
     * [createdAt] is. The sync pull reads Chat changes by it.
     */
    val updatedAt: String? = null,
    /** The build sync sequence number this row took (BuildSyncSequenceRepository); null outside the build space. */
    val syncSeq: Long? = null
) {
    /** [usageByModel] as the message APIs return it; null when the turn ran on one model. */
    fun costShares(): List<ModelCostShare>? = usageByModel.takeIf { it.isNotEmpty() }?.map { it.toCostShare() }
}

/** Tokens a turn ran on platform keys other than its own, and their cost (null when unpriced). */
data class OtherKeysUsage(
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val costUsd: Double? = null,
)

/**
 * A turn's tokens on one model and what they cost at that model's rates:
 * [costUsd] and [reasoningCostUsd] are null when the model has no catalog
 * pricing (or, for the latter, no reasoning tokens).
 */
data class ModelShare(
    val vendor: AIVendor,
    val model: String,
    val inputTokens: Int = 0,
    val outputTokens: Int = 0,
    val cacheReadTokens: Int = 0,
    val cacheWriteTokens: Int = 0,
    val reasoningTokens: Int = 0,
    val costUsd: Double? = null,
    val reasoningCostUsd: Double? = null,
)

/**
 * A reply's share on one model, as its message row stores it and the message
 * APIs return it: the vendor and model, the tokens in and out (and read from
 * cache) and what they cost at that model's rates (null when unpriced). The
 * reply's own totals stay the whole turn's.
 */
@Serializable
data class ModelCostShare(
    val aiVendor: String,
    val model: String,
    val inputTokens: Int = 0,
    val outputTokens: Int = 0,
    val tokensReadFromCache: Int = 0,
    val costUsd: Double? = null,
) {
    fun toModelShare() = ModelShare(
        vendor = AIVendor.of(aiVendor),
        model = model,
        inputTokens = inputTokens,
        outputTokens = outputTokens,
        cacheReadTokens = tokensReadFromCache,
        costUsd = costUsd,
    )
}

fun ModelShare.toCostShare() = ModelCostShare(
    aiVendor = vendor.name,
    model = model,
    inputTokens = inputTokens,
    outputTokens = outputTokens,
    tokensReadFromCache = cacheReadTokens,
    costUsd = costUsd,
)
