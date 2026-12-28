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
    fun rewritten(text: String, through: (JsonElement) -> JsonElement): String? = when {
        text.firstOrNull { !it.isWhitespace() } == '[' -> rewrittenList(text, through)
        fits(text) -> parsed(text)?.let { through(it).toString() }
        else -> leftOut()
    }

    private fun rewrittenList(text: String, through: (JsonElement) -> JsonElement): String? {
        val out = StringBuilder(text.length).append('[')
        var from = text.indexOf('[') + 1
        var first = true
        var end = -1
        scan(text) { i, c, depth ->
            if (end >= 0 || (depth == 0 && c != ']')) return null
            if (depth == 0 || (depth == 1 && c == ',')) {
                val element = text.substring(from, i)
                if (!(depth == 0 && first && element.isBlank()) && !out.add(element, through)) return null
                first = false
                from = i + 1
                if (depth == 0) end = i
            }
        }
        if (end < 0 || (end + 1 until text.length).any { !text[it].isWhitespace() }) return null
        return out.append(']').toString()
    }

    /** Appends what [through] makes of [element]; false when that isn't JSON. */
    private fun StringBuilder.add(element: String, through: (JsonElement) -> JsonElement): Boolean {
        if (!fits(element)) { leftOut(); return true }
        val list = through(JsonArray(listOf(parsed(element) ?: return false))).toString()
        if (list.length <= "[]".length) return true
        if (length > 1) append(',')
        append(list, 1, list.length - 1)
        return true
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
