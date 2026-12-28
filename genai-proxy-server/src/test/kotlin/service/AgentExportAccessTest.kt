package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CreateAgentRequest
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentRequest
import com.genflowly.models.api.UpsertHelperRequest
import io.mockk.clearMocks
import io.mockk.coVerify
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * UA-813: a spec carries the text of an instruction only while the agent's owner may read it. Whatever way an id
 * gets into it (a draft, a helper, an agent saved while the instruction was shared, an old version), one they may
 * not read comes out exactly as an id that doesn't exist does.
 */
class AgentExportAccessTest {
    private val customer = "CU-A"
    private val stranger = "CU-B"
    private val secret = "stranger's persona with PHI"
    private val shared = mutableSetOf<Pair<String, String>>()
    private val asked = mutableListOf<String>()
    private val f = AgentSpecFixture(instructionAccess = InstructionAccess { customerId, instructionId, _ ->
        asked += instructionId
        (customerId to instructionId) in shared
    }).also {
        it.addInstruction(customer, "INS-own", "Mine", "own text")
        it.addInstruction(stranger, "INS-theirs", "Stranger's plan", secret, version = 1)
        it.addInstruction(stranger, "INS-theirs", "Stranger's plan", "$secret, version two", version = 2)
        it.addInstruction(SYSTEM_GRAPH_OWNER, "INS-system", "Platform", "platform text")
        it.addInstruction("CU-ADMIN", "INS-public", "Published", "published text")
    }
    private val versioning = VersioningService(f.versionStore.repo, null, listOf(AgentVersionAdapter(f.graphService, f.specService)))

    private fun config(id: String, version: Int? = null) =
        """{"instruction_id":"$id",${version?.let { """"instruction_version":$it,""" }.orEmpty()}"output_key":"generated_response"}"""

    private fun draft(config: String) = EditorGraph(
        name = "Draft", maxIterations = 5, entryPoint = "each", edges = """{"edges":[{"from":"each","to":"a"},{"from":"a","to":"__end__"}]}""",
        nodes = listOf(
            EditorGraphNode("each", "FOR_EACH", "Each", """{"steps":["in"],"items":[1],"saves":"answers"}"""),
            EditorGraphNode("in", "GENERATION", "Inside", config),
            EditorGraphNode("a", "GENERATION", "Answer", config),
        ),
    )

    private suspend fun save(config: String, owner: String = customer) = f.graphService.createGraphAgent(owner, CreateGraphAgentRequest(
        name = "Saved", maxIterations = 5, entryPoint = "a", edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
        nodes = listOf(NewAgentNode("a", "GENERATION", "Answer", config)),
    ))

    private suspend fun rendered(graph: EditorGraph) = f.specService.render(f.specService.specOf(customer, graph).spec, "yaml")

    private suspend fun exported(graphId: String, by: String = customer) = f.specService.render(f.specService.export(by, graphId), "yaml")

    private fun assertNothingOfTheirs(text: String) {
        assertFalse(secret in text, text)
        assertFalse("Stranger" in text, text)
        assertTrue("instructions: []" in text, text)
    }

    @Test
    fun `a draft shows someone else's instruction exactly as one that doesn't exist, after the same reads`() = runTest {
        suspend fun reads(id: String, version: Int?): Pair<String, List<String>> {
            clearMocks(f.instructionRepo, answers = false)
            asked.clear()
            val text = rendered(draft(config(id, version)))
            coVerify(exactly = 1) { f.instructionRepo.head(id) }
            coVerify(exactly = 0) { f.instructionRepo.getInstruction(any(), any(), any()) }
            return text.replace(id, "ID") to asked.map { it.replace(id, "ID") }
        }
        for (version in listOf(null, 1, 2, 9)) {
            val theirs = reads("INS-theirs", version)
            assertNothingOfTheirs(theirs.first)
            assertEquals(reads("INS-nowhere", version), theirs, "version $version")
        }
    }

    @Test
    fun `a draft carries the customer's own, a System and a shared instruction`() = runTest {
        assertTrue("own text" in rendered(draft(config("INS-own"))))
        assertTrue("platform text" in rendered(draft(config("INS-system"))))
        shared += customer to "INS-theirs"
        assertTrue("$secret, version two" in rendered(draft(config("INS-theirs"))))
        val pinned = rendered(draft(config("INS-theirs", 1)))
        assertTrue(secret in pinned && "version two" !in pinned, pinned)
    }

    @Test
    fun `a helper's instruction leaves the export with the share it was picked under`() = runTest {
        shared += customer to "INS-theirs"
        val helper = f.helperService.createHelper(customer, UpsertHelperRequest(name = "Reader", description = "reads", instructionId = "INS-theirs"))
        val lists = draft("""{"instruction_id":"INS-own","output_key":"generated_response","helperIds":["${helper.id}"]}""")
        assertTrue(secret in rendered(lists))

        shared.clear()

        val after = rendered(lists)
        assertFalse(secret in after, after)
        assertFalse("Stranger" in after, after)
        assertTrue("own text" in after && "Reader" in after, after)
    }

