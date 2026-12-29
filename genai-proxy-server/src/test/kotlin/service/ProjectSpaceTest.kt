package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ProjectMessage
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.GetCustomerConversationsResponse
import com.genflowly.models.api.Project
import com.genflowly.repository.ConversationAttributes
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ProjectRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

/**
 * A project is in one space: stored on the row only when build, returned on
 * every project, listed only with its space, and holding only conversations
 * of its space.
 */
class ProjectSpaceTest {

    private val cust = "cust-1"

    private fun project(id: String, space: Space, updatedAt: String = "2026-01-01T00:00:00Z") = Project(
        projectId = id, name = "P-$id", createdAt = "2026-01-01T00:00:00Z", updatedAt = updatedAt, space = space
    )

    // ─── Repository ───────────────────────────────────────────────────────────

    private val ddb = mockk<DynamoDbClient>()
    private val projectRepository = ProjectRepository(ddb, mockk<KLogger>(relaxed = true))

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    @Test
    fun `a build project is stored with its space, a chat one without`() = runTest {
        val put = slot<PutItemRequest>()
        every { ddb.putItem(capture(put)) } returns PutItemResponse.builder().build()

        val build = projectRepository.createProject(cust, "Tools", Space.BUILD)
        assertEquals("build", put.captured.item()[DynamoDBConstants.SPACE_KEY]?.s())
        assertEquals(Space.BUILD, build.space)

        val chat = projectRepository.createProject(cust, "Trips")
        assertNull(put.captured.item()[DynamoDBConstants.SPACE_KEY])
        assertEquals(Space.CHAT, chat.space)
    }

    @Test
    fun `a stored project reads back its space, absent being chat`() = runTest {
        every { ddb.query(any<QueryRequest>()) } returns QueryResponse.builder().items(
            mapOf(DynamoDBConstants.PROJECT_ID_KEY to s("PRJ-b"), DynamoDBConstants.PROJECT_NAME_KEY to s("Tools"), DynamoDBConstants.SPACE_KEY to s("build")),
            mapOf(DynamoDBConstants.PROJECT_ID_KEY to s("PRJ-c"), DynamoDBConstants.PROJECT_NAME_KEY to s("Trips"))
        ).build()

        assertEquals(listOf(Space.BUILD, Space.CHAT), projectRepository.getProjects(cust).map { it.space })
    }

    // ─── ProjectService ───────────────────────────────────────────────────────

    private val projectRepo = mockk<ProjectRepository>(relaxed = true)
    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val projectService = ProjectService(projectRepo, conversationRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true))

    @Test
    fun `a project is created in the space asked for, chat by default`() = runTest {
        projectService.createProject(cust, "Tools", Space.BUILD)
        projectService.createProject(cust, "Trips")

        coVerify(exactly = 1) { projectRepo.createProject(cust, "Tools", Space.BUILD) }
        coVerify(exactly = 1) { projectRepo.createProject(cust, "Trips", Space.CHAT) }
    }

    @Test
    fun `the project list holds only the space asked for`() = runTest {
        coEvery { projectRepo.getProjects(cust) } returns listOf(
            project("PRJ-c1", Space.CHAT, "2026-01-01T00:00:00Z"),
            project("PRJ-b1", Space.BUILD),
            project("PRJ-c2", Space.CHAT, "2026-02-01T00:00:00Z")
        )
        coEvery { projectRepo.getProjectsPage(cust, 3, null) } returns
            (listOf(project("PRJ-c1", Space.CHAT), project("PRJ-b1", Space.BUILD)) to "next")

        assertEquals(listOf("PRJ-c2", "PRJ-c1"), projectService.getProjects(cust).projects.map { it.projectId })
        assertEquals(listOf("PRJ-b1"), projectService.getProjects(cust, space = Space.BUILD).projects.map { it.projectId })
        val page = projectService.getProjects(cust, pageSize = 3, space = Space.BUILD)
        assertEquals(listOf("PRJ-b1"), page.projects.map { it.projectId })
        assertEquals("next", page.lastEvaluatedKey)
    }

    // ─── Membership ───────────────────────────────────────────────────────────

    private val conversationService = mockk<ConversationService>()
    private val management = ConversationManagementService(
        conversationService, conversationRepo, mockk(relaxed = true), projectRepo, mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        com.genflowly.di.AppScope(), mockk(relaxed = true), ContentFilter(emptyList())
    )

    private fun ownedConversation(id: String, space: Space) {
        coEvery { conversationService.getConversationRole(id, cust) } returns ShareRole.OWNER
        coEvery { conversationRepo.getConversationById(id, any()) } returns
            com.genflowly.models.Conversation(conversationId = id, customerId = cust, client = "REACT_APP")
        coEvery { conversationRepo.getConversationAttributes(id, cust) } returns ConversationAttributes(space = space)
    }

    @Test
    fun `a conversation can't be put into a project of the other space`() = runTest {
        ownedConversation("conv-build", Space.BUILD)
        ownedConversation("conv-chat", Space.CHAT)
        coEvery { projectRepo.getProject(cust, "PRJ-c") } returns project("PRJ-c", Space.CHAT)
        coEvery { projectRepo.getProject(cust, "PRJ-b") } returns project("PRJ-b", Space.BUILD)

        val e = assertFailsWith<InvalidInputException> { management.assignConversationToProject("conv-build", cust, "PRJ-c") }
        assertEquals(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE, e.serverMessage)
        assertFailsWith<InvalidInputException> { management.assignConversationToProject("conv-chat", cust, "PRJ-b") }
        coVerify(exactly = 0) { conversationRepo.setConversationProject(any(), any(), any()) }

        management.assignConversationToProject("conv-build", cust, "PRJ-b")
        management.assignConversationToProject("conv-chat", cust, "PRJ-c")
        coVerify(exactly = 1) { conversationRepo.setConversationProject("conv-build", cust, "PRJ-b") }
        coVerify(exactly = 1) { conversationRepo.setConversationProject("conv-chat", cust, "PRJ-c") }
    }

    @Test
    fun `a project's conversations are listed only from its own space`() = runTest {
        coEvery { projectRepo.getProject(cust, "PRJ-b") } returns project("PRJ-b", Space.BUILD)
        coEvery { conversationRepo.getConversationsByProject(cust, "PRJ-b", 50, null) } returns
            GetCustomerConversationsResponse(emptyList(), null)

        val e = assertFailsWith<InvalidInputException> { management.getProjectConversations(cust, "PRJ-b") }
        assertEquals(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE, e.serverMessage)

        management.getProjectConversations(cust, "PRJ-b", space = Space.BUILD)
        coVerify(exactly = 1) { conversationRepo.getConversationsByProject(cust, "PRJ-b", 50, null) }
    }
}
