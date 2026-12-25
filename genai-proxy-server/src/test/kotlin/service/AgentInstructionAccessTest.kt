package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.CustomerProfile
import com.genflowly.models.Instruction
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
    private val access = InstructionAccess { customerId, instruction -> (customerId to instruction.id) in shared }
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

    private fun profile(id: String, role: ShareRole) = CustomerProfile(customerId = id, sub = "", client = "", role = role)

    @Test
    fun `an instruction is readable by its creator, by everyone when System, and by whom it's shared with`() = runTest {
        val theirs = Instruction(id = "INS-1", creator = stranger, name = "T", instructions = "t", version = 1)
        coEvery { resolver.getUsersWithSharedEntity("INS-1") } returns emptyList()
        coEvery { blocks.isBlockedEitherWay(any(), any()) } returns false
        assertTrue(instructions.canRead(stranger, theirs))
        assertFalse(instructions.canRead(owner, theirs))
        assertTrue(instructions.canRead(owner, theirs.copy(creator = SYSTEM_GRAPH_OWNER)))

        coEvery { resolver.getUsersWithSharedEntity("INS-1") } returns listOf(profile(owner, ShareRole.VIEW))
        assertTrue(instructions.canRead(owner, theirs))
        coEvery { resolver.getUsersWithSharedEntity("INS-1") } returns listOf(profile("PUBLIC", ShareRole.VIEW))
        assertTrue(instructions.canRead(owner, theirs))
        coEvery { blocks.isBlockedEitherWay(owner, stranger) } returns true
        assertFalse(instructions.canRead(owner, theirs))
    }
}
