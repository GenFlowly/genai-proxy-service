package com.genflowly.models.retrieval

import com.genflowly.models.AttachmentRef
import com.genflowly.models.Message
import com.genflowly.models.ToolDefinition
import com.genflowly.models.ToolResult
import com.genflowly.models.isImageAttachmentMediaType
import com.genflowly.models.isPdfAttachmentMediaType
import com.genflowly.models.normalizeAttachmentMediaType
import com.genflowly.utils.SourceRedaction
import com.genflowly.utils.StoredJson
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Mappers from the domain models onto the retrieval-server exchange types.
 */

private val jsonParser = Json { ignoreUnknownKeys = true }

/**
 * Attachments to send to the LLM as images: every image type plus untyped
 * uploads (see [isImageAttachmentMediaType]). The retrieval-server identifies
 * the real format from the bytes, so the declared type is only a hint here.
 * Explicitly non-image types are skipped: generated artifacts (e.g. PDFs) also
 * live in attachments but must not be replayed to the LLM as image blocks.
 */
fun List<AttachmentRef>.toImageRefs(): List<ImageRef> =
    filter { isImageAttachmentMediaType(it.mediaType) }
        .map { ImageRef(s3Key = it.s3Key, mediaType = normalizeAttachmentMediaType(it.mediaType)) }

/**
 * Attachments to send to the LLM as documents (PDFs today): the complement of
 * [toImageRefs] for the kinds the retrieval-server reads as files. The stored
 * s3Key is passed exactly as persisted (a file under another participant's
 * prefix stays addressable), along with the display filename. Images and
 * unknown types are skipped.
 */
fun List<AttachmentRef>.toFileRefs(): List<FileRef> =
    filter { isPdfAttachmentMediaType(it.mediaType) }
        .map { FileRef(s3Key = it.s3Key, mediaType = normalizeAttachmentMediaType(it.mediaType), filename = it.filename) }

/**
 * Parse the retrieval-server's generated_artifacts JSON —
 * [{"artifact_id","key","media_type","filename","size_bytes"}] — into
 * AttachmentRefs for persistence on the assistant message. The artifact id/key
 * follow the attachmentS3Key convention, so the existing attachment-download
 * endpoint serves them unchanged. Malformed input degrades to an empty list.
 */
fun parseGeneratedArtifacts(json: String?): List<AttachmentRef> {
    if (json.isNullOrBlank()) return emptyList()
    return runCatching {
        jsonParser.parseToJsonElement(json).jsonArray.mapNotNull { el ->
            val obj = el.jsonObject
            val id = obj["artifact_id"]?.jsonPrimitive?.content ?: return@mapNotNull null
            val key = obj["key"]?.jsonPrimitive?.content ?: return@mapNotNull null
            AttachmentRef(
                attachmentId = id,
                s3Key = key,
                mediaType = obj["media_type"]?.jsonPrimitive?.content ?: "application/octet-stream",
                filename = obj["filename"]?.jsonPrimitive?.content
            )
        }
    }.getOrElse { emptyList() }
}

/**
 * A turn's generated_artifacts so far ([existing], a JSON array or null) plus
 * the files in [incoming] it doesn't hold yet, by artifact_id, in arrival
 * order. The same file can arrive more than once: a Tools step's files stream
 * when it ends, and a durable run's last event sends the turn's whole list
 * again (after a recovery, the only place the files made before it arrive).
 * A malformed [incoming] keeps [existing].
 */
fun mergeGeneratedArtifacts(existing: String?, incoming: String): String {
    val held = existing?.let { runCatching { jsonParser.parseToJsonElement(it).jsonArray }.getOrNull() }.orEmpty()
    val added = runCatching { jsonParser.parseToJsonElement(incoming).jsonArray }.getOrNull()
        ?: return existing ?: incoming
    val ids = mutableSetOf<String>()
    return JsonArray((held + added).filter { file -> artifactIdOf(file)?.let(ids::add) ?: true }).toString()
}

private fun artifactIdOf(file: JsonElement): String? =
    ((file as? JsonObject)?.get("artifact_id") as? JsonPrimitive)?.contentOrNull

/**
 * [viewer]: the customer whose turn this history is sent for. A message
 * another customer wrote (a share editor's or the owner's turn, the original
 * of a fork, whatever its copy still holds) replays as the shared view shows
 * it: its text, its knowledge and attachment sources by kind only (as
 * [SourceRedaction] serves them to people), the names of the files its tools
 * made and the tools it ran without their queries; never its images,
 * documents, tool calls or tool results, which are its author's.
 */
fun Message.toConversationMessage(viewer: String? = null): ConversationMessage {
    val foreign = viewer != null && viewer != customerId
    return ConversationMessage(
        role = role,
        content = text,
        images = if (foreign) emptyList() else attachments.toImageRefs(),
        // Only a user turn's uploaded PDFs are replayed as input files; an
        // assistant turn's attachments are generated artifacts (e.g. a PDF the
        // generate_pdf tool produced) and must not be fed back as model input.
        files = if (role == "user" && !foreign) attachments.toFileRefs() else emptyList(),
        toolCalls = if (foreign) null else toolCallsJson?.let { runCatching { jsonParser.parseToJsonElement(it) }.getOrNull() },
        toolResults = if (foreign) null else toolResultsJson?.let { runCatching { jsonParser.parseToJsonElement(it) }.getOrNull() },
        sources = if (role == "assistant") historySources(webSourcesJson, redactPrivate = foreign) else emptyList(),
        // An assistant turn's attachments are the files its tools produced.
        fileNames = if (role == "assistant") attachments.mapNotNull { it.filename?.takeIf(String::isNotBlank) } else emptyList(),
        toolsRun = if (role != "assistant") emptyList()
        else historyToolCalls(activityJson).let { calls -> if (foreign) calls.map { it.copy(query = null) } else calls },
    )
}

