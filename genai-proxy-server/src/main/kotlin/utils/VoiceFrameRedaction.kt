package com.genflowly.utils

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * A voice upstream frame made safe for the client. The retrieval server
 * relays the vendor's realtime `error.message` and its own `str(e)` as
 * `{"type":"error","message":…}` frames, and those words can quote the key
 * ("Incorrect API key provided: sk-…"). Audio and transcript frames pass
 * through untouched: only a frame that mentions an error is parsed.
 */
object VoiceFrameRedaction {
    private val TEXT_FIELDS = setOf("message", "detail", "error")

    fun redact(frame: String): String {
        if ("error" !in frame) return frame
        val event = runCatching { Json.parseToJsonElement(frame) as? JsonObject }.getOrNull()
            ?: return SecretRedaction.redactLog(frame) ?: frame
        if ((event["type"] as? JsonPrimitive)?.contentOrNull != "error" && "error" !in event) return frame
        return redactObject(event).toString()
    }

    private fun redactObject(event: JsonObject): JsonObject = JsonObject(
        event.mapValues { (key, value) ->
            when {
                key in TEXT_FIELDS && value is JsonPrimitive && value.isString ->
                    JsonPrimitive(SecretRedaction.redact(value.content) ?: "")
                key == "error" && value is JsonObject -> redactObject(value)
                else -> value
            }
        }
    )
}
