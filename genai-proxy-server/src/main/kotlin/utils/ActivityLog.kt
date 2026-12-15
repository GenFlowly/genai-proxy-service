package com.genflowly.utils

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Persistence of a turn's activity log: the retrieval server's `activity`
 * events (contract v2, see retrieval-server/activity/schema.py), in stream
 * order, stored as `Message.activityJson`.
 *
 * The log shares a 400 KB DynamoDB item with the message, so an oversized log
 * is shrunk in a fixed order, stopping at the first step that fits: developer
 * excerpts and `step.prompt` texts, then each call's result excerpt, then
 * each call's sources beyond the first [MAX_SOURCES_PER_CALL], then long
 * argument strings, then the texts of a coding agent's events (each event's
 * type, file, command and exit code stay; the audit record keeps them whole),
 * then memory texts (their counts stay). The story and the evidence stay
 * readable at every step.
 */
object ActivityLog {

    const val MAX_PERSISTED_CHARS = 250_000
    const val MAX_SOURCES_PER_CALL = 10
    const val MAX_ARG_CHARS = 500

    private val json = Json { ignoreUnknownKeys = true }

    private val shrinkSteps: List<(JsonObject) -> JsonObject> = listOf(
        { e -> JsonObject(e - "developer").let { if (it.string("type") == "step.prompt") JsonObject(it - "prompt") else it } },
        { e -> mapCalls(e) { c -> JsonObject(c - "result_excerpt") } },
        { e -> mapCalls(e) { c -> capSources(c) } },
        { e -> mapCalls(e) { c -> truncateArgs(c) } },
        { e -> if (e.string("type") == "step.coding") withoutCodingTexts(e) else e },
        { e -> if (isMemoryEnd(e)) JsonObject(e - "memories") else e },
    )

    /** JSON array text to persist, or null when the turn produced no activity. */
    fun toPersistedJson(events: List<String>, maxChars: Int = MAX_PERSISTED_CHARS): String? {
        if (events.isEmpty()) return null
        val full = events.joinToString(",", "[", "]")
        if (full.length <= maxChars) return full
        var parsed = runCatching { json.parseToJsonElement(full).jsonArray.toList() }.getOrNull() ?: return null
        var out = full
        for (step in shrinkSteps) {
            parsed = parsed.map { if (it is JsonObject) step(it) else it }
            out = JsonArray(parsed).toString()
            if (out.length <= maxChars) return out
        }
        return out
    }

    /** An event's `at`: ms since its turn started, on the retrieval server's clock. */
    fun atOf(event: String): Long? =
        runCatching { ((json.parseToJsonElement(event) as? JsonObject)?.get("at") as? JsonPrimitive)?.longOrNull }.getOrNull()

    /**
     * `step.end` events for the steps still open when the user stopped the run, ended at [at] as
     * interrupted, the way the retrieval recorder ends them when a run pauses. Without them a
     * stopped turn's time is its last event's: for a Coding agent step, which logs nothing while
     * the Mac works, that is the moment the step started.
     */
    fun stoppedOpenSteps(events: List<String>, at: Long): List<String> {
        val parsed = events.mapNotNull { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        val ended = parsed.filter { it.string("type") == "step.end" }.mapNotNull { it.string("id") }.toSet()
        return parsed
            .filter { it.string("type") == "step.start" && it.string("id") != null && it.string("id") !in ended }
            .distinctBy { it.string("id") }
            .map { start ->
                val startedAt = (start["at"] as? JsonPrimitive)?.longOrNull ?: at
                buildJsonObject {
                    put("v", 2)
                    put("at", at)
                    put("type", "step.end")
                    put("id", start.string("id"))
                    put("kind", start.string("kind"))
                    put("node", start.string("node"))
                    put("name", start.string("name"))
                    put("duration_ms", (at - startedAt).coerceAtLeast(0))
                    put("interrupted", true)
                    when (start.string("kind")) {
                        "llm" -> put("outcome", "empty")
                        "tools" -> putJsonArray("calls") {}
                        "memory" -> putJsonObject("counts") { put("core", 0); put("recalled", 0) }
                    }
                }.toString()
            }
    }

    internal fun isMemoryEnd(event: JsonObject): Boolean =
        event.string("type") == "step.end" && event.string("kind") == "memory"

    internal fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

    private fun mapCalls(event: JsonObject, transform: (JsonObject) -> JsonObject): JsonObject {
        val calls = event["calls"] as? JsonArray ?: return event
        return JsonObject(event + ("calls" to JsonArray(calls.map { if (it is JsonObject) transform(it) else it })))
    }

    private fun withoutCodingTexts(event: JsonObject): JsonObject {
        val events = event["events"] as? JsonArray ?: return event
        return JsonObject(event + ("events" to JsonArray(events.map {
            if (it is JsonObject) JsonObject(it - "text" - "text_chars") else it
        })))
    }

    private fun capSources(call: JsonObject): JsonObject {
        val sources = call["sources"] as? JsonArray ?: return call
        if (sources.size <= MAX_SOURCES_PER_CALL) return call
        return JsonObject(call + ("sources" to JsonArray(sources.take(MAX_SOURCES_PER_CALL))))
    }

    private fun truncateArgs(call: JsonObject): JsonObject {
        val args = call["args"] as? JsonObject ?: return call
        val shortened = args.mapValues { (_, v) -> truncate(v) }
        return JsonObject(call + ("args" to JsonObject(shortened)))
    }

    private fun truncate(value: JsonElement): JsonElement {
        val primitive = value as? JsonPrimitive ?: return value
        val text = primitive.contentOrNull
        return if (primitive.isString && text != null && text.length > MAX_ARG_CHARS) {
            JsonPrimitive(text.take(MAX_ARG_CHARS) + "…")
        } else value
    }
}
