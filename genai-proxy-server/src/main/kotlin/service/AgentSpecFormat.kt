package com.genflowly.service

import com.genflowly.messages.AgentSpecMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.params
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.yaml.snakeyaml.DumperOptions
import org.yaml.snakeyaml.LoaderOptions
import org.yaml.snakeyaml.Yaml
import org.yaml.snakeyaml.constructor.SafeConstructor
import org.yaml.snakeyaml.error.MarkedYAMLException
import org.yaml.snakeyaml.error.YAMLException
import org.yaml.snakeyaml.events.NodeEvent
import org.yaml.snakeyaml.nodes.MappingNode
import org.yaml.snakeyaml.nodes.Node
import org.yaml.snakeyaml.nodes.ScalarNode
import org.yaml.snakeyaml.nodes.SequenceNode
import org.yaml.snakeyaml.nodes.Tag
import org.yaml.snakeyaml.representer.Representer
import org.yaml.snakeyaml.resolver.Resolver
import java.io.StringReader
import java.util.regex.Pattern

/** A spec's text as JSON, and the line each key and list item starts on (1-based). */
class ParsedSpec(val root: JsonElement, private val lines: Map<List<Any>, Int>) {
    /** [path] is keys and list indexes from the root, e.g. ["steps", 2, "config"]. */
    fun lineOf(path: List<Any>): Int? = lines[path]
}

/** The text isn't valid YAML or JSON. [detail] is the parser's own words, after the message. */
class SpecSyntaxException(
    override val serverMessage: ServerMessage,
    val line: Int?,
    override val params: Map<String, String> = emptyMap(),
    val detail: String? = null,
) : IllegalArgumentException(serverMessage.text(params) + (detail?.let { ": $it" } ?: "")), HasServerMessage

/**
 * Agent specs as YAML or JSON. YAML reads with the YAML 1.2 core schema
 * (only true/false are booleans), so the same spec parses to the same JSON
 * in either format.
 */
object AgentSpecFormat {

    private val json = Json { prettyPrint = true; prettyPrintIndent = "  " }

    fun parse(text: String, format: String?): ParsedSpec {
        val asJson = when (format?.trim()?.lowercase()) {
            "json" -> true
            "yaml", "yml" -> false
            null, "" -> text.trimStart().startsWith("{")
            else -> invalidInput(AgentSpecMessage.AGENT_SPEC_FORMAT_INVALID)
        }
        return if (asJson) parseJson(text) else parseYaml(text)
    }

    fun toJson(spec: JsonObject): String = json.encodeToString(JsonObject.serializer(), spec) + "\n"

    /** Block YAML; plain JSON (which is YAML too) if a value wouldn't read back the same. */
    fun toYaml(spec: JsonObject): String {
        val out = StringBuilder()
        writeMapping(spec, 0, "", out)
        val text = out.toString()
        val back = runCatching { parseYaml(text).root }.getOrNull()
        return if (back != null && sameJson(back, spec)) text else toJson(spec)
    }

