package com.genflowly.utils

import com.genflowly.utils.ActivityLog.string
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Knowledge privacy for shared conversations.
 *
 * A reply's sources can name the turn author's own material: a note's title,
 * another conversation's title and the reply it points at, an email's subject,
 * an attachment's name. They are stored with the reply (Message.webSourcesJson,
 * streamed as `ws` frames) and in its activity log (each tool call's
 * `sources`). Any OTHER viewer of the conversation gets such a source as what
 * it is only: its number and origin, with an empty title and url and no ref or
 * content, so the apps show its kind where the title was. Web pages and the
 * model's own knowledge are public and stay whole.
 *
 * A knowledge-base search call's result excerpt can quote the hits too (older
 * logs carry the hits there instead of in `sources`), as can a memory search
 * call's, so a non-author gets those calls without it.
 */
object SourceRedaction {

    private val json = Json { ignoreUnknownKeys = true }

    private val PRIVATE_ORIGINS = setOf("knowledge", "attachment")

    /** Whether a source of [origin] names the turn author's own material. */
    fun isPrivateOrigin(origin: String?): Boolean = origin in PRIVATE_ORIGINS

    private val PRIVATE_RESULT_TOOLS = setOf("search_knowledge_base", "search_memories")

    /** Redacts a reply's source list (the parsed Message.webSourcesJson) for a non-author viewer. */
    fun redactSources(sources: JsonElement): JsonElement =
        if (sources is JsonArray) JsonArray(sources.map(::redactSource)) else sources

    /**
     * Redacts one live `ws` frame payload for a non-author viewer. Returns null
     * when the payload doesn't parse: the caller drops the frame rather than
     * relay content it couldn't inspect.
     */
    fun redactSourcesJson(sourcesJson: String): String? {
        val sources = runCatching { json.parseToJsonElement(sourcesJson) }.getOrNull() ?: return null
        return redactSources(sources).toString()
    }

    /** One activity-log tool call with its private sources (and their excerpt) redacted. */
    internal fun redactCall(call: JsonObject): JsonObject {
        val sources = call["sources"] as? JsonArray
        val private = sources?.any(::isPrivate) == true || call.string("name") in PRIVATE_RESULT_TOOLS
        var out = call
        if (sources != null) out = JsonObject(out + ("sources" to redactSources(sources)))
        if (private) out = JsonObject(out - "result_excerpt")
        return out
    }

    private fun isPrivate(source: JsonElement): Boolean =
        source is JsonObject && isPrivateOrigin(source.string("origin"))

    private fun redactSource(source: JsonElement): JsonElement {
        if (source !is JsonObject || !isPrivate(source)) return source
        return JsonObject(buildMap {
            source["index"]?.let { put("index", it) }
            put("title", JsonPrimitive(""))
            put("url", JsonPrimitive(""))
            put("origin", source.getValue("origin"))
        })
    }
}
