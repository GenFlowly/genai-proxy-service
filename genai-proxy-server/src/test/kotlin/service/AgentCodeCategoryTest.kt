package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AgentCategory
import com.genflowly.models.VersionedType
import com.genflowly.models.api.AgentResponse
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.CreateAgentRequest
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.models.api.UpdateAgentRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The CODE category is the server's to set: an agent with a Coding agent
 * step is CODE whatever was asked, CODE can't be asked for without one, and
 * an agent that loses its last coding step falls back to what was asked, or
 * CONVERSATION.
 */
class AgentCodeCategoryTest {

    private val f = AgentSpecFixture()
    private val graphs get() = f.graphService
    private val json = Json { encodeDefaults = true }

    private val coding = """{"agent":"claude-code","workspace":"repo","input_template":"{original_query}"}"""
    private val answer = """{"output_key":"generated_response","input_template":"{coding_result}"}"""

    private val codeSteps = listOf(
        NewAgentNode(tempId = "code", nodeType = "CODING_AGENT", name = "Code", config = coding),
        NewAgentNode(tempId = "answer", nodeType = "RESPONSE_GENERATOR", name = "Answer", config = answer),
    )
    private val codeEdges = """{"edges":[{"from":"code","to":"answer"},{"from":"answer","to":"__end__"}]}"""

    private val plainSteps = listOf(
        NewAgentNode(tempId = "answer", nodeType = "RESPONSE_GENERATOR", name = "Answer",
            config = """{"output_key":"generated_response","input_template":"{original_query}"}"""),
    )
    private val plainEdges = """{"edges":[{"from":"answer","to":"__end__"}]}"""

    private suspend fun create(
        nodes: List<NewAgentNode>,
        edges: String,
        category: String?,
        owner: String = "CU1",
    ): AgentResponse = graphs.createGraphAgent(
        owner,
        CreateGraphAgentRequest(
            name = "Agent", maxIterations = 5, entryPoint = nodes.first().tempId, isDefault = false,
            edges = edges, category = category, nodes = nodes,
        ),
        isSystem = owner == SYSTEM_GRAPH_OWNER,
    )

    private fun storedCategory(graphId: String) = f.graphs.getValue(graphId)["category"]?.s()

    private suspend fun assertRefusedCode(block: suspend () -> Unit) {
        val e = assertFailsWith<InvalidInputException> { block() }
        assertEquals(AgentMessage.AGENT_CATEGORY_CODE_NEEDS_CODING_STEP, e.serverMessage)
    }

    @Test
    fun `an agent created with a coding step and category CONVERSATION is stored as CODE`() = runTest {
        val agent = create(codeSteps, codeEdges, "CONVERSATION")

        assertEquals("CODE", agent.category)
        assertEquals("CODE", storedCategory(agent.graphId))
        assertEquals("CODE", f.versionStore.versionsOf(agent.graphId).single().let {
            json.decodeFromString(EditorGraph.serializer(), it.snapshot!!).category
        })
    }

    @Test
    fun `an unknown category is refused even with a coding step, and the allowed list names CODE`() = runTest {
        val agent = create(codeSteps, codeEdges, null)

        val e = assertFailsWith<InvalidInputException> {
            graphs.updateAgent("CU1", agent.graphId, UpdateAgentRequest(category = "CODING"))
        }

        assertEquals(AgentMessage.AGENT_CATEGORY_INVALID, e.serverMessage)
        assertEquals("category must be one of CONVERSATION|CODE|MEMORY|TITLE_CREATOR|INSTRUCTIONS", e.message)
    }

    @Test
    fun `an agent created without a coding step can't ask for CODE`() = runTest {
        assertRefusedCode { create(plainSteps, plainEdges, "CODE") }
    }

    @Test
    fun `nothing is written when CODE is refused`() = runTest {
        assertFailsWith<InvalidInputException> { create(plainSteps, plainEdges, "CODE") }
        assertTrue(f.graphs.isEmpty())
        assertEquals(0, f.writes)
    }

    @Test
    fun `a generation agent can't ask for CODE either`() = runTest {
        f.addInstruction("CU1", "INS-1", "Writer", "Write.")
        assertRefusedCode {
            graphs.createGenerationAgent(
                "CU1",
                CreateAgentRequest(name = "Gen", instructionId = "INS-1", category = "CODE"),
            )
        }
    }

