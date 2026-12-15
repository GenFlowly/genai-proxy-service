package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.models.ShareRole
import com.genflowly.models.api.CodingPreference
import com.genflowly.models.api.CodingScope
import com.genflowly.models.api.Project
import com.genflowly.models.api.ResolvedCodingPreference
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationAttributes
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.ProjectRepository
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

/** Coding preferences over an in-memory table: resolution, the account check, and save/read/clear/list. */
class CodingPreferenceServiceTest {

    private val rows = mutableMapOf<Triple<String, String, String>, CodingPreference>()
    private val repository = mockk<CodingPreferenceRepository>().also { repo ->
        coEvery { repo.get(any(), any(), any()) } answers { rows[Triple(firstArg(), secondArg<CodingScope>().code, thirdArg())] }
        coEvery { repo.put(any(), any()) } answers {
            val p = secondArg<CodingPreference>()
            rows[Triple(firstArg(), p.scope, p.id)] = p
        }
        coEvery { repo.delete(any(), any(), any()) } answers { rows.remove(Triple(firstArg(), secondArg<CodingScope>().code, thirdArg())) != null }
        coEvery { repo.list(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
    }
    private val conversationService = mockk<ConversationService>()
    private val conversations = mockk<ConversationRepository>()
    private val projects = mockk<ProjectRepository>()
    private val graphs = mockk<GraphRepository>()
    private val service = CodingPreferenceService(
        repository, conversationService, conversations, projects, graphs, clock = { Instant.parse("2026-12-12T10:00:00Z") },
    )

    init {
        coEvery { conversationService.getConversationRole(any(), any()) } returns null
        coEvery { conversationService.getConversationRole("C1", "CU-A") } returns ShareRole.OWNER
        coEvery { conversations.getConversationAttributes(any(), any()) } returns null
        coEvery { conversations.getConversationAttributes("C1", "CU-A") } returns ConversationAttributes(title = "Fix the build", projectId = "P1")
        coEvery { conversations.getConversationAttributes("C2", "CU-A") } returns ConversationAttributes(title = "Loose chat")
        coEvery { projects.getProject(any(), any()) } returns null
        coEvery { projects.getProject("CU-A", "P1") } returns Project("P1", "Website", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
        coEvery { graphs.getCustomerGraph(any()) } returns null
        coEvery { graphs.getCustomerGraph("G-mine") } returns graph("CU-A", "My coder")
        coEvery { graphs.getCustomerGraph("G-system") } returns graph("System", "Coder")
        coEvery { graphs.getCustomerGraph("G-theirs") } returns graph("CU-B", "Their coder")
    }

    private fun graph(owner: String, name: String) = mapOf(
        "customerId" to AttributeValue.builder().s(owner).build(),
        "name" to AttributeValue.builder().s(name).build(),
    )

    @Test
    fun `a chat's preference beats its project's`() = runTest {
        service.save("CU-A", "project", "P1", "edit_and_run")
        service.save("CU-A", "chat", "C1", "read")
        assertEquals(
            ResolvedCodingPreference("read", "chat", conversationId = "C1", projectId = "P1"),
            service.resolve("CU-A", "C1", agentId = "G-mine", testRun = false),
        )
    }

    @Test
    fun `the project's preference applies when the chat has none`() = runTest {
        service.save("CU-A", "project", "P1", "edit")
        assertEquals(
            ResolvedCodingPreference("edit", "project", conversationId = "C1", projectId = "P1"),
            service.resolve("CU-A", "C1", agentId = null, testRun = false),
        )
    }

    @Test
    fun `a Try it run uses the agent's preference, and a chat run doesn't`() = runTest {
        service.save("CU-A", "agent", "G-mine", "edit")
        assertEquals(ResolvedCodingPreference("edit", "agent", agentId = "G-mine"), service.resolve("CU-A", "", "G-mine", testRun = true))
        assertEquals("none", service.resolve("CU-A", "C2", "G-mine", testRun = false).source)
    }

    @Test
    fun `with nothing saved the source is none`() = runTest {
        assertEquals(ResolvedCodingPreference(null, "none", conversationId = "C2"), service.resolve("CU-A", "C2", null, testRun = false))
        assertEquals(ResolvedCodingPreference(null, "none", agentId = "G-mine"), service.resolve("CU-A", null, "G-mine", testRun = true))
    }

    @Test
    fun `save, read, list and clear, under the account`() = runTest {
        val saved = service.save("CU-A", "chat", "C1", "edit")
        assertEquals(CodingPreference("chat", "C1", "edit", "CU-A", "2026-12-12T10:00:00Z", name = "Fix the build"), saved)
        assertEquals("edit", service.get("CU-A", "chat", "C1").level)
        service.save("CU-A", "project", "P1", "read")
        service.save("CU-A", "agent", "G-system", "edit_and_run")
        assertEquals(
            mapOf("C1" to "Fix the build", "P1" to "Website", "G-system" to "Coder"),
            service.list("CU-A").associate { it.id to it.name },
        )
        service.clear("CU-A", "chat", "C1")
        assertFailsWith<NotFoundException> { service.get("CU-A", "chat", "C1") }
        assertFailsWith<NotFoundException> { service.clear("CU-A", "chat", "C1") }
    }

    @Test
    fun `another account's chat, project or agent is not found, and its preferences aren't seen`() = runTest {
        service.save("CU-A", "chat", "C1", "edit")
        assertFailsWith<NotFoundException> { service.save("CU-B", "chat", "C1", "edit") }
        assertFailsWith<NotFoundException> { service.save("CU-B", "project", "P1", "edit") }
        assertFailsWith<NotFoundException> { service.save("CU-A", "agent", "G-theirs", "edit") }
        assertFailsWith<NotFoundException> { service.get("CU-B", "chat", "C1") }
        assertFailsWith<NotFoundException> { service.clear("CU-B", "chat", "C1") }
        assertEquals(emptyList(), service.list("CU-B"))
        assertEquals(ResolvedCodingPreference(null, "none", conversationId = "C1"), service.resolve("CU-B", "C1", null, testRun = false))
    }

    @Test
    fun `an unknown scope or level is refused`() = runTest {
        assertFailsWith<InvalidInputException> { service.save("CU-A", "folder", "C1", "edit") }
        assertFailsWith<InvalidInputException> { service.save("CU-A", "chat", "C1", "admin") }
        assertFailsWith<InvalidInputException> { service.get("CU-A", "folder", "C1") }
        assertNull(rows[Triple("CU-A", "chat", "C1")])
    }

    @Test
    fun `forgetting a deleted project's preference`() = runTest {
        service.save("CU-A", "project", "P1", "edit")
        service.forget("CU-A", CodingScope.PROJECT, "P1")
        assertEquals("none", service.resolve("CU-A", "C1", null, testRun = false).source)
    }
}
