package com.genflowly.service

import io.mockk.verify
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.ProjectMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.Project
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * A conversation is born in its first agent's space, and every later turn's
 * agent must be in that space; a new conversation's project too. A build
 * conversation's messages are withheld from callers outside the Mac app.
 */
class ConversationSpaceTest {

    private val cust = "cust-1"
    private val client = "REACT_APP"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true).also {
        every { it.reads } returns ConversationReads()
        coEvery { it.getNewestMessages(any(), any()) } returns emptyList()
    }
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val projectRepo = mockk<ProjectRepository>()
    private val service = ConversationService(
        conversationRepo, shareRepo, mockk<CustomerProfileRepository>(relaxed = true), projectRepo,
        mockk(relaxed = true), ContentFilter(emptyList())
    )

    private fun existing(id: String, space: Space, owner: String = cust) {
        coEvery { conversationRepo.getConversationById(id, any()) } returns
            Conversation(conversationId = id, customerId = owner, client = client, space = space)
    }

    private fun project(id: String, space: Space) = Project(
        projectId = id, name = "P", createdAt = "2026-01-01T00:00:00Z", updatedAt = "2026-01-01T00:00:00Z", space = space
    )

    @Test
    fun `a Code agent's first message creates a build conversation, any other a chat one`() = runTest {
        val created = mutableListOf<Conversation>()
        coEvery { conversationRepo.createConversation(capture(created), any()) } returns true

        service.resolveWritableConversationId(cust, client, space = Space.BUILD)
        service.resolveWritableConversationId(cust, client, space = Space.CHAT)
        service.resolveWritableConversationId(cust, client)

        assertEquals(listOf(Space.BUILD, Space.CHAT, Space.CHAT), created.map { it.space })
    }

    @Test
    fun `a Code agent into a chat conversation is refused, and a plain agent into a build one`() = runTest {
        existing("conv-chat", Space.CHAT)
        existing("conv-build", Space.BUILD)

        val intoChat = assertFailsWith<InvalidInputException> {
            service.resolveWritableConversationId(cust, client, "conv-chat", space = Space.BUILD)
        }
        val intoBuild = assertFailsWith<InvalidInputException> {
            service.resolveWritableConversationId(cust, client, "conv-build", space = Space.CHAT)
        }

        assertEquals(ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE, intoChat.serverMessage)
        assertEquals(ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE, intoBuild.serverMessage)
    }

    @Test
    fun `an agent of the conversation's space continues it, with one read of the row`() = runTest {
        existing("conv-chat", Space.CHAT)
        existing("conv-build", Space.BUILD)

        assertEquals("conv-chat", service.resolveWritableConversationId(cust, client, "conv-chat", space = Space.CHAT))
        assertEquals("conv-build", service.resolveWritableConversationId(cust, client, "conv-build", space = Space.BUILD))
        coVerify(exactly = 1) { conversationRepo.getConversationById("conv-chat", any()) }
        coVerify(exactly = 0) { conversationRepo.createConversation(any(), any()) }
    }

    @Test
    fun `someone who can't write learns nothing of the space`() = runTest {
        existing("conv-build", Space.BUILD, owner = "cust-other")
        coEvery { shareRepo.getConversationShare("conv-build", cust) } returns ShareRole.VIEW

        val e = assertFailsWith<ConversationAccessDeniedException> {
            service.resolveWritableConversationId(cust, client, "conv-build", space = Space.CHAT)
        }
        assertEquals(ConversationMessage.CONVERSATION_WRITE_FORBIDDEN, e.serverMessage)
    }

    @Test
    fun `a new conversation's project must be in its space`() = runTest {
        coEvery { projectRepo.getProject(cust, "PRJ-build") } returns project("PRJ-build", Space.BUILD)
        coEvery { projectRepo.getProject(cust, "PRJ-chat") } returns project("PRJ-chat", Space.CHAT)
        val created = slot<Conversation>()
        coEvery { conversationRepo.createConversation(capture(created), any()) } returns true

        val e = assertFailsWith<InvalidInputException> {
            service.resolveWritableConversationId(cust, client, projectId = "PRJ-build", space = Space.CHAT)
        }
        assertEquals(ProjectMessage.PROJECT_NOT_IN_CONVERSATION_SPACE, e.serverMessage)
        assertFailsWith<InvalidInputException> {
            service.resolveWritableConversationId(cust, client, projectId = "PRJ-chat", space = Space.BUILD)
        }
        coVerify(exactly = 0) { conversationRepo.createConversation(any(), any()) }

        service.resolveWritableConversationId(cust, client, projectId = "PRJ-build", space = Space.BUILD)
        assertEquals("PRJ-build", created.captured.projectId)
        assertEquals(Space.BUILD, created.captured.space)
    }

    // ─── GET /chat ────────────────────────────────────────────────────────────

    private fun withMessages(id: String) {
        coEvery { conversationRepo.getConversationTitle(id, cust) } returns "Fix the build"
        conversationRepo.opens(id, listOf(
            Message(
                messageId = "u1", conversationId = id, text = "secret plan", client = client, role = "user",
                customerId = cust, sequence = 0, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null
            ),
            Message(
                messageId = "a1", conversationId = id, text = "secret reply", client = client, role = "assistant",
                customerId = cust, sequence = 1, systemPrompt = "", previousMessageId = "u1",
                aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano")),
                activityJson = """[{"type":"step.start"}]"""
            )
        ))
    }

    @Test
    fun `a build conversation outside the Mac app comes back with its title and space only`() = runTest {
        existing("conv-build", Space.BUILD)
        withMessages("conv-build")

        val response = service.getConversationHistory("conv-build", cust, withholdBuildContent = true)

        assertTrue(response.contentWithheld)
        assertEquals(Space.BUILD, response.space)
        assertEquals("Fix the build", response.title)
        assertEquals(ShareRole.OWNER, response.role)
        assertEquals(emptyList(), response.promptAndResponseList)
        assertEquals(emptyList(), response.vendorTotals)
        verify(exactly = 0) { conversationRepo.messagesToOpen(any()) }
    }

    @Test
    fun `a build conversation in the Mac app comes back whole`() = runTest {
        existing("conv-build", Space.BUILD)
        withMessages("conv-build")

        val response = service.getConversationHistory("conv-build", cust, withholdBuildContent = false)

        assertFalse(response.contentWithheld)
        assertEquals(Space.BUILD, response.space)
        assertEquals("secret plan", response.promptAndResponseList.single().prompt.prompt)
        assertEquals("secret reply", response.promptAndResponseList.single().responses!!.single().text)
    }

    @Test
    fun `a chat conversation is the same either way`() = runTest {
        existing("conv-chat", Space.CHAT)
        withMessages("conv-chat")

        val outside = service.getConversationHistory("conv-chat", cust, withholdBuildContent = true)
        val inside = service.getConversationHistory("conv-chat", cust, withholdBuildContent = false)

        assertEquals(inside, outside)
        assertFalse(outside.contentWithheld)
        assertEquals(Space.CHAT, outside.space)
        assertEquals(1, outside.promptAndResponseList.size)
    }
}