    @Test
    fun `an update that adds a coding step moves the agent to CODE`() = runTest {
        val agent = create(plainSteps, plainEdges, "MEMORY")
        val answerId = agent.nodes.single().nodeId

        val updated = graphs.updateAgent(
            "CU1", agent.graphId,
            UpdateAgentRequest(
                addNodes = listOf(NewAgentNode(tempId = "code", nodeType = "CODING_AGENT", name = "Code", config = coding)),
                entryPoint = "code",
                edges = """{"edges":[{"from":"code","to":"$answerId"},{"from":"$answerId","to":"__end__"}]}""",
            ),
        )

        assertEquals("CODE", updated.category)
        assertEquals("CODE", storedCategory(agent.graphId))
    }

    @Test
    fun `an update that asks for another category keeps a Code agent CODE`() = runTest {
        val agent = create(codeSteps, codeEdges, null)

        assertEquals("CODE", graphs.updateAgent("CU1", agent.graphId, UpdateAgentRequest(category = "TITLE_CREATOR")).category)
        assertEquals("CODE", storedCategory(agent.graphId))
    }

    private suspend fun removeCodingStep(agent: AgentResponse, category: String?): AgentResponse {
        val code = agent.nodes.single { it.nodeType == "CODING_AGENT" }.nodeId
        val answerId = agent.nodes.single { it.nodeType == "RESPONSE_GENERATOR" }.nodeId
        return graphs.updateAgent(
            "CU1", agent.graphId,
            UpdateAgentRequest(
                removeNodeIds = listOf(code),
                entryPoint = answerId,
                edges = """{"edges":[{"from":"$answerId","to":"__end__"}]}""",
                nodes = listOf(UpdateAgentNodePatch(
                    answerId, config = """{"output_key":"generated_response","input_template":"{original_query}"}""",
                )),
                category = category,
            ),
        )
    }

    @Test
    fun `removing the last coding step moves the agent to CONVERSATION when nothing else is asked`() = runTest {
        val agent = create(codeSteps, codeEdges, null)

        val updated = removeCodingStep(agent, category = null)

        assertEquals("CONVERSATION", updated.category)
        assertEquals("CONVERSATION", storedCategory(agent.graphId))
    }

    @Test
    fun `removing the last coding step moves the agent to the category asked`() = runTest {
        val agent = create(codeSteps, codeEdges, null)

        assertEquals("INSTRUCTIONS", removeCodingStep(agent, category = "INSTRUCTIONS").category)
        assertEquals("INSTRUCTIONS", storedCategory(agent.graphId))
    }

    @Test
    fun `the CODE a Code agent carries as it loses its last coding step is not a choice`() = runTest {
        val agent = create(codeSteps, codeEdges, null)

        assertEquals("CONVERSATION", removeCodingStep(agent, category = "CODE").category)
    }

    @Test
    fun `an agent without a coding step can't be updated to CODE`() = runTest {
        val agent = create(plainSteps, plainEdges, null)

        assertRefusedCode { graphs.updateAgent("CU1", agent.graphId, UpdateAgentRequest(category = "CODE")) }
        assertEquals("CONVERSATION", storedCategory(agent.graphId))
    }

    @Test
    fun `a fork of a Code agent is CODE`() = runTest {
        val system = create(codeSteps, codeEdges, "CONVERSATION", owner = SYSTEM_GRAPH_OWNER)
        // A System agent saved before CODE existed still says CONVERSATION.
        f.graphs[system.graphId] = f.graphs.getValue(system.graphId) +
            ("category" to AttributeValue.builder().s("CONVERSATION").build())

        val fork = graphs.forkAgent("CU1", system.graphId)

        assertEquals("CODE", fork.category)
        assertEquals("CODE", storedCategory(fork.graphId))
    }

