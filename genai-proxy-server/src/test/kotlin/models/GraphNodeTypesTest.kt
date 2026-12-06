package com.genflowly.models

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The allowed node types are one list, bundled with the proxy and copied
 * byte for byte into the retrieval server.
 */
class GraphNodeTypesTest {

    @Test
    fun `the bundled list maps each allowed type to what it runs as`() {
        assertEquals(
            mapOf(
                "GENERATION" to "llm",
                "QUERY_ANALYZER" to "llm",
                "QUERY_REWRITER" to "llm",
                "RESULT_RANKER" to "llm",
                "RESPONSE_GENERATOR" to "llm",
                "MEMORY" to "memory",
                "TOOL_EXECUTOR" to "tools",
                "HUMAN_INPUT" to "human_input",
                "PARALLEL" to "parallel",
                "FOR_EACH" to "for_each",
                "LOOP" to "loop",
            ),
            GraphNodeTypes.kinds,
        )
    }

    @Test
    fun `the retrieval server ships the same file`() {
        val proxy = File("src/main/resources/config/graph-node-types.json")
        val retrieval = File("../retrieval-server/graph/node_types.json")
        assertTrue(retrieval.exists(), "missing ${retrieval.absolutePath}")
        assertEquals(proxy.readText(), retrieval.readText())
    }

    @Test
    fun `requireAllowed names the subject and the allowed types`() {
        GraphNodeTypes.requireAllowed("TOOL_EXECUTOR", "Node 'x'")
        val e = assertFailsWith<IllegalArgumentException> { GraphNodeTypes.requireAllowed("WEB_SEARCH", "Preset 'Web'") }
        assertTrue(e.message!!.startsWith("Preset 'Web' has unknown node type 'WEB_SEARCH'. Allowed types: GENERATION,"))
    }
}
