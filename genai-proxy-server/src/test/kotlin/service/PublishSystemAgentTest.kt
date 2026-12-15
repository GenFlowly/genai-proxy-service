package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.RequestAgentMapRepository
import io.mockk.coEvery
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * publishSystemAgent is the write path behind POST /admin/system-agents —
 * shared NON-default System templates (the agent-loop template is its first
 * user). Pinned here: System ownership, the isDefault=false pin (a template
 * publish must never displace the System default graph and silently flip
 * graphless customers), tempId substitution, and that the agent-loop topology
 * (a cycle closed only by a tool_route edge, no reflection node) passes
 * validation — the exemption the template relies on.
 */
class PublishSystemAgentTest {

    private val graphRepo = mockk<GraphRepository>(relaxed = true)
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true)
    private val requestAgentMapRepo = mockk<RequestAgentMapRepository>(relaxed = true)
    private val cacheVersions = mockk<CacheVersionService>(relaxed = true)
    private val graphs = linkedMapOf<String, Map<String, AttributeValue>>()
    private val nodes = mutableMapOf<String, MutableList<Map<String, AttributeValue>>>()
    private val store = FakeVersionStore(graphs, nodes).also { it.backReadsOf(graphRepo) }
    private val service = GraphService(graphRepo, instructionRepo, requestAgentMapRepo, cacheVersions, versions = store.repo)

    /** The agent-loop template, exactly as the admin panel publishes it. */
    private fun agentLoopRequest(isDefault: Boolean = false) = CreateGraphAgentRequest(
        name = "Agent",
        maxIterations = 40,
        entryPoint = "memory",
        edges = """{"edges":[{"from":"memory","to":"generator"},{"from":"tools","to":"generator"}],""" +
            """"conditional_edges":[{"from":"generator","condition_type":"tool_route",""" +
            """"routes":{"builtin":"tools","caller":"__end__","none":"__end__"}}]}""",
        isDefault = isDefault,
        nodes = listOf(
            NewAgentNode(tempId = "memory", nodeType = "MEMORY", name = "Memory", config = "{}"),
            NewAgentNode(
                tempId = "generator", nodeType = "RESPONSE_GENERATOR", name = "Agent",
                config = """{"response_format":"text","include_conversation_history":true,""" +
                    """"is_streaming":true,"output_key":"generated_response","input_template":"{original_query}"}""",
            ),
            NewAgentNode(
                tempId = "tools", nodeType = "TOOL_EXECUTOR", name = "Tools",
                config = """{"tools":["search_knowledge_base","web_search","generate_pdf"]}""",
            ),
        ),
    )

    /** The last agent written: its edges, whether it is default, and its steps as (owner, nodeId, nodeType). */
    private fun written(): Triple<String, Boolean, List<Triple<String, String, String>>> {
        val graph = graphs.values.last()
        val ids = graph.getValue("nodeIds").l().map { it.s() }
        val steps = nodes.values.flatten().associateBy { it.getValue("nodeId").s() }
        return Triple(
            graph.getValue("edges").s(),
            graph.getValue("isDefault").bool(),
            ids.map { id -> steps.getValue(id).let { Triple(it.getValue("customerId").s(), id, it.getValue("nodeType").s()) } },
        )
    }

    @Test
    fun `publishes the agent-loop template as a System-owned non-default agent`() = runTest {
        val response = service.publishSystemAgent(agentLoopRequest())
        val (edges, isDefault, nodeWrites) = written()

        assertTrue(nodeWrites.all { it.first == SYSTEM_GRAPH_OWNER })
        assertEquals(
            listOf("MEMORY", "RESPONSE_GENERATOR", "TOOL_EXECUTOR"),
            nodeWrites.map { it.third },
        )
        assertFalse(isDefault)
        assertTrue(response.isSystem)
        assertEquals(40, response.maxIterations)
        assertEquals(3, response.nodes.size)

        // tempIds were substituted everywhere: the stored edges reference the
        // generated node ids, never the client's temp names.
        val generatedIds = nodeWrites.map { it.second }
        assertTrue(generatedIds.all { edges.contains(it) || response.entryPoint == it })
        listOf("\"memory\"", "\"generator\"", "\"tools\"").forEach {
            assertFalse(edges.contains(it), "edges still reference tempId $it")
        }
        assertTrue(generatedIds.contains(response.entryPoint))
    }

    @Test
    fun `isDefault is pinned to false even when the request asks for default`() = runTest {
        service.publishSystemAgent(agentLoopRequest(isDefault = true))

        assertFalse(written().second)
    }

    @Test
    fun `category defaults to CONVERSATION and an explicit one passes through`() = runTest {
        assertEquals("CONVERSATION", service.publishSystemAgent(agentLoopRequest()).category)
        assertEquals(
            "MEMORY",
            service.publishSystemAgent(agentLoopRequest().copy(category = "MEMORY")).category,
        )
    }

    @Test
    fun `an unknown category is rejected before anything is written`() = runTest {
        kotlin.test.assertFailsWith<IllegalArgumentException> {
            service.publishSystemAgent(agentLoopRequest().copy(category = "NOT_A_CATEGORY"))
        }
        assertTrue(graphs.isEmpty() && store.versions.isEmpty())
    }

    @Test
    fun `a publish is the agent's first version, made by an admin`() = runTest {
        val response = service.publishSystemAgent(agentLoopRequest())

        val version = store.versionsOf(response.graphId).single()
        assertEquals(1 to "ADMIN", version.version to version.reason)
        assertEquals(SYSTEM_GRAPH_OWNER, version.ownerId)
    }
}
