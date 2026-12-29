package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.ShareRole
import com.genflowly.models.api.CreateAgentRequest
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentNodePatch
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.repository.InstructionRepository
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * F-13 (UA-691): an agent's step may name only an instruction its owner can
 * read (their own, a System one, or one shared with them); anyone else's
 * answers as not found, so an id read off a shared conversation can't be put
 * in an agent to make the model repeat a stranger's prompt.
 */
class AgentInstructionAccessTest {
    private val owner = "CU-A"
    private val stranger = "CU-B"
    private val shared = mutableSetOf<Pair<String, String>>()
    private val access = InstructionAccess { customerId, instructionId, _ -> (customerId to instructionId) in shared }
    private val f = AgentSpecFixture(instructionAccess = access).also {
        it.addInstruction(owner, "INS-own", "Mine", "be brief")
        it.addInstruction(stranger, "INS-private", "Theirs", "secret persona with PHI")
        it.addInstruction(stranger, "INS-shared", "Shared", "shared persona")
        it.addInstruction(SYSTEM_GRAPH_OWNER, "INS-system", "System", "platform persona")
    }

    private fun step(instructionId: String) = """{"instruction_id":"$instructionId","output_key":"generated_response"}"""

    private suspend fun create(service: GraphService, instructionId: String, ownerId: String = owner) = service.createGraphAgent(ownerId, CreateGraphAgentRequest(
        name = "Steps", maxIterations = 10, entryPoint = "a", edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
        nodes = listOf(NewAgentNode("a", "GENERATION", "Step", step(instructionId))),
    ))

    @Test
    fun `a step naming someone else's private instruction is refused as not found`() = runTest {
        val e = assertFailsWith<InvalidInputException> { create(f.graphService, "INS-private") }
        assertEquals("AGENT_NODE_INSTRUCTION_NOT_FOUND", e.serverMessage.name)
        assertEquals(e.serverMessage.name, assertFailsWith<InvalidInputException> { create(f.graphService, "INS-missing") }.serverMessage.name)
    }

    @Test
    fun `a step may name its owner's own, a System and a shared instruction`() = runTest {
        shared += owner to "INS-shared"
        create(f.graphService, "INS-own")
        create(f.graphService, "INS-system")
        create(f.graphService, "INS-shared")
    }

    @Test
    fun `without the access check a step names only its owner's own and System instructions`() = runTest {
        val bare = AgentSpecFixture().also { it.addInstruction(stranger, "INS-shared", "Shared", "x"); it.addInstruction(owner, "INS-own", "Mine", "y") }
        assertFailsWith<InvalidInputException> { create(bare.graphService, "INS-shared") }
        create(bare.graphService, "INS-own")
    }

    @Test
    fun `an edit that points a step at an unreadable instruction is refused, one that keeps its reference saves`() = runTest {
        shared += owner to "INS-shared"
        val agent = create(f.graphService, "INS-shared")
        val nodeId = agent.nodes.single().nodeId
        shared.clear()

        val e = assertFailsWith<InvalidInputException> {
            f.graphService.updateAgent(owner, agent.graphId, UpdateAgentRequest(nodes = listOf(UpdateAgentNodePatch(nodeId, config = step("INS-private")))))
        }
        assertEquals("AGENT_NODE_INSTRUCTION_NOT_FOUND", e.serverMessage.name)

        val renamed = """{"instruction_id":"INS-shared","output_key":"generated_response","input_template":"{original_query}"}"""
        f.graphService.updateAgent(owner, agent.graphId, UpdateAgentRequest(nodes = listOf(UpdateAgentNodePatch(nodeId, config = renamed))))
    }

    @Test
    fun `once sharing ended a step saves with the version it has, and can't find out which others there are`() = runTest {
        f.addInstruction(stranger, "INS-shared", "Shared", "shared persona, again", version = 2)
        fun pinned(version: Int) = """{"instruction_id":"INS-shared","instruction_version":$version,"output_key":"generated_response"}"""
        shared += owner to "INS-shared"
        val agent = create(f.graphService, "INS-shared")
        val nodeId = agent.nodes.single().nodeId
        suspend fun save(config: String) =
            f.graphService.updateAgent(owner, agent.graphId, UpdateAgentRequest(nodes = listOf(UpdateAgentNodePatch(nodeId, config = config))))
        save(pinned(1))
        shared.clear()

        save(pinned(1))
        val answers = listOf(2, 9).map { version ->
            assertFailsWith<InvalidInputException> { save(pinned(version)) }.let { it.serverMessage.name to (it.params - "version") }
        }
        assertEquals("AGENT_NODE_INSTRUCTION_VERSION_NOT_FOUND", answers[0].first)
        assertEquals(answers[1], answers[0])
        assertEquals("AGENT_NODE_INSTRUCTION_NOT_FOUND", assertFailsWith<InvalidInputException> { save(step("INS-shared")) }.serverMessage.name)
    }

    @Test
    fun `a generation agent can't be created on someone else's private instruction`() = runTest {
        val e = assertFailsWith<InvalidInputException> {
            f.graphService.createGenerationAgent(owner, CreateAgentRequest(name = "Gen", instructionId = "INS-private"))
        }
        assertEquals("AGENT_INSTRUCTION_NOT_FOUND", e.serverMessage.name)
    }

    private val instructionRepo = mockk<InstructionRepository>(relaxed = true)
    private val resolver = mockk<SharedUsersResolver>(relaxed = true)
    private val blocks = mockk<BlockService>(relaxed = true)
    private val instructions = InstructionService(
        instructionRepo, mockk(relaxed = true), mockk(relaxed = true), resolver, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), blocks, ContentFilter(emptyList())
    )

    @Test
    fun `an instruction is readable by its creator, by everyone when System, and by whom it's shared with`() = runTest {
        var shares = emptyList<Pair<String, ShareRole>>()
        resolver.answersRoles { shares }
        coEvery { blocks.isBlockedEitherWay(any(), any()) } returns false
        assertTrue(instructions.canRead(stranger, "INS-1", stranger))
        assertFalse(instructions.canRead(owner, "INS-1", stranger))
        assertTrue(instructions.canRead(owner, "INS-1", SYSTEM_GRAPH_OWNER))

        shares = listOf(owner to ShareRole.VIEW)
        assertTrue(instructions.canRead(owner, "INS-1", stranger))
        shares = listOf("PUBLIC" to ShareRole.VIEW)
        assertTrue(instructions.canRead(owner, "INS-1", stranger))
        coEvery { blocks.isBlockedEitherWay(owner, stranger) } returns true
        assertFalse(instructions.canRead(owner, "INS-1", stranger))
    }
}
