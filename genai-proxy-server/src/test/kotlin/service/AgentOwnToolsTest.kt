package com.genflowly.service

import com.genflowly.models.BuiltinTools
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.repository.CustomerToolsRepository
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * A step may list the built-in tools and the owner's own active tools: an
 * HTTP tool by its name, an MCP connector's tools as `<connector>_<tool>`, as
 * the runtime binds them (UA-429). A save refuses a name a step lists anew
 * that is neither; one the step already listed stays a warning, so an agent
 * whose tool was deleted or turned off since can still be edited.
 */
class AgentOwnToolsTest {

    private val owned = mutableListOf(
        tool("crm_lookup", "active"),
        tool("notion", "active", provider = "mcp", manifest = """[{"name":"search"},{"name":"create-page"}]"""),
        tool("draft_tool", "draft"),
        tool("old_tool", "disabled"),
    )
    private val tools = mockk<CustomerToolsRepository>().also { repo ->
        coEvery { repo.listCustomerTools("A") } answers { owned.toList() }
    }
    private val f = AgentSpecFixture(tools)

    private fun tool(name: String, status: String, provider: String = "http", manifest: String = "") = CustomerTool(
        name = name, description = "A tool of the owner's.", parameters = "{}", provider = provider, request = "{}",
        responseTransform = "{}", status = status, discoveredTools = manifest,
    )

    private fun stepConfig(vararg tools: String, prompt: String = "Answer.") =
        """{"output_key":"generated_response","system_prompt":"$prompt","tools":[${tools.joinToString(",") { "\"$it\"" }}]}"""

    private suspend fun create(vararg tools: String) = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
        name = "Own tools",
        maxIterations = 10,
        entryPoint = "a",
        edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
        nodes = listOf(NewAgentNode("a", "RESPONSE_GENERATOR", "Agent", stepConfig(*tools))),
    ))

    @Test
    fun `the known names are the built-ins and the owner's active tools, MCP ones as connector_tool`() = runTest {
        val known = f.graphService.knownToolNames("A")!!
        assertEquals(setOf("crm_lookup", "notion_search", "notion_create_page"), known - BuiltinTools.names)
        assertTrue("web_search" in known)
    }

    @Test
    fun `a step may list a built-in, an active HTTP tool and an active MCP tool`() = runTest {
        val agent = create("web_search", "crm_lookup", "notion_create_page")
        assertEquals(stepConfig("web_search", "crm_lookup", "notion_create_page"), agent.nodes.single().config)
    }

    @Test
    fun `a name that is not a tool, or a tool that is not active, is refused`() = runTest {
        for (name in listOf("nope", "draft_tool", "old_tool", "notion", "notion_delete")) {
            val e = assertFailsWith<GraphValidationException>(name) { create("web_search", name) }
            assertEquals(listOf("AGENT_STEP_TOOL_UNKNOWN"), e.issues.map { it.code }, name)
            assertEquals(name, e.issues.single().params?.get("tool"))
            assertEquals("tools", e.issues.single().field)
        }
    }

    @Test
    fun `a tool turned off since stays on the step, and the agent stays editable`() = runTest {
        val agent = create("crm_lookup")
        val step = agent.nodes.single().nodeId
        owned.replaceAll { if (it.name == "crm_lookup") it.copy(status = "disabled") else it }

        f.graphService.updateAgent("A", agent.graphId, UpdateAgentRequest(name = "Renamed"))
        val edited = f.graphService.updateAgent("A", agent.graphId, UpdateAgentRequest(
            nodes = listOf(UpdateAgentNodePatch(nodeId = step, config = stepConfig("crm_lookup", prompt = "Answer briefly."))),
        ))
        assertEquals(stepConfig("crm_lookup", prompt = "Answer briefly."), edited.nodes.single().config)

        val e = assertFailsWith<GraphValidationException> {
            f.graphService.updateAgent("A", agent.graphId, UpdateAgentRequest(
                nodes = listOf(UpdateAgentNodePatch(nodeId = step, config = stepConfig("crm_lookup", "nope"))),
            ))
        }
        assertEquals(listOf("nope"), e.issues.map { it.params?.get("tool") })
    }

    @Test
    fun `a spec that becomes a new agent can't list a tool the account doesn't have, an editor's spec warns`() = runTest {
        val spec = """
            specVersion: 1
            name: Imported
            steps:
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: {"output_key":"generated_response","tools":["notion_search","nope"]}
            routes:
              - { from: START, to: agent }
              - { from: agent, to: END }
        """.trimIndent()
        val e = assertFailsWith<AgentSpecInvalidException> { f.specService.import("A", spec, null, null) }
        assertEquals(listOf("AGENT_STEP_TOOL_UNKNOWN" to "nope"), e.issues.map { it.code to it.params?.get("tool") })
        assertEquals(listOf(7), e.issues.map { it.line })
        assertEquals(listOf("nope"), f.specService.validate("A", spec, null).issues.map { it.params?.get("tool") })

        val editor = f.specService.validate("A", spec, null, stepIds = mapOf("agent" to "NODagent"))
        assertEquals(emptyList(), editor.issues)
        assertEquals(listOf("AGENT_STEP_TOOL_UNKNOWN"), editor.warnings.map { it.code })
    }

    @Test
    fun `the agent's check reports a tool it can't bind as a warning`() = runTest {
        val agent = create("crm_lookup")
        owned.removeIf { it.name == "crm_lookup" }

        val check = f.graphService.validationOf("A", agent.graphId)
        assertEquals(emptyList(), check.issues)
        assertEquals(listOf("AGENT_STEP_TOOL_UNKNOWN"), check.warnings.map { it.code })
    }
}
