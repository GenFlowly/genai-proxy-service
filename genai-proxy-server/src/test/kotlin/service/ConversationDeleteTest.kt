package com.genflowly.service

import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.providers.S3Provider
import com.genflowly.repository.ConversationAttributes
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ReadStamp
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.TouchResult
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * Deleting a conversation: only the owner's delete is permanent; anyone it
 * was shared with only leaves it. And a message saved after its conversation
 * was deleted (a reply still generating) is removed again at once, so
 * nothing can bring the conversation back.
 */
class ConversationDeleteTest {

    private val conv = "conv-1"
    private val owner = "cust-owner"
    private val other = "cust-other"

    private val conversationService = mockk<ConversationService>()
    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val contentDeletion = mockk<ContentDeletionService>(relaxed = true)
    private val service = ConversationManagementService(
        conversationService, conversationRepo, shareRepo,
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), contentDeletion, com.genflowly.di.AppScope(), mockk(relaxed = true), ContentFilter(emptyList())
    )

    private fun stubRole(customerId: String, role: ShareRole?) {
        coEvery { conversationService.getConversationRole(conv, customerId) } returns role
    }

    @Test
    fun `the owner's delete is permanent and carries the fork parent`() = runTest {
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = owner, client = "web")
        coEvery { conversationRepo.getConversationAttributes(conv, owner) } returns
            ConversationAttributes(parentConversationId = "conv-0")

        assertEquals(ConversationManagementService.DeleteResult.DELETED, service.deleteConversation(conv, owner))

        coVerify { contentDeletion.requestConversationDeletion(owner, conv, "conv-0") }
        coVerify(exactly = 0) { shareRepo.unshareConversationWithCustomer(any(), any()) }
    }

    @Test
    fun `someone it was shared with only removes their own access`() = runTest {
        for (role in listOf(ShareRole.EDIT, ShareRole.VIEW)) {
            stubRole(other, role)

            assertEquals(ConversationManagementService.DeleteResult.LEFT_SHARE, service.deleteConversation(conv, other))
        }

        coVerify(exactly = 2) { shareRepo.unshareConversationWithCustomer(conv, other) }
        coVerify(exactly = 0) { contentDeletion.requestConversationDeletion(any(), any(), any()) }
    }

    @Test
    fun `no access is refused`() = runTest {
        stubRole(other, null)

        assertFailsWith<SecurityException> { service.deleteConversation(conv, other) }

        coVerify(exactly = 0) { contentDeletion.requestConversationDeletion(any(), any(), any()) }
        coVerify(exactly = 0) { shareRepo.unshareConversationWithCustomer(any(), any()) }
    }
}

class LateMessageTest {

