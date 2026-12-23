package com.genflowly.utils

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * A stored reply's error and activity as a reader may see them (UA-514).
 * Rows written before replies were scrubbed at write time (2afd08a8, 20 Dec
 * 2026) can hold a vendor's own words, which quote a key's last characters
 * or an account's limits. On every read, a vendor error (a `TURN_*` code)
 * loses its `detail`, and the fields vendor text lands in (`error`,
 * `error_detail`, `detail`) have key-shaped tokens masked
 * ([SecretRedaction.redactLog], which keeps ids and whitespace). Other
 * fields are left as they are: web sources' URLs and favicons can look
 * key-shaped and must keep working.
 */
object StoredTextScrub {
    private const val VENDOR_ERROR_CODE_PREFIX = "TURN_"
    private val ERROR_FIELDS = setOf("error", "error_detail", "detail")

    /** A stored `errorJson` object: `{error, code, params, detail}`. */
    fun error(element: JsonElement): JsonElement {
        val error = element as? JsonObject ?: return element
        val vendor = isVendorError(error["code"])
        return JsonObject(
            error.filterKeys { !(vendor && it == "detail") }
                .mapValues { (key, value) -> if (key in ERROR_FIELDS) masked(value) else value }
        )
    }

    /** A stored activity log, or a reply's step details: every event and step, however deep. */
    fun activity(element: JsonElement): JsonElement = when (element) {
        is JsonArray -> JsonArray(element.map(::activity))
        is JsonObject -> {
            val vendor = isVendorError(element["error_code"])
            JsonObject(
                element.filterKeys { !(vendor && it == "error_detail") }
                    .mapValues { (key, value) -> if (key in ERROR_FIELDS) masked(value) else activity(value) }
            )
        }
        else -> element
    }

    /** [text], a stored JSON document, through [scrub]; a text that isn't JSON has its tokens masked. */
    fun json(text: String, parse: (String) -> JsonElement, scrub: (JsonElement) -> JsonElement): String =
        runCatching { scrub(parse(text)).toString() }.getOrElse { SecretRedaction.redactLog(text) ?: text }

    private fun isVendorError(code: JsonElement?): Boolean =
        (code as? JsonPrimitive)?.contentOrNull?.startsWith(VENDOR_ERROR_CODE_PREFIX) == true

    private fun masked(value: JsonElement): JsonElement = when {
        value is JsonPrimitive && value.isString -> JsonPrimitive(SecretRedaction.redactLog(value.content) ?: value.content)
        value is JsonObject || value is JsonArray -> activity(value)
        else -> value
    }
}
