package com.genflowly.service

import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.messages.InvalidInputException
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * A conversation agent's LLM step may have no instruction: the editor adds
 * one that way, and the step answers on the run's instruction or the default
 * persona. A request agent's step resolves its action from its instruction,
 * so it must name one, and a step that names one must name one that exists.
 */
class GenerationStepInstructionTest {

    private val f = AgentSpecFixture()

    private suspend fun create(config: String, category: String? = null) = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
        name = "Steps",
        maxIterations = 10,
        entryPoint = "a",
        edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
        nodes = listOf(NewAgentNode("a", "GENERATION", "Step", config)),
        category = category,
    ))

    @Test
    fun `a conversation agent's step with no instruction saves`() = runTest {
        val config = """{"input_template":"{original_query}","response_format":"text","output_key":"generated_response"}"""
        assertEquals(config, create(config).nodes.single().config)
    }

    @Test
    fun `a step naming an instruction that doesn't exist is refused`() = runTest {
        val e = assertFailsWith<InvalidInputException> {
            create("""{"instruction_id":"INS-missing","output_key":"generated_response"}""")
        }
        assertEquals("AGENT_NODE_INSTRUCTION_NOT_FOUND", e.serverMessage.name)
    }

    @Test
    fun `a request agent's step must name an instruction`() = runTest {
        val e = assertFailsWith<InvalidInputException> {
            create("""{"input_template":"{original_query}","output_key":"generated_response"}""", category = "TITLE_CREATOR")
        }
        assertEquals("AGENT_NODE_GENERATION_CONFIG_INVALID", e.serverMessage.name)
    }

    @Test
    fun `a conversation spec's step with no instruction checks clean`() = runTest {
        val spec = """
            specVersion: 1
            name: Plain
            steps:
              - id: answer
                type: GENERATION
                name: Answer
                config: {"input_template":"{original_query}","output_key":"generated_response"}
            routes:
              - { from: START, to: answer }
              - { from: answer, to: END }
        """.trimIndent()
        assertEquals(emptyList(), f.specService.validate("A", spec, null).issues)
    }
}
