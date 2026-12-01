package com.genflowly.service

import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/**
 * Helpers never call helpers: a helper profile's own `subagents` list in a
 * Tools step's config is dropped when the config is stored, and everything
 * else in the config (including `vendor` and `model`) is kept.
 */
class HelperProfileConfigTest {

    private val graphRepo = mockk<GraphRepository>(relaxed = true)
    private val service = GraphService(graphRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true))

    private val toolsConfig = """{"tools":["spawn_agent"],"subagents":[
        {"name":"checker","description":"checks facts","vendor":"xai","model":"grok-4.3","tools":["web_search"],
         "subagents":[{"name":"deeper","description":"nested"}]},
        {"name":"writer","description":"writes"}]}"""

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun helpersOf(config: String) =
        Json.parseToJsonElement(config).jsonObject.getValue("subagents").jsonArray.map { it.jsonObject }

    @Test
    fun `creating a graph drops nested helpers and keeps the rest`() = runTest {
        val stored = slot<String>()
        coEvery { graphRepo.getCustomerGraph(any()) } returns mapOf("graphId" to s("GR1"))

        service.createGraphAgent(
            "CU1",
            CreateGraphAgentRequest(
                name = "Helpers", maxIterations = 10, entryPoint = "a", isDefault = false,
                edges = """{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a","condition_type":"tool_route",""" +
                    """"routes":{"builtin":"t","caller":"__end__","none":"__end__"}}]}""",
                nodes = listOf(
                    NewAgentNode(tempId = "a", nodeType = "RESPONSE_GENERATOR", name = "Agent", config = """{"output_key":"generated_response"}"""),
                    NewAgentNode(tempId = "t", nodeType = "TOOL_EXECUTOR", name = "Tools", config = toolsConfig),
                ),
            ),
        )

        coVerify { graphRepo.createCustomerGraphNode("CU1", any(), "TOOL_EXECUTOR", "Tools", capture(stored)) }
        val helpers = helpersOf(stored.captured)
        assertEquals(listOf("checker", "writer"), helpers.map { it.getValue("name").toString().trim('"') })
        assertFalse(helpers[0].containsKey("subagents"))
        assertEquals("\"xai\"", helpers[0].getValue("vendor").toString())
        assertEquals("\"grok-4.3\"", helpers[0].getValue("model").toString())
    }

    @Test
    fun `updating a Tools step drops nested helpers, other steps are stored as sent`() = runTest {
        coEvery { graphRepo.getCustomerGraph("GR1") } returns mapOf(
            "graphId" to s("GR1"), "customerId" to s("CU1"), "name" to s("Helpers"),
            "nodeIds" to AttributeValue.builder().l(s("NODa"), s("NODt")).build(),
            "entryPoint" to s("NODa"),
            "edges" to s("""{"edges":[{"from":"NODt","to":"NODa"}],"conditional_edges":[{"from":"NODa","condition_type":"tool_route","routes":{"builtin":"NODt","caller":"__end__","none":"__end__"}}]}"""),
        )
        coEvery { graphRepo.listCustomerGraphNodes("CU1") } returns listOf(
            mapOf("nodeId" to s("NODa"), "nodeType" to s("RESPONSE_GENERATOR"), "name" to s("Agent"), "config" to s("{}")),
            mapOf("nodeId" to s("NODt"), "nodeType" to s("TOOL_EXECUTOR"), "name" to s("Tools"), "config" to s("{}")),
        )
        coEvery { graphRepo.listCustomerGraphs("CU1") } returns listOf(mapOf("graphId" to s("GR1")), mapOf("graphId" to s("GR2")))
        val agentConfig = """{"output_key":"generated_response","subagents":[{"name":"x","subagents":[]}]}"""
        val toolsStored = slot<String>()
        val agentStored = slot<String>()

        runCatching {
            service.updateAgent(
                "CU1", "GR1",
                UpdateAgentRequest(nodes = listOf(
                    UpdateAgentNodePatch(nodeId = "NODt", config = toolsConfig),
                    UpdateAgentNodePatch(nodeId = "NODa", config = agentConfig),
                )),
            )
        }

        coVerify { graphRepo.updateCustomerGraphNode("NODt", "TOOL_EXECUTOR", any(), capture(toolsStored)) }
        coVerify { graphRepo.updateCustomerGraphNode("NODa", "RESPONSE_GENERATOR", any(), capture(agentStored)) }
        assertFalse(helpersOf(toolsStored.captured)[0].containsKey("subagents"))
        assertEquals(agentConfig, agentStored.captured)
    }

    @Test
    fun `an LLM step may list only its owner's helpers and the built-ins`() = runTest {
        val helperRepo = mockk<com.genflowly.repository.HelperRepository>()
        coEvery { helperRepo.getHelper("CU1", "HLPMINE") } returns com.genflowly.models.api.Helper(id = "HLPMINE", name = "mine")
        coEvery { helperRepo.getHelper("CU1", "HLPTHEIRS") } returns null
        val guarded = GraphService(
            graphRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
            HelperService(helperRepo, graphRepo, mockk(relaxed = true)),
        )
        coEvery { graphRepo.getCustomerGraph(any()) } returns mapOf("graphId" to s("GR1"))
        fun request(ids: String) = CreateGraphAgentRequest(
            name = "Helpers", maxIterations = 10, entryPoint = "a", isDefault = false,
            edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
            nodes = listOf(NewAgentNode(tempId = "a", nodeType = "RESPONSE_GENERATOR", name = "Agent",
                config = """{"output_key":"generated_response","helperIds":[$ids]}""")),
        )

        guarded.createGraphAgent("CU1", request(""""HLPMINE","HLP_REVIEWER""""))
        val e = kotlin.test.assertFailsWith<IllegalArgumentException> {
            guarded.createGraphAgent("CU1", request(""""HLPMINE","HLPTHEIRS""""))
        }
        assertEquals(true, e.message!!.endsWith("lists unknown helper 'HLPTHEIRS'."), e.message)
    }
}
