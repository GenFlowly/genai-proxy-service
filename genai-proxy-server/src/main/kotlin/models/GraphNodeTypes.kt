package com.genflowly.models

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

    val kinds: Map<String, String> by lazy {
        val text = checkNotNull(GraphNodeTypes::class.java.classLoader.getResourceAsStream(RESOURCE)) {
            "Bundled resource '$RESOURCE' not found on the classpath"
        }.bufferedReader(Charsets.UTF_8).use { it.readText() }
        Json.parseToJsonElement(text).jsonObject.getValue("nodeTypes").jsonObject
            .mapValues { (_, kind) -> kind.jsonPrimitive.content }
    }

    val allowed: Set<String> get() = kinds.keys

    /** @throws IllegalArgumentException (→ 400) naming the allowed types. */
    fun requireAllowed(nodeType: String, subject: String) {
        require(nodeType in kinds) {
            "$subject has unknown node type '$nodeType'. Allowed types: ${kinds.keys.joinToString(", ")}."
        }
    }
}
