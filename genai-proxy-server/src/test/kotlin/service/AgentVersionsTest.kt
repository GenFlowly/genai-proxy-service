package com.genflowly.service

import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.NotFoundException
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * Agents in the versioning system: a draft edited in the editor (a step
 * renamed, one added with the editor's "new-n" id, one removed) commits as
 * the next version, with the kept steps keeping their ids; Restore brings an
 * old version back; System agents are read-only.
 */
class AgentVersionsTest {

    private val fixture = AgentSpecFixture()
    private val versioning = VersioningService(
        fixture.versionStore.repo, null, listOf(AgentVersionAdapter(fixture.graphService, fixture.specService)),
    )
    private val json = Json { encodeDefaults = true }

    private suspend fun createAgent(owner: String = "CU1") = fixture.graphService.createGraphAgent(
        owner,
        CreateGraphAgentRequest(
            name = "Two steps", maxIterations = 5, entryPoint = "a", isDefault = false,
            edges = """{"edges":[{"from":"a","to":"b"},{"from":"b","to":"__end__"}]}""",
            nodes = listOf(
                NewAgentNode(tempId = "a", nodeType = "QUERY_ANALYZER", name = "Notes", config = """{"output_key":"notes"}"""),
                NewAgentNode(tempId = "b", nodeType = "RESPONSE_GENERATOR", name = "Writer",
                    config = """{"output_key":"generated_response","input_template":"{notes}"}"""),
            ),
        ),
    )

    private fun snapshot(graph: EditorGraph) = json.encodeToJsonElement(EditorGraph.serializer(), graph)

    @Test
    fun `a draft that renames, adds and removes steps commits as the next version`() = runTest {
        val agent = createAgent()
        val (notes, writer) = agent.nodes.map { it.nodeId }
        val draft = EditorGraph(
            name = "Two steps, edited", maxIterations = 5, entryPoint = notes,
            edges = """{"edges":[{"from":"$notes","to":"new-1"},{"from":"new-1","to":"__end__"}]}""",
            nodes = listOf(
                EditorGraphNode(notes, "QUERY_ANALYZER", "Research", """{"output_key":"notes"}"""),
                EditorGraphNode("new-1", "RESPONSE_GENERATOR", "Final",
                    """{"output_key":"generated_response","input_template":"{notes}"}"""),
            ),
        )

        val saved = versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(1, null, snapshot(draft)))
        val committed = versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(saved.draft!!.rev, "Rename and replace"))

        assertEquals(2, committed.version)
        val published = fixture.graphService.getAgent("CU1", agent.graphId)
        assertEquals("Two steps, edited", published.name)
        assertEquals(2, published.version)
        val (kept, added) = published.nodes
        assertEquals(notes to "Research", kept.nodeId to kept.name)
        assertTrue(added.nodeId.startsWith("NOD") && added.nodeId != writer, added.nodeId)
        assertEquals("Final", added.name)
        assertTrue(published.edges.contains("\"${added.nodeId}\"") && !published.edges.contains("new-1"), published.edges)
        assertTrue(fixture.nodes.getValue("CU1").none { it.getValue("nodeId").s() == writer })

        val history = versioning.history("CU1", VersionedType.AGENT, agent.graphId, null, 10)
        assertEquals(listOf(2 to "COMMITTED", 1 to "CREATED"), history.versions.map { it.version to it.reason })
        assertEquals("Rename and replace", history.versions.first().message)
        assertEquals(null, history.draft)
    }

    @Test
    fun `a commit and the read after it see every step, even while the customer index lags`() = runTest {
        val agent = createAgent()
        val (notes, writer) = agent.nodes.map { it.nodeId }
        fixture.graphRepo.answersNodes { emptyList() }
        val draft = EditorGraph(
            name = "Two steps, renamed", maxIterations = 5, entryPoint = notes, edges = agent.edges,
            nodes = agent.nodes.map { EditorGraphNode(it.nodeId, it.nodeType, it.name, it.config) },
        )

        val saved = versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(1, null, snapshot(draft)))
        versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(saved.draft!!.rev))

        val published = fixture.graphService.getAgent("CU1", agent.graphId)
        assertEquals("Two steps, renamed", published.name)
        assertEquals(listOf(notes, writer), published.nodes.map { it.nodeId })
    }

    @Test
    fun `restoring the first version and committing it brings its steps back`() = runTest {
        val agent = createAgent()
        val (notes, _) = agent.nodes.map { it.nodeId }
        val draft = EditorGraph(
            name = "One step", maxIterations = 5, entryPoint = notes,
            edges = """{"edges":[{"from":"$notes","to":"__end__"}]}""",
            nodes = listOf(EditorGraphNode(notes, "RESPONSE_GENERATOR", "Only", """{"output_key":"generated_response"}""")),
        )
        val saved = versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(1, null, snapshot(draft)))
        versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(saved.draft!!.rev))

        val restored = versioning.restore("CU1", VersionedType.AGENT, agent.graphId, RestoreRequest(version = 1))
        versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(restored.draft!!.rev))

        val published = fixture.graphService.getAgent("CU1", agent.graphId)
        assertEquals(3, published.version)
        assertEquals("Two steps", published.name)
        assertEquals(listOf("Notes", "Writer"), published.nodes.map { it.name })
        assertNotEquals(notes, published.nodes.first().nodeId, "the step changed type, so it came back as a new one")
        val v3 = fixture.versionStore.versionsOf(agent.graphId).last()
        assertEquals("RESTORED" to mapOf("restoredFrom" to "1"), v3.reason to v3.details)
    }

    @Test
    fun `the spec text of two versions differs where the agent changed`() = runTest {
        val agent = createAgent()
        val (notes, writer) = agent.nodes.map { it.nodeId }
        val draft = EditorGraph(
            name = "Two steps", maxIterations = 5, entryPoint = notes,
            edges = """{"edges":[{"from":"$notes","to":"$writer"},{"from":"$writer","to":"__end__"}]}""",
            nodes = listOf(
                EditorGraphNode(notes, "QUERY_ANALYZER", "Notes", """{"output_key":"notes"}"""),
                EditorGraphNode(writer, "RESPONSE_GENERATOR", "Writer",
                    """{"output_key":"generated_response","input_template":"Answer from {notes}"}"""),
            ),
        )
        val saved = versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(1, null, snapshot(draft)))
        versioning.commit("CU1", VersionedType.AGENT, agent.graphId, CommitRequest(saved.draft!!.rev))

        val v1 = versioning.version("CU1", VersionedType.AGENT, agent.graphId, 1).text
        val v2 = versioning.version("CU1", VersionedType.AGENT, agent.graphId, 2).text

        assertTrue(v2.contains("Answer from") && !v1.contains("Answer from"), v2)
    }

    @Test
    fun `a System agent's history is readable, but nobody else can draft it`() = runTest {
        val system = createAgent(owner = "System")

        assertEquals(1, versioning.history("CU1", VersionedType.AGENT, system.graphId, null, 10).publishedVersion)
        assertFailsWith<ForbiddenException> {
            versioning.saveDraft("CU1", VersionedType.AGENT, system.graphId, SaveDraftRequest(1, null, snapshot(
                EditorGraph(name = "x", entryPoint = "a", edges = "{}", nodes = emptyList())
            )))
        }
    }

    @Test
    fun `an admin drafts and commits a System agent, recorded as an ADMIN version by the admin`() = runTest {
        val system = createAgent(owner = "System")
        val (notes, writer) = system.nodes.map { it.nodeId }
        val draft = EditorGraph(
            name = "Two steps, tuned", maxIterations = 5, entryPoint = notes, edges = system.edges,
            nodes = listOf(
                EditorGraphNode(notes, "QUERY_ANALYZER", "Notes", """{"output_key":"notes"}"""),
                EditorGraphNode(writer, "RESPONSE_GENERATOR", "Writer",
                    """{"output_key":"generated_response","input_template":"Answer at length from {notes}"}"""),
            ),
        )

        val saved = versioning.saveDraft("CU-ADMIN", VersionedType.AGENT, system.graphId, SaveDraftRequest(1, null, snapshot(draft)), admin = true)
        assertEquals(saved.draft?.rev, versioning.history("CU-ADMIN", VersionedType.AGENT, system.graphId, null, 10, admin = true).draft?.rev)
        assertEquals(null, versioning.history("CU1", VersionedType.AGENT, system.graphId, null, 10).draft, "the admin's draft is the admin's own")
        val committed = versioning.commit(
            "CU-ADMIN", VersionedType.AGENT, system.graphId, CommitRequest(saved.draft!!.rev, "Longer answers"), admin = true,
        )

        assertEquals(2, committed.version)
        val published = fixture.graphService.getAgent("CU1", system.graphId)
        assertEquals("Two steps, tuned" to true, published.name to published.isSystem)
        assertTrue(published.nodes.last().config.contains("Answer at length"), published.nodes.last().config)
        val v2 = fixture.versionStore.versionsOf(system.graphId).last()
        assertEquals(listOf("ADMIN", "CU-ADMIN", "Longer answers", "System"), listOf(v2.reason, v2.authorId, v2.message, v2.ownerId))
    }

    @Test
    fun `a version an admin restores into a System agent commits as ADMIN and says what it restored`() = runTest {
        val system = createAgent(owner = "System")
        val renamed = EditorGraph(
            name = "Renamed", maxIterations = 5, entryPoint = system.entryPoint, edges = system.edges,
            nodes = system.nodes.map { EditorGraphNode(it.nodeId, it.nodeType, it.name, it.config) },
        )
        val saved = versioning.saveDraft("CU-ADMIN", VersionedType.AGENT, system.graphId, SaveDraftRequest(1, null, snapshot(renamed)), admin = true)
        versioning.commit("CU-ADMIN", VersionedType.AGENT, system.graphId, CommitRequest(saved.draft!!.rev), admin = true)

        val restored = versioning.restore("CU-ADMIN", VersionedType.AGENT, system.graphId, RestoreRequest(version = 1), admin = true)
        versioning.commit("CU-ADMIN", VersionedType.AGENT, system.graphId, CommitRequest(restored.draft!!.rev), admin = true)

        assertEquals("Two steps", fixture.graphService.getAgent("CU1", system.graphId).name)
        val v3 = fixture.versionStore.versionsOf(system.graphId).last()
        assertEquals("ADMIN" to mapOf("restoredFrom" to "1"), v3.reason to v3.details)
    }

    @Test
    fun `the admin API finds System agents only`() = runTest {
        val own = createAgent(owner = "CU-ADMIN")

        assertFailsWith<NotFoundException> {
            versioning.history("CU-ADMIN", VersionedType.AGENT, own.graphId, null, 10, admin = true)
        }
        assertFailsWith<NotFoundException> {
            versioning.saveDraft("CU-ADMIN", VersionedType.AGENT, own.graphId, SaveDraftRequest(1, null, snapshot(
                EditorGraph(name = "x", entryPoint = "a", edges = "{}", nodes = emptyList())
            )), admin = true)
        }
        assertFailsWith<NotFoundException> {
            versioning.draft("CU-ADMIN", VersionedType.AGENT, "GRP-MISSING", admin = true)
        }
    }

    @Test
    fun `deleting an agent deletes its versions, drafts and test runs`() = runTest {
        val agent = createAgent()

        fixture.graphService.deleteAgent("CU1", agent.graphId)

        io.mockk.coVerify { fixture.versionStore.repo.deleteItem(VersionedType.AGENT, agent.graphId) }
        io.mockk.coVerify { fixture.testRuns.deleteAll("CU1", agent.graphId) }
    }

    @Test
    fun `test runs that can't be deleted fail the deletion, so it is asked for again`() = runTest {
        val agent = createAgent()
        io.mockk.coEvery { fixture.testRuns.deleteAll("CU1", agent.graphId) } throws IllegalStateException("busy")

        assertFailsWith<IllegalStateException> { fixture.graphService.deleteAgent("CU1", agent.graphId) }
    }

    @Test
    fun `a draft that isn't an agent is refused without the parser's words (UA-715)`() = runTest {
        val agent = createAgent()
        val junk = Json.parseToJsonElement("""{"name":"x","nodes":"com.genflowly.secret-shape","edges":7}""")
        val refused = assertFailsWith<com.genflowly.messages.InvalidInputException> {
            versioning.saveDraft("CU1", VersionedType.AGENT, agent.graphId, SaveDraftRequest(1, null, junk))
        }
        assertEquals(com.genflowly.messages.VersionMessage.VERSION_DRAFT_INVALID, refused.serverMessage)
        assertEquals(mapOf("problem" to "it is not an agent"), refused.params)
    }
}
