package com.genflowly.service

import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Rule 25: "Ask before using" names tools the step can call, never ask_user,
 * and a step inside a flow step (which can't pause) flags none.
 */
class AskBeforeValidationTest {

    private fun check(agent: String, tools: String = """{"tools":["web_search"]}""", loopSteps: String? = null) =
        GraphValidationService.check(
            nodeIds = listOfNotNull("G", "T", "L".takeIf { loopSteps != null }),
            nodeTypeById = mapOf("G" to "RESPONSE_GENERATOR", "T" to "TOOL_EXECUTOR", "L" to "LOOP"),
            entryPoint = if (loopSteps != null) "L" else "G",
            edgesJson = if (loopSteps != null) """{"edges":[{"from":"L","to":"__end__"}],"conditional_edges":[]}"""
            else """{"edges":[{"from":"T","to":"G"}],"conditional_edges":[{"from":"G","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}""",
            maxIterations = 10,
            name = null,
            isDefault = null,
            isOnlyGraph = false,
            nodePatchConfigs = emptyMap(),
            nodeConfigs = buildMap {
                put("G", agent)
                put("T", tools)
                loopSteps?.let { put("L", it) }
            },
            nodeNames = mapOf("G" to "Agent", "T" to "Tools", "L" to "Review loop"),
        ).issues.filter { it.code.orEmpty().startsWith("AGENT_ASK_BEFORE") }.map { it.stepId to it.code }

    @Test
    fun `a Tools step or an LLM step with its own list may flag its tools`() {
        assertEquals(emptyList(), check("""{"output_key":"generated_response"}""",
            tools = """{"tools":["web_search","generate_pdf"],"ask_before":["web_search"]}"""))
        assertEquals(emptyList(), check("""{"output_key":"generated_response","tools":["web_search","ask_user"],"ask_before":["web_search"]}"""))
        assertEquals(emptyList(), check("""{"output_key":"generated_response"}""", tools = """{"ask_before":["web_search"]}"""),
            "a Tools step without a list can call any built-in")
    }

    @Test
    fun `it names only the step's own tools, never ask_user`() {
        assertEquals(listOf("T" to "AGENT_ASK_BEFORE_NOT_LISTED"),
            check("""{"output_key":"generated_response"}""", tools = """{"tools":["web_search"],"ask_before":["generate_pdf"]}"""))
        assertEquals(listOf("G" to "AGENT_ASK_BEFORE_NOT_ALLOWED"),
            check("""{"output_key":"generated_response","tools":["ask_user"],"ask_before":["ask_user"]}"""))
        assertEquals(listOf("G" to "AGENT_ASK_BEFORE_INVALID"),
            check("""{"output_key":"generated_response","tools":["web_search"],"ask_before":"web_search"}"""))
        assertEquals(listOf("G" to "AGENT_ASK_BEFORE_INVALID"),
            check("""{"output_key":"generated_response","tools":["web_search"],"ask_before":["web_search",3]}"""))
    }

    @Test
    fun `a step inside a flow step can't flag a tool`() {
        val issues = check("""{"output_key":"generated_response","tools":["web_search"],"ask_before":["web_search"]}""",
            loopSteps = """{"steps":["G"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}""")
        assertEquals(listOf("G" to "AGENT_ASK_BEFORE_IN_FLOW_STEP"), issues)
    }
}
