package com.genflowly.utils

import com.genflowly.models.AttachmentRef
import com.genflowly.models.Message
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray

/**
 * What a reader who did not write a message gets of it, beside the memory
 * and source redaction ([MemoryRedaction], [SourceRedaction]): nothing that
 * names the author's account. Applied on every read of a shared conversation,
 * the Mac's sync pull, and to the copies a fork by anyone else stores.
 */
object SharedMessageView {
    private val json = Json { ignoreUnknownKeys = true }

    /**
     * [refs] with their storage keys blanked. A key names the author's
     * account (`customers/<customerId>/...`), and only the author can fetch
     * the file; the id, type and name the page shows stay.
     */
    fun withoutKeys(refs: List<AttachmentRef>): List<AttachmentRef> =
        refs.map { if (it.s3Key.isEmpty()) it else it.copy(s3Key = "") }

    /**
     * A stable label for each of [authors] (message authors in conversation
     * order, repeats allowed): "participant-N" by first appearance, the same
     * for every reader, so a reader can tell the senders apart without
     * learning their customer ids.
     */
    fun aliases(authors: List<String>): Map<String, String> =
        authors.distinct().withIndex().associate { (i, author) -> author to "participant-${i + 1}" }

    /**
     * [message] as a fork made by someone other than its author stores it:
     * what the shared view shows (the text, the model, how it ended, the
     * redacted activity log and sources, the attachments' names), never the
     * author's system prompt, memories, tool calls and results, attachment
     * keys, instruction, token counts, costs or key ids.
     */
    fun forkCopy(message: Message): Message = message.copy(
        attachments = withoutKeys(message.attachments),
        toolCallsJson = null,
        toolResultsJson = null,
        webSourcesJson = message.webSourcesJson?.let(::sourcesJson),
        systemPrompt = "",
        instructionId = null,
        instructionVersion = null,
        inputTokens = null,
        outputTokens = null,
        totalTokens = null,
        tokensReadFromCache = null,
        tokensWrittenToCache = null,
        reasoningTokens = null,
        audioInputTokens = null,
        audioOutputTokens = null,
        extraTokens = emptyMap(),
        costUsd = null,
        reasoningCostUsd = null,
        learnedFactsJson = null,
        activityJson = message.activityJson?.let(::activityJson),
        errorJson = message.errorJson?.let(::errorJson),
        developerKeyId = null,
        platformKeyId = null,
        usageOnOtherKeys = null,
        usageByModel = emptyList(),
    )

    /**
     * A run's generated_artifacts frame ([{"artifact_id","key","media_type","filename","size_bytes"}])
     * with each storage key blanked, as [withoutKeys] does for stored attachments; null when it isn't
     * a JSON array, so the frame is dropped rather than relayed uninspected.
     */
    fun artifactsWithoutKeys(raw: String): String? = runCatching {
        JsonArray(json.parseToJsonElement(raw).jsonArray.map { file ->
            if (file is JsonObject) JsonObject(file + ("key" to JsonPrimitive(""))) else file
        }).toString()
    }.getOrNull()

    /** A stored activity log as a non-author reads it, vendor text scrubbed and memories counted only; null when it isn't JSON. */
    fun activityJson(raw: String): String? = StoredJson.rewritten(raw) { MemoryRedaction.redactActivity(StoredTextScrub.activity(it)) }

    /** A reply's stored error as a non-author reads it, vendor text scrubbed; null when it isn't JSON. */
    fun errorJson(raw: String): String? = StoredJson.rewritten(raw) { MemoryRedaction.withoutJob(StoredTextScrub.error(it), "params") }

    /** A reply's stored sources as a non-author reads them; null when they aren't JSON. */
    fun sourcesJson(raw: String): String? = StoredJson.rewritten(raw, SourceRedaction::redactSources)
}
