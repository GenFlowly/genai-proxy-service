package com.genflowly.service

import com.genflowly.messages.AgentMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.models.api.UpdateAgentRequest
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * A Coding step runs on the user's Mac, so a developer API key may not add one, nor change an
 * agent that has one in any way, its other steps and its default flag included (UA-705). A
 * signed-in session may.
 */
class DeveloperKeyCodingStepsTest {

    private val f = AgentSpecFixture()
    private val graphs get() = f.graphService

    private val coding = """{"agent":"claude-code","workspace":"repo","input_template":"{original_query}"}"""
    private val answer = """{"output_key":"generated_response","input_template":"{coding_result}"}"""
    private val plain = """{"output_key":"generated_response","input_template":"{original_query}"}"""

    private fun codeAgent() = CreateGraphAgentRequest(
        name = "Agent", maxIterations = 5, entryPoint = "code", isDefault = false,
        edges = """{"edges":[{"from":"code","to":"answer"},{"from":"answer","to":"__end__"}]}""",
        nodes = listOf(
            NewAgentNode(tempId = "code", nodeType = "CODING_AGENT", name = "Code", config = coding),
            NewAgentNode(tempId = "answer", nodeType = "RESPONSE_GENERATOR", name = "Answer", config = answer),
        ),
    )

    private fun plainAgent() = CreateGraphAgentRequest(
        name = "Plain", maxIterations = 5, entryPoint = "answer", isDefault = false,
        edges = """{"edges":[{"from":"answer","to":"__end__"}]}""",
        nodes = listOf(NewAgentNode(tempId = "answer", nodeType = "RESPONSE_GENERATOR", name = "Answer", config = plain)),
    )

    private suspend fun <T> asKey(block: suspend () -> T): T = withContext(DeveloperKeyCaller) { block() }

    private suspend fun assertRefused(block: suspend () -> Unit) {
        val e = assertFailsWith<InvalidInputException> { block() }
        assertEquals(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION, e.serverMessage)
    }

    @Test
    fun `a key can't create an agent with a Coding step, a session can`() = runTest {
        assertRefused { asKey { graphs.createGraphAgent("CU1", codeAgent()) } }
        assertEquals(0, f.graphs.size)

        graphs.createGraphAgent("CU1", codeAgent())
        assertEquals(1, f.graphs.size)
    }

    @Test
    fun `a key can't add a Coding step to an agent, nor change an agent that has one in any way`() = runTest {
        val plainOne = asKey { graphs.createGraphAgent("CU1", plainAgent()) }
        assertRefused {
            asKey {
                graphs.updateAgent("CU1", plainOne.graphId, UpdateAgentRequest(
                    entryPoint = "code",
                    edges = """{"edges":[{"from":"code","to":"${plainOne.nodes.single().nodeId}"},{"from":"${plainOne.nodes.single().nodeId}","to":"__end__"}]}""",
                    addNodes = listOf(NewAgentNode(tempId = "code", nodeType = "CODING_AGENT", name = "Code", config = coding)),
                ))
            }
        }

        val codeOne = graphs.createGraphAgent("CU1", codeAgent())
        val codeStep = codeOne.nodes.single { it.nodeType == "CODING_AGENT" }
        val answerStep = codeOne.nodes.single { it.nodeType == "RESPONSE_GENERATOR" }
        assertRefused {
            asKey {
                graphs.updateAgent("CU1", codeOne.graphId, UpdateAgentRequest(
                    nodes = listOf(UpdateAgentNodePatch(codeStep.nodeId, "Code", coding.replace("\"repo\"", "\"other\""))),
                ))
            }
        }
        assertRefused {
            asKey {
                graphs.updateAgent("CU1", codeOne.graphId, UpdateAgentRequest(
                    nodes = listOf(UpdateAgentNodePatch(answerStep.nodeId, "Final answer", answer)),
                ))
            }
        }
        assertRefused { asKey { graphs.updateAgent("CU1", codeOne.graphId, UpdateAgentRequest(name = "Renamed")) } }
        assertEquals("Renamed", graphs.updateAgent("CU1", codeOne.graphId, UpdateAgentRequest(name = "Renamed")).name)
    }

    @Test
    fun `a key can't make an agent with a Coding step the default`() = runTest {
        val codeOne = graphs.createGraphAgent("CU1", codeAgent())

        assertRefused { asKey { graphs.updateAgent("CU1", codeOne.graphId, UpdateAgentRequest(isDefault = true)) } }
        graphs.updateAgent("CU1", codeOne.graphId, UpdateAgentRequest(isDefault = true))
    }
}
