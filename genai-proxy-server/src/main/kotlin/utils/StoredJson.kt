package com.genflowly.utils

import com.genflowly.observability.Metrics
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonUnquotedLiteral

/**
 * Stored JSON lists (a reply's activity log, its sources) read one element at a time. Parsed whole, a
 * log is 12 to 16 times its text in objects; here an element's objects are dropped before the next
 * one's are made, and only text is kept.
 */
object StoredJson {
    /** The most one element may take as objects: what reading a page leaves free of [com.genflowly.config.ConversationReads.PAGE_HEAP_BYTES]. No real step comes near. */
    private const val MAX_ELEMENT_HEAP_BYTES = 4L * 1024 * 1024
    /** Parsing, rewriting and writing JSON all recurse. */
    private const val MAX_DEPTH = 200

    private val json = Json { ignoreUnknownKeys = true }

    /**
     * [text] as [through] changes it, written as text again. [through] gets the list with one element at a time,
     * so it must treat each on its own; a document that isn't a list, it gets whole. Null when [text]
     * isn't JSON. An element too large to parse is left out.
     */
    fun rewritten(text: String, through: (JsonElement) -> JsonElement): String? {
        val elements = elements(text)
            ?: return if (fits(text)) parsed(text)?.let { through(it).toString() } else leftOut()
        val out = StringBuilder(text.length).append('[')
        for (range in elements) {
            val element = text.substring(range)
            if (!fits(element)) { leftOut(); continue }
            val list = through(JsonArray(listOf(parsed(element) ?: return null))).toString()
            if (list.length <= "[]".length) continue
            if (out.length > 1) out.append(',')
            out.append(list, 1, list.length - 1)
        }
        return out.append(']').toString()
    }

    /** [text], JSON written by [rewritten], as an answer carries it: written out as it is, and never parsed. */
    @OptIn(ExperimentalSerializationApi::class)
    fun verbatim(text: String): JsonElement = if (text == "null") JsonNull else JsonUnquotedLiteral(text)

    private fun parsed(text: String): JsonElement? = runCatching { json.parseToJsonElement(text) }.getOrNull()

    private fun leftOut(): String? {
        Metrics.count("stored_json_left_out_total")
        return null
    }

    private fun fits(text: String): Boolean {
        var deepest = 0
        scan(text) { _, _, depth -> deepest = maxOf(deepest, depth) }
        return deepest <= MAX_DEPTH && HeapWeight.ofText(text, parsed = true) <= MAX_ELEMENT_HEAP_BYTES
    }

    /** Where each element of the list [text] is; null when it isn't one list and nothing after it. */
    private fun elements(text: String): List<IntRange>? {
        if (text.firstOrNull { !it.isWhitespace() } != '[') return null
        val ranges = mutableListOf<IntRange>()
        var from = text.indexOf('[') + 1
        var end = -1
        scan(text) { i, c, depth ->
            if (end >= 0) return null
            if (depth == 1 && c == ',') { ranges += from until i; from = i + 1 }
            if (depth == 0) { if (c != ']') return null; ranges += from until i; end = i }
        }
        if (end < 0 || text.indexOfNonBlank(end + 1) >= 0) return null
        return if (ranges.size == 1 && text.substring(ranges[0]).isBlank()) emptyList() else ranges
    }

    private fun String.indexOfNonBlank(from: Int): Int = (from until length).firstOrNull { !this[it].isWhitespace() } ?: -1

    /** Hands [each] every bracket and comma outside a string, with how deep the text is once past it. */
    private inline fun scan(text: String, each: (Int, Char, Int) -> Unit) {
        var depth = 0
        var quoted = false
        var i = 0
        while (i < text.length) {
            val c = text[i]
            when {
                quoted -> if (c == '\\') i++ else if (c == '"') quoted = false
                c == '"' -> quoted = true
                c == '[' || c == '{' -> each(i, c, ++depth)
                c == ']' || c == '}' -> each(i, c, --depth)
                c == ',' -> each(i, c, depth)
            }
            i++
        }
    }
}