    private fun parseJson(text: String): ParsedSpec {
        val root = try {
            Json.parseToJsonElement(text)
        } catch (e: SerializationException) {
            val offset = Regex("""offset (\d+)""").find(e.message ?: "")?.groupValues?.get(1)?.toIntOrNull()
            val line = offset?.let { o -> text.take(o).count { it == '\n' } + 1 }
            throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_NOT_JSON, line, detail = "${e.message?.lineSequence()?.firstOrNull()}")
        }
        // JSON is YAML too: its lines come from the YAML reader when it accepts the text.
        val lines = runCatching { compose(text)?.let { node -> mutableMapOf<List<Any>, Int>().also { lines(node, emptyList(), it) } } }
            .getOrNull().orEmpty()
        return ParsedSpec(root, lines)
    }

    private fun parseYaml(text: String): ParsedSpec {
        val node = try {
            compose(text)
        } catch (e: MarkedYAMLException) {
            throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_NOT_YAML, e.problemMark?.line?.plus(1), detail = "${e.problem ?: e.message}")
        } catch (e: YAMLException) {
            throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_NOT_YAML, null, detail = "${e.message}")
        } ?: throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_EMPTY, null)
        val lines = mutableMapOf<List<Any>, Int>()
        lines(node, emptyList(), lines)
        return ParsedSpec(toJsonElement(node), lines)
    }

    private fun compose(text: String): Node? {
        val options = LoaderOptions().apply {
            maxAliasesForCollections = 0
            allowRecursiveKeys = false
        }
        val yaml = Yaml(SafeConstructor(options), Representer(DumperOptions()), DumperOptions(), options, CoreSchemaResolver())
        rejectAnchors(yaml, text)
        return yaml.compose(StringReader(text))
    }

    /**
     * Specs don't need anchors, and an alias is walked again wherever it is
     * used: nested aliases make a small text expand without bound, and a
     * self-reference never ends. One pass over the events, before composing.
     */
    private fun rejectAnchors(yaml: Yaml, text: String) {
        yaml.parse(StringReader(text)).forEach { event ->
            if (event is NodeEvent && event.anchor != null) {
                throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_ANCHORS_UNSUPPORTED, event.startMark.line + 1)
            }
        }
    }

    private fun line(node: Node) = node.startMark.line + 1

    private fun lines(node: Node, path: List<Any>, into: MutableMap<List<Any>, Int>) {
        when (node) {
            is MappingNode -> node.value.forEach { tuple ->
                val key = (tuple.keyNode as? ScalarNode)?.value ?: return@forEach
                into[path + key] = line(tuple.keyNode)
                lines(tuple.valueNode, path + key, into)
            }
            is SequenceNode -> node.value.forEachIndexed { i, item ->
                into[path + i] = line(item)
                lines(item, path + i, into)
            }
            else -> {}
        }
    }

    private fun toJsonElement(node: Node): JsonElement = when (node) {
        is MappingNode -> {
            val entries = linkedMapOf<String, JsonElement>()
            node.value.forEach { tuple ->
                val keyNode = tuple.keyNode as? ScalarNode
                    ?: throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_KEY_NOT_TEXT, line(tuple.keyNode))
                if (keyNode.value == "<<") throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_MERGE_KEYS_UNSUPPORTED, line(keyNode))
                if (entries.containsKey(keyNode.value)) {
                    throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_KEY_TWICE, line(keyNode), params("key" to keyNode.value))
                }
                entries[keyNode.value] = toJsonElement(tuple.valueNode)
            }
            JsonObject(entries)
        }
        is SequenceNode -> JsonArray(node.value.map { toJsonElement(it) })
        is ScalarNode -> scalar(node)
        else -> throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_VALUE_UNSUPPORTED, line(node))
    }

    private fun scalar(node: ScalarNode): JsonElement {
        val v = node.value
        return when (node.tag) {
            Tag.NULL -> JsonNull
            Tag.BOOL -> JsonPrimitive(v.lowercase() == "true")
            Tag.INT -> JsonPrimitive(
                when {
                    v.startsWith("0x") -> v.substring(2).toLong(16)
                    v.startsWith("0o") -> v.substring(2).toLong(8)
                    else -> v.toLongOrNull()
                        ?: throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_NUMBER_TOO_LARGE, line(node), params("value" to v))
                }
            )
            Tag.FLOAT -> v.toDoubleOrNull()?.takeIf { it.isFinite() }?.let { JsonPrimitive(it) }
                ?: throw SpecSyntaxException(AgentSpecMessage.AGENT_SPEC_NUMBER_NOT_JSON, line(node), params("value" to v))
            else -> JsonPrimitive(v)
        }
    }

    /** Equal as data: numbers compare by value, so 1.0 and 1.00 match. */
    fun sameJson(a: JsonElement, b: JsonElement): Boolean = when {
        a is JsonObject && b is JsonObject -> a.keys == b.keys && a.keys.all { sameJson(a.getValue(it), b.getValue(it)) }
        a is JsonArray && b is JsonArray -> a.size == b.size && a.indices.all { sameJson(a[it], b[it]) }
        a is JsonNull || b is JsonNull -> a is JsonNull && b is JsonNull
        a is JsonPrimitive && b is JsonPrimitive -> when {
            a.isString || b.isString -> a.isString == b.isString && a.content == b.content
            else -> {
                val x = a.content.toBigDecimalOrNull()
                val y = b.content.toBigDecimalOrNull()
                if (x != null && y != null) x.compareTo(y) == 0 else a.content == b.content
            }
        }
        else -> false
    }

    // ── YAML writer ───────────────────────────────────────────────────────────

    private const val INLINE_WIDTH = 100
    /** A list of names (tools, helpers) stays on one line up to this. */
    private const val LIST_WIDTH = 160
    /** Lists whose items are written as blocks even when they would fit on one line. */
    private val BLOCK_ITEMS = setOf("steps", "branches", "helpers", "instructions")
    private val PLAIN = Regex("^[A-Za-z_][A-Za-z0-9_ ./@-]*$")
    private val NOT_PLAIN_WORDS = setOf("y", "n", "yes", "no", "true", "false", "on", "off", "null")

    private fun isScalar(e: JsonElement) = e is JsonPrimitive || e is JsonNull

    private fun plainSafe(s: String) =
        s.length <= 200 && PLAIN.matches(s) && !s.endsWith(" ") && s.lowercase() !in NOT_PLAIN_WORDS

    private fun quoted(s: String) = Json.encodeToString(String.serializer(), s)

    private fun key(k: String) = if (plainSafe(k)) k else quoted(k)

    /** A scalar on one line (inside [..] or {..}, or after a key). */
    private fun inlineScalar(e: JsonElement): String = when {
        e is JsonNull -> "null"
        e is JsonPrimitive && e.isString -> if (plainSafe(e.content)) e.content else quoted(e.content)
        else -> (e as JsonPrimitive).content
    }

    private fun oneLine(e: JsonElement): String? = when {
        isScalar(e) -> inlineScalar(e)
        e is JsonArray && e.all(::isScalar) -> e.joinToString(", ", "[", "]") { inlineScalar(it) }
        e is JsonObject && e.isEmpty() -> "{}"
        e is JsonObject && e.values.all { isScalar(it) || (it is JsonArray && it.all(::isScalar)) } ->
            e.entries.joinToString(", ", "{ ", " }") { (k, v) -> "${key(k)}: ${oneLine(v)}" }
        else -> null
    }

    /** A literal block (|) keeps a multi-line text readable; null when it wouldn't read back the same. */
    private fun literal(s: String, indent: Int): String? {
        if ('\n' !in s || '\r' in s || s.startsWith(" ") || s.startsWith("\t")) return null
        if (s.any { it.isISOControl() && it != '\n' && it != '\t' }) return null
        val body = s.trimEnd('\n')
        val trailing = s.length - body.length
        if (body.lines().any { it.isNotEmpty() && it.isBlank() }) return null
        val chomp = when (trailing) { 0 -> "|-"; 1 -> "|"; else -> "|+" }
        val pad = " ".repeat(indent)
        val lines = body.lines().joinToString("\n") { if (it.isEmpty()) "" else pad + it }
        return chomp + "\n" + lines + "\n".repeat(maxOf(trailing - 1, 0))
    }

    private fun value(v: JsonElement, indent: Int): String? = when {
        v is JsonPrimitive && v.isString -> literal(v.content, indent + 2)?.let { " $it" } ?: " ${inlineScalar(v)}"
        isScalar(v) -> " ${inlineScalar(v)}"
        v is JsonArray && v.isEmpty() -> " []"
        v is JsonObject && v.isEmpty() -> " {}"
        v is JsonArray && v.all(::isScalar) -> oneLine(v)?.takeIf { it.length <= LIST_WIDTH }?.let { " $it" }
        else -> null
    }

    private fun writeMapping(obj: JsonObject, indent: Int, firstPrefix: String, out: StringBuilder) {
        val pad = " ".repeat(indent)
        obj.entries.forEachIndexed { i, (k, v) ->
            out.append(if (i == 0 && firstPrefix.isNotEmpty()) firstPrefix else pad).append(key(k)).append(":")
            val simple = value(v, indent)
            when {
                simple != null -> out.append(simple).append("\n")
                v is JsonObject -> { out.append("\n"); writeMapping(v, indent + 2, "", out) }
                v is JsonArray -> { out.append("\n"); writeSequence(v, indent + 2, k in BLOCK_ITEMS, out) }
                else -> out.append(" ").append(inlineScalar(v)).append("\n")
            }
        }
    }

    private fun writeSequence(arr: JsonArray, indent: Int, blockItems: Boolean, out: StringBuilder) {
        val pad = " ".repeat(indent)
        arr.forEach { item ->
            val oneLine = oneLine(item)?.takeIf { !(blockItems && item is JsonObject) && it.length + indent + 2 <= INLINE_WIDTH + 20 }
            when {
                item is JsonPrimitive && item.isString && '\n' in item.content ->
                    out.append(pad).append("-").append(value(item, indent)).append("\n")
                oneLine != null && (isScalar(item) || item is JsonArray || item is JsonObject) ->
                    out.append(pad).append("- ").append(oneLine).append("\n")
                item is JsonObject -> writeMapping(item, indent + 2, "$pad- ", out)
                item is JsonArray -> { out.append(pad).append("-\n"); writeSequence(item, indent + 2, blockItems, out) }
                else -> out.append(pad).append("- ").append(inlineScalar(item)).append("\n")
            }
        }
    }
}

/** YAML 1.2 core schema: only true/false are booleans and only null/~ are null. */
private class CoreSchemaResolver : Resolver() {
    override fun addImplicitResolvers() {
        addImplicitResolver(Tag.BOOL, Pattern.compile("^(?:true|True|TRUE|false|False|FALSE)$"), "tTfF")
        addImplicitResolver(Tag.INT, Pattern.compile("^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$"), "-+0123456789")
        addImplicitResolver(
            Tag.FLOAT,
            Pattern.compile("^(?:[-+]?(?:\\.[0-9]+|[0-9]+(?:\\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\\.(?:inf|Inf|INF)|\\.(?:nan|NaN|NAN))$"),
            "-+0123456789.",
        )
        addImplicitResolver(Tag.NULL, Pattern.compile("^(?:~|null|Null|NULL)$"), "~nN")
        addImplicitResolver(Tag.NULL, Pattern.compile("^$"), null)
    }
}
