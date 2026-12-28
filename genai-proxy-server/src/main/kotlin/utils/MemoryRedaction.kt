package com.genflowly.utils

import com.genflowly.utils.ActivityLog.isMemoryEnd
import com.genflowly.utils.ActivityLog.string
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * Memory privacy for shared conversations.
 *
 * A turn's activity log carries the turn author's long-term memory texts (the
 * memory step's `memories`) and developer data that can echo them (each llm
 * step's prompt and response excerpts, the prompt text of `step.prompt`, the
 * running text of `step.text`, a subagent call's own trace in `details`).
 * Those belong to the user they were loaded for. Any OTHER viewer
 * of the conversation (the owner reading a share recipient's turn, a share
 * recipient, a PUBLIC-link visitor, a logged-out reader) learns how many
 * memories were applied, from the memory step's `counts`, and nothing else;
 * a step's prompt keeps its sources (`inputs`, `history`), not its text.
 * The tool calls' knowledge sources go the same way (see [SourceRedaction]),
 * and so does the id of a coding step's job, whose record is its account's alone.
 */
object MemoryRedaction {

    private val json = Json { ignoreUnknownKeys = true }

    private val STEP_PROMPT_TEXT = setOf("prompt", "chars")
    private const val JOB = "job"

    /** Redacts a persisted activity log (the parsed Message.activityJson) for a non-author viewer. */
    fun redactActivity(events: JsonElement): JsonElement =
        if (events is JsonArray) JsonArray(events.map(::redactEvent)) else events

    /**
     * Redacts one live `ac` frame payload for a non-author viewer. Returns null
     * when the payload doesn't parse: the caller drops the frame rather than
     * relay content it couldn't inspect.
     */
    fun redactActivityEventJson(eventJson: String): String? {
        val event = runCatching { json.parseToJsonElement(eventJson) }.getOrNull() ?: return null
        return redactEvent(event).toString()
    }

    /** [element] without the coding job it names, itself or in its [params]. */
    fun withoutJob(element: JsonElement, params: String): JsonElement {
        if (element !is JsonObject) return element
        val named = (element[params] as? JsonObject)?.let { mapOf(params to JsonObject(it - JOB)) }.orEmpty()
        return JsonObject(element - JOB + named)
    }

    private fun redactEvent(event: JsonElement): JsonElement {
        if (event !is JsonObject) return event
        var out = withoutJob(JsonObject(event - "developer"), "error_params") as JsonObject
        if (isMemoryEnd(out)) out = JsonObject(out - "memories")
        when (out.string("type")) {
            "step.prompt" -> out = JsonObject(out - STEP_PROMPT_TEXT)
            "step.text" -> out = JsonObject(out - "text")
        }
        val calls = out["calls"] as? JsonArray
        if (calls != null) {
            out = JsonObject(out + ("calls" to JsonArray(calls.map { c ->
                if (c is JsonObject) SourceRedaction.redactCall(JsonObject(c - "details")) else c
            })))
        }
        return out
    }
}
