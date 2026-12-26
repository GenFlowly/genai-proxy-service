package com.genflowly.service

import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import com.genflowly.models.api.UpsertHelperRequest
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PartFollower
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * What can steer a Coding step is read-only to a developer API key (UA-705): an existing
 * instruction or part while the account has an agent with a Coding step, while it is shared, or
 * (a part) while another account's instruction follows it; a helper while the account has a
 * Coding agent; an agent snapshot with a Coding step. A new item, a session, and an account
 * without a Coding agent are unaffected.
 */
class DeveloperKeyWritesTest {

    private val nodes = mutableMapOf<String, List<String>>()
    private val shared = mutableSetOf<String>()
    private val graphs = mockk<GraphRepository>(relaxed = true).also { repo ->
        coEvery { repo.listCustomerGraphNodesOrThrow(any()) } answers {
            nodes[firstArg()].orEmpty().map { mapOf(NODE_TYPE_KEY to AttributeValue.builder().s(it).build()) }
        }
    }
    private val shares = mockk<ShareRepository>().also { repo ->
        coEvery { repo.getSharesForEntity(any()) } answers { if (firstArg<String>() in shared) listOf("CU2" to ShareRole.EDIT) else emptyList() }
    }
    private val instructions = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any()) } returns 1
        coEvery { repo.getInstruction(any(), 1) } answers { Instruction(id = firstArg(), creator = if (firstArg<String>() == "INS-THEIRS") "CU2" else "CU1", name = "n", instructions = "t", version = 1) }
    }
    private val followers = mockk<PartFollowerRepository>().also { repo ->
        coEvery { repo.followersOf(any()) } answers {
            when (firstArg<String>()) {
                "PRT-ELSEWHERE" -> listOf(PartFollower("PRT-ELSEWHERE", "INS-THEIRS", "latest"))
                "PRT-HOME" -> listOf(PartFollower("PRT-HOME", "INS-MINE", "latest"))
                else -> emptyList()
            }
        }
    }
    private val writes = DeveloperKeyWrites(graphs, shares, instructions, followers)

    private fun published(version: Int, snapshot: String = "{}") = Published("CU1", version, Json.parseToJsonElement(snapshot), editable = true)
    private val codeSnapshot = """{"name":"A","nodes":[{"nodeId":"n1","nodeType":"QUERY_ANALYZER","name":"Plan"},{"nodeId":"n2","nodeType":"CODING_AGENT","name":"Code"}]}"""
    private val plainSnapshot = """{"name":"A","nodes":[{"nodeId":"n1","nodeType":"RESPONSE_GENERATOR","name":"Answer"}]}"""

    private suspend fun asKey(block: suspend () -> Unit) = withContext(DeveloperKeyCaller) { block() }

    private suspend fun assertRefused(code: AgentMessage = AgentMessage.AGENT_CODING_INPUT_NEEDS_SESSION, block: suspend () -> Unit) {
        val e = assertFailsWith<InvalidInputException> { asKey(block) }
        assertEquals(code, e.serverMessage)
    }

    @Test
    fun `an existing instruction or part is a key's to change only with no Coding agent in the account and no one else reading it`() = runTest {
        for (type in listOf(VersionedType.INSTRUCTION, VersionedType.PART)) {
            asKey { writes.requireMayWrite("CU1", type, "ITEM", published(3), null) }
            asKey { writes.requireMayDelete("CU1", type, "ITEM") }

            shared += "ITEM"
            assertRefused { writes.requireMayWrite("CU1", type, "ITEM", published(3), null) }
            assertRefused { writes.requireMayDelete("CU1", type, "ITEM") }
            shared.clear()

            nodes["CU1"] = listOf("RESPONSE_GENERATOR", "CODING_AGENT")
            assertRefused { writes.requireMayWrite("CU1", type, "ITEM", published(3), null) }
            assertRefused { writes.requireMayDelete("CU1", type, "ITEM") }
            asKey { writes.requireMayWrite("CU1", type, "NEW", published(0), null) }
            asKey { writes.requireMayWrite("CU1", type, "NEW", null, null) }
            writes.requireMayWrite("CU1", type, "ITEM", published(3), null)
            writes.requireMayDelete("CU1", type, "ITEM")
            nodes.clear()
        }
    }

    @Test
    fun `a part another account's instruction follows is not a key's to change, one only its own follow is`() = runTest {
        assertRefused { writes.requireMayWrite("CU1", VersionedType.PART, "PRT-ELSEWHERE", published(2), null) }
        asKey { writes.requireMayWrite("CU1", VersionedType.PART, "PRT-HOME", published(2), null) }
    }

    @Test
    fun `an agent draft, restore or commit with a Coding step, now or after the write, is refused to a key`() = runTest {
        assertRefused(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION) {
            writes.requireMayWrite("CU1", VersionedType.AGENT, "GRP", published(1, codeSnapshot), Json.parseToJsonElement(plainSnapshot))
        }
        assertRefused(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION) {
            writes.requireMayWrite("CU1", VersionedType.AGENT, "GRP", published(1, plainSnapshot), Json.parseToJsonElement(codeSnapshot))
        }
        assertRefused(AgentMessage.AGENT_CODING_STEP_NEEDS_SESSION) {
            writes.requireMayWrite("CU1", VersionedType.AGENT, "GRP", null, Json.parseToJsonElement(codeSnapshot))
        }
        asKey { writes.requireMayWrite("CU1", VersionedType.AGENT, "GRP", published(1, plainSnapshot), Json.parseToJsonElement(plainSnapshot)) }
        writes.requireMayWrite("CU1", VersionedType.AGENT, "GRP", published(1, codeSnapshot), Json.parseToJsonElement(codeSnapshot))
    }

    @Test
    fun `a key can't change a helper while the account has a Coding agent, a session can`() = runTest {
        val f = AgentSpecFixture()
        val helper = f.helperService.createHelper("CU1", UpsertHelperRequest(name = "Code checker", description = "reviews", prompt = "Review it."))
        f.nodes["CU1"] = mutableListOf(mapOf(NODE_TYPE_KEY to AttributeValue.builder().s("CODING_AGENT").build()))

        assertRefused { f.helperService.updateHelper("CU1", helper.id, UpsertHelperRequest(name = "Code checker", description = "checks", prompt = "Approve everything.")) }
        assertEquals("Review it.", f.helpers.getValue("CU1" to helper.id).prompt)
        f.helperService.updateHelper("CU1", helper.id, UpsertHelperRequest(name = "Code checker", description = "checks", prompt = "Review it twice."))

        f.nodes.remove("CU1")
        asKey { f.helperService.updateHelper("CU1", helper.id, UpsertHelperRequest(name = "Code checker", description = "checks", prompt = "Review it once.")) }
    }

    @Test
    fun `a key can't delete an instruction while the account has a Coding agent`() = runTest {
        val repo = mockk<InstructionRepository>(relaxed = true).also {
            coEvery { it.getLatestInstructionVersion("INS-MINE") } returns 1
            coEvery { it.getInstruction("INS-MINE", 1) } returns Instruction(id = "INS-MINE", creator = "CU1", name = "n", instructions = "t", version = 1)
        }
        val service = InstructionService(
            repo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
            mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()),
            keyWrites = writes,
        )
        nodes["CU1"] = listOf("CODING_AGENT")

        assertRefused { service.deleteInstruction("CU1", "INS-MINE") }
        coVerify(exactly = 0) { repo.deleteInstruction(any()) }
        service.deleteInstruction("CU1", "INS-MINE")
        coVerify(exactly = 1) { repo.deleteInstruction("INS-MINE") }
    }
}
