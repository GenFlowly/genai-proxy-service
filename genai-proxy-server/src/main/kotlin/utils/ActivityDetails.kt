package com.genflowly.utils

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * One turn's `step.detail` events (contract v2, retrieval-server
 * activity/schema.py), gathered into the record kept beside its message:
 * `{"v":1,"steps":{"<step id>":{"system"?,"prompt"?,"response"?,…_chars}}}`.
 *
 * A step can send several details (a tool loop's rounds); a later one merges
 * over the earlier, so the record holds the step's last texts.
 */
class ActivityDetails {

    private val steps = linkedMapOf<String, JsonObject>()

    /** Adds one `step.detail` event; one that doesn't parse or names no step is skipped. */
    fun add(eventJson: String) {
        val event = runCatching { json.parseToJsonElement(eventJson) }.getOrNull() as? JsonObject ?: return
        val id = (event["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() } ?: return
        val fields = event.filterKeys { it !in ENVELOPE }
        if (fields.isEmpty()) return
        steps[id] = JsonObject(steps[id].orEmpty() + fields)
    }

    /** Forgets every detail, as when a durable run restarts from the top. */
    fun clear() = steps.clear()

    /** Each step's texts by step id, or null when no step sent any. */
    fun steps(): JsonObject? = if (steps.isEmpty()) null else JsonObject(LinkedHashMap(steps))

    /** The record to store, or null when no step sent any texts. */
    fun record(): JsonObject? = steps()?.let { JsonObject(mapOf("v" to JsonPrimitive(RECORD_VERSION), "steps" to it)) }

    companion object {
        const val RECORD_VERSION = 1

        private val ENVELOPE = setOf("v", "at", "type", "id")
        private val json = Json { ignoreUnknownKeys = true }
    }
}