    private val conv = "conv-1"
    private val owner = "cust-owner"
    private val recipient = "cust-recipient"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val conversations = ConversationService(conversationRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private fun message(author: String) = Message(
        conversationId = conv, text = "reply", client = "test", role = "assistant", customerId = author,
        systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude-haiku-4-5")), previousMessageId = null
    )

    private fun touch(customerId: String, result: TouchResult) {
        coEvery { conversationRepo.touchConversation(customerId, conv, any(), any()) } returns result
    }

    @Test
    fun `a message in a live conversation stays`() = runTest {
        touch(owner, TouchResult.TOUCHED)

        val id = conversations.addMessageInConversation(message(owner))

        coVerify { conversationRepo.createMessage(match { it.messageId == id }, any(), any()) }
        coVerify(exactly = 0) { conversationRepo.deleteMessage(any(), any()) }
    }

    @Test
    fun `a message the owner's deletion overtook is removed again and refused`() = runTest {
        touch(owner, TouchResult.NO_ROW)
        coEvery { conversationRepo.getConversationById(conv) } returns null

        assertTrue(assertFailsWith<ConversationRefusedException> { conversations.addMessageInConversation(message(owner)) }.isDeleted)

        val stored = slot<Message>()
        coVerify { conversationRepo.createMessage(capture(stored), any(), any()) }
        coVerify { conversationRepo.deleteMessage(conv, stored.captured.messageId) }
    }

    @Test
    fun `a reply refused in a deleted conversation takes the files it made along, and no others`() = runTest {
        coEvery { conversationRepo.createMessage(any(), any(), any()) } throws ConversationRefusedException.deleted()
        val files = mockk<S3Provider> {
            every { isConfigured } returns true
            coEvery { deleteObjects(any()) } returns emptyList()
            coEvery { deleteAllVersions(any(), any()) } returns 1
        }
        val withFiles = ConversationService(
            conversationRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()), files
        )
        val mine = "customers/$owner/attachments/made"
        val attachments = listOf(AttachmentRef("made", mine, "application/pdf"), AttachmentRef("b", "customers/$recipient/attachments/b", "image/png"))

        assertFailsWith<ConversationRefusedException> { withFiles.addMessageInConversation(message(owner).copy(attachments = attachments)) }
        coVerify(exactly = 1) { files.deleteObjects(listOf(mine)) }
        coVerify(exactly = 1) { files.deleteAllVersions(mine, any()) }

        // A prompt's files are the sender's, to send again in another conversation.
        assertFailsWith<ConversationRefusedException> { withFiles.addMessageInConversation(message(owner).copy(role = "user", attachments = attachments)) }
        coVerify(exactly = 1) { files.deleteObjects(any()) }
        coVerify(exactly = 0) { conversationRepo.touchConversation(any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversationRepo.recordBuildMessages(any(), any(), any()) }
    }

    @Test
    fun `a touch that failed for another reason never removes the message`() = runTest {
        touch(owner, TouchResult.FAILED)

        conversations.addMessageInConversation(message(owner))

        coVerify(exactly = 0) { conversationRepo.deleteMessage(any(), any()) }
    }

    @Test
    fun `nothing after the write makes a stored message look lost`() = runTest {
        touch(recipient, TouchResult.NO_ROW)
        coEvery { conversationRepo.getConversationById(conv) } throws IllegalStateException("the table is gone")

        conversations.addMessageInConversation(message(recipient))
        coVerify(exactly = 0) { conversationRepo.deleteMessage(any(), any()) }

        touch(owner, TouchResult.NO_ROW)
        coEvery { conversationRepo.getConversationById(conv) } returns null
        coEvery { conversationRepo.deleteMessage(any(), any()) } throws IllegalStateException("the table is gone")
        assertTrue(assertFailsWith<ConversationRefusedException> { conversations.addMessageInConversation(message(owner)) }.isDeleted)
    }

    @Test
    fun `the usage of a reply counts even when it can't be placed in its conversation`() = runTest {
        val reply = message(owner).copy(previousMessageId = "u-1")
        coEvery { conversationRepo.getMessage(conv, "u-1") } throws IllegalStateException("the table is gone")

        assertFailsWith<IllegalStateException> { conversations.addMessageInConversation(reply) }

        coVerify(exactly = 1) { conversationRepo.countUsage(reply) }
        coVerify(exactly = 0) { conversationRepo.createMessage(any(), any(), any()) }
    }

    @Test
    fun `a recipient's message touches the owner's row, and is removed only if that row is gone`() = runTest {
        touch(recipient, TouchResult.NO_ROW)
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conv, owner, "REACT_APP")
        touch(owner, TouchResult.TOUCHED)

        conversations.addMessageInConversation(message(recipient))
        coVerify(exactly = 0) { conversationRepo.deleteMessage(any(), any()) }

        touch(owner, TouchResult.NO_ROW)
        assertFailsWith<ConversationRefusedException> { conversations.addMessageInConversation(message(recipient)) }
        coVerify(exactly = 1) { conversationRepo.deleteMessage(conv, any()) }
    }
}

/** What a message write tells the owner's unread state (the history list's dot). */
class UnreadStampTest {

    private val conv = "conv-1"
    private val owner = "cust-owner"
    private val recipient = "cust-recipient"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val conversations = ConversationService(conversationRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private fun message(author: String, role: String) = Message(
        conversationId = conv, text = "hi", client = "test", role = role, customerId = author,
        systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = null
    )

    @Test
    fun `a reply marks the conversation replied`() = runTest {
        coEvery { conversationRepo.touchConversation(owner, conv, any(), any()) } returns TouchResult.TOUCHED

        conversations.addMessageInConversation(message(owner, "assistant"))

        coVerify { conversationRepo.touchConversation(owner, conv, any(), ReadStamp.REPLIED) }
    }

    @Test
    fun `a reply the user stopped is not news`() = runTest {
        coEvery { conversationRepo.touchConversation(owner, conv, any(), any()) } returns TouchResult.TOUCHED

        conversations.addMessageInConversation(message(owner, "assistant").copy(stopReason = "cancelled"))

        coVerify { conversationRepo.touchConversation(owner, conv, any(), ReadStamp.READ) }
        coVerify(exactly = 0) { conversationRepo.touchConversation(owner, conv, any(), ReadStamp.REPLIED) }
    }

    @Test
    fun `the owner's own message marks it read`() = runTest {
        coEvery { conversationRepo.touchConversation(owner, conv, any(), any()) } returns TouchResult.TOUCHED

        conversations.addMessageInConversation(message(owner, "user"))

        coVerify { conversationRepo.touchConversation(owner, conv, any(), ReadStamp.READ) }
    }

    @Test
    fun `a recipient's message never marks the owner's row read, but a reply still counts`() = runTest {
        coEvery { conversationRepo.touchConversation(recipient, conv, any(), any()) } returns TouchResult.NO_ROW
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conv, owner, "REACT_APP")
        coEvery { conversationRepo.touchConversation(owner, conv, any(), any()) } returns TouchResult.TOUCHED

        conversations.addMessageInConversation(message(recipient, "user"))
        coVerify { conversationRepo.touchConversation(owner, conv, any(), null) }

        conversations.addMessageInConversation(message(recipient, "assistant"))
        coVerify { conversationRepo.touchConversation(owner, conv, any(), ReadStamp.REPLIED) }
    }
}