    @Test
    fun `a committed version with a coding step is CODE, and one without falls back`() = runTest {
        val versioning = VersioningService(
            f.versionStore.repo, null, listOf(AgentVersionAdapter(f.graphService, f.specService)),
        )
        val agent = create(plainSteps, plainEdges, null)
        val answerId = agent.nodes.single().nodeId
        val withCode = EditorGraph(
            name = "Agent", category = "CONVERSATION", maxIterations = 5, entryPoint = "new-1",
            edges = """{"edges":[{"from":"new-1","to":"$answerId"},{"from":"$answerId","to":"__end__"}]}""",
            nodes = listOf(
                EditorGraphNode("new-1", "CODING_AGENT", "Code", coding),
                EditorGraphNode(answerId, "RESPONSE_GENERATOR", "Answer", answer),
            ),
        )
        fun snapshot(graph: EditorGraph) = json.encodeToJsonElement(EditorGraph.serializer(), graph)

        val saved = versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(1, null, snapshot(withCode)))
        versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(saved.draft!!.rev))

        assertEquals("CODE", graphs.getAgent("CU1", agent.graphId).category)
        assertEquals("CODE", storedCategory(agent.graphId))

        // The editor's draft of a Code agent says CODE; dropping the coding step commits it as CONVERSATION.
        val back = EditorGraph(
            name = "Agent", category = "CODE", maxIterations = 5, entryPoint = answerId,
            edges = """{"edges":[{"from":"$answerId","to":"__end__"}]}""",
            nodes = listOf(EditorGraphNode(answerId, "RESPONSE_GENERATOR", "Answer", plainSteps.single().config)),
        )
        val draft = versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(2, null, snapshot(back)))
        versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(draft.draft!!.rev))

        assertEquals("CONVERSATION", graphs.getAgent("CU1", agent.graphId).category)
    }

    @Test
    fun `a Code agent reads no request variables, only the chat's`() = runTest {
        assertFalse(graphs.readsRequestVariables(AgentCategory.CODE.name))
        assertFalse(graphs.readsRequestVariables(AgentCategory.CONVERSATION.name))
        assertTrue(graphs.readsRequestVariables(AgentCategory.MEMORY.name))

        // The chat's own values pass, even with MEMORY asked for...
        val prompt = """{"agent":"claude-code","workspace":"repo","input_template":"{original_query} on {current_date}"}"""
        val agent = create(listOf(codeSteps[0].copy(config = prompt), codeSteps[1]), codeEdges, "MEMORY")
        assertEquals("CODE", agent.category)

        // ...but a key no step writes is refused, as for a conversation agent.
        val unwritten = """{"agent":"claude-code","workspace":"repo","input_template":"{memory_text}"}"""
        val e = assertFailsWith<GraphValidationException> {
            create(listOf(codeSteps[0].copy(config = unwritten), codeSteps[1]), codeEdges, "MEMORY")
        }
        assertEquals(listOf("AGENT_STEP_READS_UNWRITTEN"), e.issues.map { it.code })
    }

    // ── Specs ─────────────────────────────────────────────────────────────────

    private fun spec(category: String, withCoding: Boolean) = buildString {
        appendLine("specVersion: 1")
        appendLine("name: Fixer")
        appendLine("category: $category")
        appendLine("steps:")
        if (withCoding) {
            appendLine("  - id: code")
            appendLine("    type: CODING_AGENT")
            appendLine("    name: Code")
            appendLine("    config:")
            appendLine("      agent: claude-code")
            appendLine("      workspace: repo")
            appendLine("      input_template: \"{original_query}\"")
        }
        appendLine("  - id: answer")
        appendLine("    type: RESPONSE_GENERATOR")
        appendLine("    name: Answer")
        appendLine("    config:")
        appendLine("      output_key: generated_response")
        appendLine("      input_template: \"${if (withCoding) "{coding_result}" else "{original_query}"}\"")
        appendLine("routes:")
        if (withCoding) {
            appendLine("  - { from: START, to: code }")
            appendLine("  - { from: code, to: answer }")
        } else {
            appendLine("  - { from: START, to: answer }")
        }
        appendLine("  - { from: answer, to: END }")
    }

    @Test
    fun `a spec with a coding step imports as CODE, and exports and re-imports the same`() = runTest {
        val agent = f.specService.import("CU1", spec("code", withCoding = true), null, null).agent
        assertEquals("CODE", agent.category)

        val text = f.specService.render(f.specService.export("CU1", agent.graphId), "yaml")
        assertTrue(text.lines().contains("category: code"), text)
        val again = f.specService.import("CU1", text, null, null).agent
        assertEquals("CODE", again.category)
        assertEquals(text, f.specService.render(f.specService.export("CU1", again.graphId), "yaml"))
    }

    @Test
    fun `a spec with a coding step that says conversation imports as CODE`() = runTest {
        assertEquals("CODE", f.specService.import("CU1", spec("conversation", withCoding = true), null, null).agent.category)
    }

    @Test
    fun `a spec that says code without a coding step is refused on its category line`() = runTest {
        val issues = f.specService.validate("CU1", spec("code", withCoding = false), null).issues
        val issue = issues.single()
        assertEquals(AgentMessage.AGENT_CATEGORY_CODE_NEEDS_CODING_STEP.name, issue.code)
        assertEquals("category", issue.field)
        assertEquals(3, issue.line)

        assertFailsWith<AgentSpecInvalidException> { f.specService.import("CU1", spec("code", withCoding = false), null, null) }
        assertTrue(f.graphs.isEmpty())
    }

    @Test
    fun `an unknown category's issue lists code among the allowed`() = runTest {
        val issue = f.specService.validate("CU1", spec("coding", withCoding = true), null).issues.single()
        assertEquals("category is one of conversation, code, memory, title_creator, instructions.", issue.message)
    }
}
