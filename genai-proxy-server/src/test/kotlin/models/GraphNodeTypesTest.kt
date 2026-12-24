package com.genflowly.models

import com.genflowly.messages.AgentMessage
import com.genflowly.messages.InvalidInputException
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
                "APPROVAL" to "approval",
                "PARALLEL" to "parallel",
                "FOR_EACH" to "for_each",
                "LOOP" to "loop",
                "ROUTE" to "route",
                "CODING_AGENT" to "coding",
            ),
            GraphNodeTypes.kinds,
        )
    }

    @Test
    fun `the bundled file gives a GENERATION step without an output name the answer, a Coding agent step coding_result, and no other type a default`() {
        assertEquals(mapOf("GENERATION" to "generated_response", "CODING_AGENT" to "coding_result"), GraphNodeTypes.defaultOutputKeys)
    }

    @Test
    fun `the retrieval server ships the same file`() {
        val proxy = File("src/main/resources/config/graph-node-types.json")
        val retrieval = File("../retrieval-server/engine/graph/node_types.json")
        assertTrue(retrieval.exists(), "missing ${retrieval.absolutePath}")
        assertEquals(proxy.readText(), retrieval.readText())
    }

    @Test
    fun `requireAllowed names the subject and the allowed types, with its caller's code`() {
        GraphNodeTypes.requireAllowed("TOOL_EXECUTOR", AgentMessage.AGENT_NODE_TYPE_UNKNOWN, "node" to "x")
        val e = assertFailsWith<InvalidInputException> {
            GraphNodeTypes.requireAllowed("WEB_SEARCH", AgentMessage.AGENT_NODE_PRESET_TYPE_UNKNOWN, "name" to "Web")
        }
        assertTrue(e.message!!.startsWith("Preset 'Web' has unknown node type 'WEB_SEARCH'. Allowed types: GENERATION,"))
        assertEquals(AgentMessage.AGENT_NODE_PRESET_TYPE_UNKNOWN, e.serverMessage)
        assertEquals("Web", e.params["name"])
        assertEquals("WEB_SEARCH", e.params["nodeType"])
        assertTrue(e.params.getValue("allowed").startsWith("GENERATION, "), e.params.toString())
    }
}
