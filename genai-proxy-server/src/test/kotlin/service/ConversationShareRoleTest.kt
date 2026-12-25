package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.models.Conversation
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * F-06 (UA-684): a conversation's share role is decided by the server. OWNER
 * comes only from the conversation's own row; the owner alone shares the
 * public link and grants EDIT; a collaborator adds people as VIEW and touches
 * only the shares they added.
 */
class ConversationShareRoleTest {
    private val conv = "conv-1"
    private val owner = "CU-OWNER"
    private val editor = "CU-EDITOR"
    private val viewer = "CU-VIEWER"
    private val target = "CU-TARGET"
    private val public = "PUBLIC"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val blockRepo = mockk<CustomerBlockRepository>(relaxed = true)
    private val contentDeletion = mockk<ContentDeletionService>(relaxed = true)
    private val resolver = mockk<SharedUsersResolver>(relaxed = true)
    private val conversations = ConversationService(conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), blockRepo, ContentFilter(emptyList()))
    private val management = ConversationManagementService(
        conversations, conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), resolver,
        mockk(relaxed = true), mockk(relaxed = true), contentDeletion, com.genflowly.di.AppScope(), mockk(relaxed = true), ContentFilter(emptyList())
    )

    private val shares = mutableMapOf<String, ShareRow>()

    @BeforeTest
    fun setUp() {
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = owner, client = "web")
        coEvery { conversationRepo.isConversationArchived(conv, owner) } returns false
        coEvery { conversationRepo.getConversationTitle(conv, owner) } returns "Plan"
        coEvery { conversationRepo.getMessagesForConversation(conv) } returns emptyList()
        coEvery { shareRepo.getConversationShareRow(conv, any()) } answers { shares[secondArg()] }
        coEvery { shareRepo.getConversationShare(conv, any()) } answers { shares[secondArg()]?.role }
        coEvery { resolver.mayShareWith(any(), any()) } returns true
        shares[editor] = ShareRow(editor, ShareRole.EDIT, owner)
        shares[viewer] = ShareRow(viewer, ShareRole.VIEW, owner)
    }

    private fun assertNoShareWritten() = coVerify(exactly = 0) { shareRepo.shareConversationWithCustomer(any(), any(), any(), any()) }

    @Test
    fun `a share request for OWNER is refused, whoever sends it`() = runTest {
        for (sharer in listOf(owner, editor)) {
            assertFailsWith<InvalidInputException> { management.shareConversation(conv, target, sharer, ShareRole.OWNER) }
        }
        assertNoShareWritten()
    }

    @Test
    fun `a collaborator can't publish the conversation or grant EDIT`() = runTest {
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, public, editor, ShareRole.VIEW) }
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, public, editor, ShareRole.EDIT) }
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, target, editor, ShareRole.EDIT) }
        assertNoShareWritten()
    }

    @Test
    fun `a collaborator can't change a share the owner added`() = runTest {
        shares[target] = ShareRow(target, ShareRole.EDIT, owner)
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, target, editor, ShareRole.VIEW) }
        assertNoShareWritten()
    }

    @Test
    fun `a collaborator adds a person as VIEW, recorded as added by them`() = runTest {
        management.shareConversation(conv, target, editor, ShareRole.VIEW)
        coVerify { shareRepo.shareConversationWithCustomer(conv, target, editor, ShareRole.VIEW) }
    }

    @Test
    fun `a viewer, and an editor through the public link, can't share`() = runTest {
        shares[public] = ShareRow(public, ShareRole.EDIT, owner)
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, target, viewer, ShareRole.VIEW) }
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, target, "CU-PASSERBY", ShareRole.VIEW) }
        assertNoShareWritten()
    }

    @Test
    fun `sending the list again unchanged saves without writing`() = runTest {
        shares[public] = ShareRow(public, ShareRole.VIEW, owner)
        shares[target] = ShareRow(target, ShareRole.EDIT, owner)
        management.shareConversation(conv, public, editor, ShareRole.VIEW)
        management.shareConversation(conv, target, editor, ShareRole.EDIT)
        assertNoShareWritten()
    }

    @Test
    fun `the owner publishes, grants EDIT and changes anyone's role`() = runTest {
        management.shareConversation(conv, public, owner, ShareRole.VIEW)
        management.shareConversation(conv, target, owner, ShareRole.EDIT)
        management.shareConversation(conv, editor, owner, ShareRole.VIEW)
        coVerify { shareRepo.shareConversationWithCustomer(conv, public, owner, ShareRole.VIEW) }
        coVerify { shareRepo.shareConversationWithCustomer(conv, target, owner, ShareRole.EDIT) }
        coVerify { shareRepo.shareConversationWithCustomer(conv, editor, owner, ShareRole.VIEW) }
    }

    @Test
    fun `the public link is VIEW only, the owner's included (F-06 follow-up)`() = runTest {
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, public, owner, ShareRole.EDIT) }
        shares[public] = ShareRow(public, ShareRole.EDIT, owner)
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, public, owner, ShareRole.EDIT) }
        assertNoShareWritten()
        management.shareConversation(conv, public, owner, ShareRole.VIEW)
        coVerify { shareRepo.shareConversationWithCustomer(conv, public, owner, ShareRole.VIEW) }
    }

    @Test
    fun `a public link stored as EDIT gives a signed-in stranger VIEW only (F-06 follow-up)`() = runTest {
        shares[public] = ShareRow(public, ShareRole.EDIT, owner)
        assertEquals(ShareRole.VIEW, conversations.getConversationRole(conv, "CU-PASSERBY"))
        assertEquals(ShareRole.VIEW, conversations.getConversationRole(conv, public))
        assertFailsWith<ConversationAccessDeniedException> {
            conversations.resolveWritableConversationId("CU-PASSERBY", "web", conv, null, "hello")
        }
    }

    @Test
    fun `a collaborator can't remove the public link or someone the owner added`() = runTest {
        shares[public] = ShareRow(public, ShareRole.VIEW, owner)
        shares[target] = ShareRow(target, ShareRole.VIEW, owner)
        assertFailsWith<ConversationForbiddenException> { management.unshareConversation(conv, public, editor) }
        assertFailsWith<ConversationForbiddenException> { management.unshareConversation(conv, target, editor) }
        assertFailsWith<ConversationForbiddenException> { management.unshareConversation(conv, target, viewer) }
        coVerify(exactly = 0) { shareRepo.unshareConversationWithCustomer(any(), any()) }
    }

    @Test
    fun `a collaborator removes whom they added, anyone removes themselves, the owner removes anyone`() = runTest {
        shares[target] = ShareRow(target, ShareRole.VIEW, editor)
        management.unshareConversation(conv, target, editor)
        management.unshareConversation(conv, viewer, viewer)
        management.unshareConversation(conv, public, owner)
        management.unshareConversation(conv, editor, owner)
        coVerify { shareRepo.unshareConversationWithCustomer(conv, target) }
        coVerify { shareRepo.unshareConversationWithCustomer(conv, viewer) }
        coVerify { shareRepo.unshareConversationWithCustomer(conv, public) }
        coVerify { shareRepo.unshareConversationWithCustomer(conv, editor) }
    }

    @Test
    fun `a share that says OWNER never makes an owner`() = runTest {
        shares[editor] = ShareRow(editor, ShareRole.OWNER, editor)
        coEvery { shareRepo.getConversationShare(conv, editor) } returns ShareRole.OWNER

        assertEquals(ConversationManagementService.DeleteResult.LEFT_SHARE, management.deleteConversation(conv, editor))
        assertFailsWith<ConversationForbiddenException> { management.pinConversation(conv, editor) }
        assertFailsWith<ConversationForbiddenException> { management.shareConversation(conv, public, editor, ShareRole.VIEW) }
        assertFailsWith<ConversationForbiddenException> { management.unshareConversation(conv, viewer, editor) }

        coVerify(exactly = 0) { contentDeletion.requestConversationDeletion(any(), any(), any()) }
        coVerify(exactly = 0) { conversationRepo.pinConversation(any(), any()) }
        coVerify(exactly = 0) { shareRepo.unshareConversationWithCustomer(conv, viewer) }
    }

    @Test
    fun `only the conversation's own owner deletes it for everyone`() = runTest {
        assertEquals(ConversationManagementService.DeleteResult.DELETED, management.deleteConversation(conv, owner))
        coVerify { contentDeletion.requestConversationDeletion(owner, conv, any()) }
    }
}