    @Test
    fun `a saved agent stops exporting and naming an instruction when the sharing ends`() = runTest {
        shared += customer to "INS-theirs"
        val agent = save(config("INS-theirs"))
        assertTrue(secret in exported(agent.graphId))
        assertEquals("Stranger's plan", f.graphService.getAgent(customer, agent.graphId).nodes.single().instructionName)

        shared.clear()

        assertNothingOfTheirs(exported(agent.graphId))
        assertNothingOfTheirs(f.specService.render(f.specService.exportWithIds(customer, agent.graphId).spec, "yaml"))
        assertEquals(listOf(null), f.graphService.getAgent(customer, agent.graphId).nodes.map { it.instructionName })
        assertEquals(listOf(null), f.graphService.getCustomerAgents(customer).agents.single { it.graphId == agent.graphId }.nodes.map { it.instructionName })
    }

    @Test
    fun `an old version of an agent shows what its owner may read today`() = runTest {
        shared += customer to "INS-theirs"
        val agent = save(config("INS-theirs", 1))
        assertTrue(secret in versioning.version(customer, VersionedType.AGENT, agent.graphId, 1).text)

        shared.clear()

        assertNothingOfTheirs(versioning.version(customer, VersionedType.AGENT, agent.graphId, 1).text)
    }

    @Test
    fun `a System agent keeps its System and public instructions for everyone, and shows nobody a private one`() = runTest {
        // The customer can't read the public one by themselves: its author is blocked.
        shared += SYSTEM_GRAPH_OWNER to "INS-public"
        for ((id, text) in listOf("INS-system" to "platform text", "INS-public" to "published text")) {
            val agent = save(config(id), SYSTEM_GRAPH_OWNER)
            assertTrue(text in exported(agent.graphId), id)
            assertTrue(text in exported(agent.graphId, SYSTEM_GRAPH_OWNER), id)
            assertTrue(text in versioning.version(customer, VersionedType.AGENT, agent.graphId, 1).text, id)
            assertTrue(text in versioning.version("CU-ADMIN2", VersionedType.AGENT, agent.graphId, 1, admin = true).text, id)
            assertEquals(1, f.graphService.getAgent(customer, agent.graphId).nodes.count { it.instructionName != null }, id)
        }
        val private = save(config("INS-theirs"), SYSTEM_GRAPH_OWNER)
        assertNothingOfTheirs(exported(private.graphId))
        assertNothingOfTheirs(versioning.version("CU-ADMIN2", VersionedType.AGENT, private.graphId, 1, admin = true).text)
    }

    @Test
    fun `a fork of a System agent keeps its instructions`() = runTest {
        shared += customer to "INS-public"
        for ((id, text) in listOf("INS-system" to "platform text", "INS-public" to "published text")) {
            val fork = f.graphService.forkAgent(customer, save(config(id), SYSTEM_GRAPH_OWNER).graphId)
            assertTrue(text in exported(fork.graphId), id)
        }
    }

    @Test
    fun `reading, exporting, changing, forking or deleting somebody else's agent answers as for one that doesn't exist`() = runTest {
        val theirs = save(config("INS-theirs"), stranger).graphId
        suspend fun answers(id: String): List<Pair<Any, String>> = listOf<suspend () -> Unit>(
            { f.graphService.getAgent(customer, id) },
            { f.specService.export(customer, id) },
            { f.graphService.updateAgent(customer, id, UpdateAgentRequest(name = "Mine")) },
            { f.graphService.forkAgent(customer, id) },
            { f.graphService.deleteAgent(customer, id) },
            { versioning.version(customer, VersionedType.AGENT, id, 1) },
            { versioning.history(customer, VersionedType.AGENT, id, null, 10) },
        ).map { call -> assertFailsWith<NotFoundException> { call() }.let { it.serverMessage to it.message.orEmpty().replace(id, "ID") } }

        assertEquals(answers("GRP-nowhere"), answers(theirs))
        assertEquals("Saved", f.graphService.getAgent(stranger, theirs).name)
    }

    @Test
    fun `a save refuses someone else's instruction as one that doesn't exist, whatever version it asks for`() = runTest {
        suspend fun refusal(id: String, version: Int?): List<Pair<String, Map<String, String>>> {
            val step = assertFailsWith<InvalidInputException> { save(config(id, version)) }
            val agent = assertFailsWith<InvalidInputException> {
                f.graphService.createGenerationAgent(customer, CreateAgentRequest(name = "G", instructionId = id, instructionVersion = version))
            }
            // The step's own id is made anew by every save.
            return listOf(step, agent).map { it.serverMessage.name to (it.params - "nodeId").mapValues { (_, value) -> value.replace(id, "ID") } }
        }
        for (version in listOf(null, 1, 9)) assertEquals(refusal("INS-nowhere", version), refusal("INS-theirs", version), "version $version")
    }
}
