package com.genflowly.utils

import com.genflowly.models.Message
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * The heap a stored row takes while it is read, turned into an answer and written, estimated from its
 * content. Length alone is no measure: a character is one byte or two, and a dense JSON log parses
 * into objects many times its size (`[0,0,0]` costs some 40 bytes a character).
 */
object HeapWeight {
    /** The objects around a row's values: its map, the model object and the answer's own. */
    private const val ROW_BYTES = 2_000L
    private const val THREAD_MESSAGE_BYTES = 1_000L
    private const val VALUE_BYTES = 120L
    /** A parsed JSON object, array, and each further member of one, with its key, value and map entry. */
    private const val JSON_OBJECT_BYTES = 230L
    private const val JSON_ARRAY_BYTES = 90L
    private const val JSON_MEMBER_BYTES = 95L
    private const val JSON_SUFFIX = "Json"

    fun ofRow(row: Map<String, AttributeValue>): Long =
        ROW_BYTES + row.entries.sumOf { (name, value) -> ofValue(value, parsed = name.endsWith(JSON_SUFFIX)) }

    /** A thread a generation keeps while it runs: its texts and tool exchanges, and once the request they are sent in. */
    fun ofThread(messages: List<Message>): Long = messages.sumOf { message ->
        THREAD_MESSAGE_BYTES + ofText(message.text, parsed = false) +
            listOfNotNull(message.toolCallsJson, message.toolResultsJson).sumOf { ofText(it, parsed = true) }
    }

    private fun ofValue(value: AttributeValue, parsed: Boolean): Long = VALUE_BYTES + when {
        value.s() != null -> ofText(value.s(), parsed)
        value.hasM() -> value.m().values.sumOf { ofValue(it, parsed = false) }
        value.hasL() -> value.l().sumOf { ofValue(it, parsed = false) }
        value.hasSs() -> value.ss().sumOf { ofText(it, parsed = false) }
        else -> 0L
    }

    /** [text] held as a string and written out as JSON; when [parsed], held as the elements it parses into too. */
    fun ofText(text: String, parsed: Boolean): Long {
        var written = 0L
        var elements = 0L
        var wide = false
        var quoted = false
        var escaped = false
        for (c in text) {
            written += when {
                c == '"' || c == '\\' || c == '\n' || c == '\r' || c == '\t' -> 2
                c < ' ' -> 6
                c < '\u0080' -> 1
                c < '\u0800' || c.isSurrogate() -> 2
                else -> 3
            }
            if (c > '\u00ff') wide = true
            if (!parsed) continue
            when {
                escaped -> escaped = false
                quoted -> if (c == '\\') escaped = true else if (c == '"') quoted = false
                c == '"' -> quoted = true
                c == '{' -> elements += JSON_OBJECT_BYTES
                c == '[' -> elements += JSON_ARRAY_BYTES
                c == ',' || c == ':' -> elements += JSON_MEMBER_BYTES
            }
        }
        val held = text.length.toLong() * if (wide) 2 else 1
        return (if (parsed) 2 * held else held) + written + elements
    }
}
