package com.genflowly.service

import com.genflowly.messages.ToolMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.UpsertCustomerToolRequest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Where in a tool's request a stored key may stand: in a header's value, or in the value of a query
 * parameter named for a key. Anywhere else (the path, the body, a search text) the server may keep
 * it as content, and whoever has the account could read the key back at its own address.
 *
 * The engine holds to the same when it opens the key (graph_tools/providers/keys.py);
 * genai-engine/tests/fixtures/key_places.json has the cases both read alike.
 */
object KeyPlaces {
    // (?i) alone folds ASCII letters only, as the engine does; RegexOption.IGNORE_CASE also takes the Kelvin sign for a k.
    private const val KEY_NAME = "([a-z0-9_.-]*(key|token|secret|password|signature)|auth|authorization|app[_.-]?id|sig)"
    private val KEY_PARAMETER = Regex("(?i)$KEY_NAME")
    private val KEY_HEADER = Regex("(?i)$KEY_NAME|[a-z0-9_.-]*[_.-](auth|authorization)|cookie")
    // What the engine takes for a space: Unicode's white space, and the four separators U+001C to U+001F.
    private const val SPACES = """[\s\x1c-\x1f]*"""
    private val CREDENTIAL = Regex("""(?U)\{\{${SPACES}credential\.([A-Za-z0-9_]+)$SPACES}}""")

    /** The placeholder of a credential that stands where no key goes in a tool's [request]; null when none does. */
    fun misplaced(request: String): String? {
        val template = parsed(request) as? JsonObject ?: return null
        val url = (template["url"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        return named(url.substringBefore('?'))
            ?: url.substringAfter('?', "").split('&').filterNot(::isKeyParameter).firstNotNullOfOrNull(::named)
            ?: inQuery(template["query"])
            ?: (template["headers"] as? JsonObject)?.keys?.firstNotNullOfOrNull(::named)
            ?: anywhereIn(template["body"])
    }

    /** Whether a tool's [request] puts a stored value into a header whose name isn't one for keys, where the server may publish it. */
    fun inOtherHeader(request: String): Boolean =
        ((parsed(request) as? JsonObject)?.get("headers") as? JsonObject).orEmpty()
            .any { (name, value) -> !isKeyHeader(name) && anywhereIn(value) != null }

    fun isKeyHeader(name: String): Boolean = KEY_HEADER.matches(name)

    /**
     * Refuses a tool whose request puts a key elsewhere. One [stored] with that very request and key
     * may be saved again (turned off, described anew): until the engine holds to the places it works.
     */
    fun require(tool: UpsertCustomerToolRequest, stored: CustomerTool?) {
        if (stored != null && stored.credentialRef.trim() == tool.credentialRef.trim() && parsed(stored.request) == parsed(tool.request)) return
        val placeholder = misplaced(tool.request)
        requireInput(placeholder == null, ToolMessage.TOOL_KEY_PLACE_NOT_ALLOWED, "placeholder" to placeholder)
    }

    /** `name=value` of a URL's query. Some servers also end a parameter at a ";", and a "#" ends the query. */
    private fun isKeyParameter(parameter: String): Boolean {
        val value = parameter.substringAfter('=', "")
        return KEY_PARAMETER.matches(parameter.substringBefore('=')) && ';' !in value && '#' !in value
    }

    private fun inQuery(query: JsonElement?): String? {
        if (query !is JsonObject) return anywhereIn(query)
        return query.entries.firstNotNullOfOrNull { (name, value) -> named(name) ?: if (KEY_PARAMETER.matches(name)) null else anywhereIn(value) }
    }

    private fun anywhereIn(element: JsonElement?): String? = when (element) {
        null, JsonNull -> null
        is JsonPrimitive -> named(element.content)
        is JsonArray -> element.firstNotNullOfOrNull(::anywhereIn)
        is JsonObject -> element.keys.firstNotNullOfOrNull(::named) ?: element.values.firstNotNullOfOrNull(::anywhereIn)
    }

    private fun named(text: String): String? = CREDENTIAL.findAll(text).map { it.groupValues[1] }.minOrNull()?.let { "{{credential.$it}}" }

    private fun parsed(request: String): JsonElement? = runCatching { Json.parseToJsonElement(request) }.getOrNull()
}