/**
 * A stored source list ([Message.webSourcesJson]) cut to what the replay names: number, title,
 * url and kind. Snippets, icons and refs stay behind; with [redactPrivate], so do a knowledge or
 * attachment source's title and url. Malformed input gives an empty list.
 */
fun historySources(json: String?, redactPrivate: Boolean = false): List<HistorySource> {
    if (json.isNullOrBlank()) return emptyList()
    return runCatching {
        jsonParser.parseToJsonElement(json).jsonArray.mapNotNull { entry ->
            val source = entry as? JsonObject ?: return@mapNotNull null
            val index = (source["index"] as? JsonPrimitive)?.intOrNull ?: return@mapNotNull null
            val origin = source.text("origin")
            if (redactPrivate && SourceRedaction.isPrivateOrigin(origin)) return@mapNotNull HistorySource(index, origin = origin)
            HistorySource(
                index = index,
                title = source.text("title").orEmpty(),
                url = source.text("url").orEmpty(),
                origin = origin,
            )
        }
    }.getOrElse { emptyList() }
}

/**
 * The tool calls a turn's activity log ([Message.activityJson]) records, in order: each tools
 * step's calls with their query. A call the search budget skipped or refused never ran and is
 * left out. Malformed input gives an empty list.
 */
fun historyToolCalls(json: String?): List<HistoryToolCall> {
    if (json.isNullOrBlank()) return emptyList()
    return runCatching {
        jsonParser.parseToJsonElement(json).jsonArray
            .mapNotNull { it as? JsonObject }
            .filter { it.text("type") == "step.end" && it.text("kind") == "tools" }
            .flatMap { step -> (step["calls"] as? JsonArray).orEmpty() }
            .mapNotNull { entry ->
                val call = entry as? JsonObject ?: return@mapNotNull null
                val name = call.text("name")?.takeIf(String::isNotBlank) ?: return@mapNotNull null
                if (call.text("mode") in NOT_RUN_CALL_MODES) return@mapNotNull null
                HistoryToolCall(name, (call["args"] as? JsonObject)?.text("query")?.takeIf(String::isNotBlank))
            }
    }.getOrElse { emptyList() }
}

/**
 * The message as a thread keeps it: its activity log cut to the tool calls [historyToolCalls] reads, its
 * sources to the fields [historySources] and a snapshot's fold name. The logs of a research chat are most
 * of what it stores and a small part of what it sends.
 */
fun Message.forThread(): Message = copy(
    activityJson = activityJson?.let { log -> StoredJson.rewritten(log) { events -> JsonArray((events as? JsonArray).orEmpty().mapNotNull(::toolCallsOf)) } },
    webSourcesJson = webSourcesJson?.let { list -> StoredJson.rewritten(list) { sources -> JsonArray((sources as? JsonArray).orEmpty().mapNotNull(::namesOf)) } },
)

private fun toolCallsOf(event: JsonElement): JsonObject? {
    val step = (event as? JsonObject)?.takeIf { it.text("type") == "step.end" && it.text("kind") == "tools" } ?: return null
    val calls = (step["calls"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().map { call ->
        val query = (call["args"] as? JsonObject)?.get("query") as? JsonPrimitive
        JsonObject(call.filterKeys { it == "name" || it == "mode" } + query?.let { mapOf("args" to JsonObject(mapOf("query" to it))) }.orEmpty())
    }
    return JsonObject(step.filterKeys { it == "type" || it == "kind" } + ("calls" to JsonArray(calls)))
}

private fun namesOf(source: JsonElement): JsonObject? =
    (source as? JsonObject)?.let { JsonObject(it.filterKeys { key -> key in setOf("index", "title", "url", "origin") }) }

/** Activity call modes of a call that never ran (activity/schema.py CALL_MODES). */
private val NOT_RUN_CALL_MODES = setOf("skip", "exhausted")

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

fun List<ToolDefinition>.toPayloadTools(): List<PayloadToolDefinition> =
    map {
        PayloadToolDefinition(
            name = it.name,
            description = it.description,
            parameters = it.parameters,
            type = it.type,
            options = it.options
        )
    }

fun List<ToolResult>.toPayloadToolResults(): List<PayloadToolResult> =
    map { r ->
        PayloadToolResult(
            toolCallId = r.toolCallId,
            content = r.content,
            images = r.images.map { img ->
                PayloadToolResultImage(data = img.data, s3Key = img.s3Key, mediaType = img.mediaType)
            }
        )
    }

/**
 * Snake-cased JSON of tool results as persisted on the user Message and replayed
 * in later turns. Inline base64 screenshots are stripped (marked omitted) — raw
 * screenshots would blow DynamoDB's 400 KB item limit, and stale screenshots
 * shouldn't be replayed anyway. S3-referenced images keep their reference.
 */
fun List<ToolResult>.toResultsJson(): String? =
    takeIf { it.isNotEmpty() }?.let { results ->
        jsonParser.encodeToString(results.map { r ->
            PayloadToolResult(
                toolCallId = r.toolCallId,
                content = r.content,
                images = r.images.map { img ->
                    if (img.data != null) {
                        PayloadToolResultImage(mediaType = img.mediaType, omitted = true)
                    } else {
                        PayloadToolResultImage(s3Key = img.s3Key, mediaType = img.mediaType)
                    }
                }
            )
        })
    }
