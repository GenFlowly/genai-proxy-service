package com.genflowly.models

import com.genflowly.messages.ServerMessage
import com.genflowly.messages.requireInput
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * The graph node types the agent runtime executes, each mapped to what it
 * runs as (llm, memory, tools, human_input). Bundled data shared with the
 * retrieval server, which ships a byte-identical copy at
 * retrieval-server/graph/node_types.json.
 */
object GraphNodeTypes {
    private const val RESOURCE = "config/graph-node-types.json"

    /** The kind of a Coding agent step, which runs a coding CLI on the person's Mac. */
    const val CODING_KIND = "coding"

    private val shared by lazy {
        val text = checkNotNull(GraphNodeTypes::class.java.classLoader.getResourceAsStream(RESOURCE)) {
            "Bundled resource '$RESOURCE' not found on the classpath"
        }.bufferedReader(Charsets.UTF_8).use { it.readText() }
        Json.parseToJsonElement(text).jsonObject
    }

    val kinds: Map<String, String> by lazy {
        shared.getValue("nodeTypes").jsonObject.mapValues { (_, kind) -> kind.jsonPrimitive.content }
    }

    /** The key a step of a type writes when its config has neither an output_key nor output fields. */
    val defaultOutputKeys: Map<String, String> by lazy {
        shared["defaultOutputKeys"]?.jsonObject?.mapValues { (_, key) -> key.jsonPrimitive.content }.orEmpty()
    }

    val allowed: Set<String> get() = kinds.keys

    /** Whether a step of [nodeType] is a Coding agent step. */
    fun isCoding(nodeType: String?): Boolean = kinds[nodeType] == CODING_KIND

    /** @throws com.genflowly.messages.InvalidInputException (→ 400) as [message] about [subject], naming the allowed types. */
    fun requireAllowed(nodeType: String, message: ServerMessage, vararg subject: Pair<String, Any?>) =
        requireInput(nodeType in kinds, message, *subject, "nodeType" to nodeType, "allowed" to kinds.keys.joinToString(", "))
}
