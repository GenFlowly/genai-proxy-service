package com.genflowly.service

import com.genflowly.models.Conversation
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ReceivedShare
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * F-50 (UA-726): a share names someone who can be found (discoverable) or who
 * has shared with the sharer before; anyone else, an id with no profile
 * included, is refused as a block is (UserBlockedException, 403 BLOCKED), so
 * sharing is no way to look people up. A collaborator's list of who an item
 * is shared with leaves out the people they couldn't find; the owner sees
 * everyone who has access.
 */
class ShareTargetDiscoverabilityTest {
    private val conv = "conv-1"
    private val owner = "CU-OWNER"
    private val editor = "CU-EDITOR"
    private val visible = "CU-VISIBLE"
    private val hidden = "CU-HIDDEN"
    private val friend = "CU-FRIEND"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val resolver = SharedUsersResolver(shareRepo, profiles)
    private val conversations = ConversationService(conversationRepo, shareRepo, profiles, mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))
    private val management = ConversationManagementService(
        conversations, conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), resolver,
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), com.genflowly.di.AppScope(), mockk(relaxed = true), ContentFilter(emptyList())
    )
    private val shares = mutableMapOf<String, ShareRow>()

    private fun profile(id: String, discoverable: Boolean) = mapOf(
        "customerId" to AttributeValue.builder().s(id).build(),
        "username" to AttributeValue.builder().s(id.lowercase()).build(),
        "name" to AttributeValue.builder().s("Name of $id").build(),
        "isDiscoverable" to AttributeValue.builder().bool(discoverable).build(),
    )

    @BeforeTest
    fun setUp() {
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = owner, client = "web")
        coEvery { conversationRepo.isConversationArchived(conv, owner) } returns false
        coEvery { conversationRepo.getMessagesForConversation(conv) } returns emptyList()
        coEvery { shareRepo.getConversationShareRow(conv, any()) } answers { shares[secondArg()] }
        coEvery { shareRepo.getConversationShare(conv, any()) } answers { shares[secondArg()]?.role }
        coEvery { shareRepo.getShareRowsForConversation(conv) } answers { shares.values.toList() }
        coEvery { shareRepo.getSharesForConversation(conv) } answers { shares.values.map { it.sharedWith to it.role } }
        coEvery { shareRepo.conversationSharesWith(any()) } returns emptyList()
        coEvery { shareRepo.entitySharesWith(any()) } returns emptyList()
        coEvery { profiles.getCustomerProfileByCustomerId(any()) } returns null
        coEvery { profiles.getCustomerProfileByCustomerId(visible) } returns profile(visible, true)
        coEvery { profiles.getCustomerProfileByCustomerId(hidden) } returns profile(hidden, false)
        coEvery { profiles.getCustomerProfileByCustomerId(friend) } returns profile(friend, false)
        coEvery { profiles.getCustomerProfileByCustomerId(editor) } returns profile(editor, true)
        shares[editor] = ShareRow(editor, ShareRole.EDIT, owner)
    }

    @Test
    fun `an old public link stored as EDIT lists as View to its owner (F-06 follow-up)`() = runTest {
        shares["PUBLIC"] = ShareRow("PUBLIC", ShareRole.EDIT, owner)

        assertEquals(ShareRole.VIEW, management.getSharedUsersForConversation(conv, owner).single { it.customerId == "PUBLIC" }.role)
        assertEquals(ShareRole.VIEW, management.getSharedUsersForConversation(conv, editor).single { it.customerId == "PUBLIC" }.role)
    }

    private fun assertNoShareWritten() = coVerify(exactly = 0) { shareRepo.shareConversationWithCustomer(any(), any(), any(), any()) }

    @Test
    fun `sharing with someone who can't be found, or with an id that has no profile, is refused as a block is`() = runTest {
        val hiddenRefusal = assertFailsWith<UserBlockedException> { management.shareConversation(conv, hidden, owner, ShareRole.VIEW) }
        val unknownRefusal = assertFailsWith<UserBlockedException> { management.shareConversation(conv, "CU-NOBODY", owner, ShareRole.VIEW) }
        assertEquals(hiddenRefusal.serverMessage to hiddenRefusal.params, unknownRefusal.serverMessage to unknownRefusal.params)
        assertFailsWith<UserBlockedException> { management.shareConversation(conv, hidden, editor, ShareRole.VIEW) }
        assertNoShareWritten()
    }

    @Test
    fun `a discoverable person, someone who shared with the sharer, and the public link can be shared with`() = runTest {
        coEvery { shareRepo.entitySharesWith(owner) } returns listOf(ReceivedShare("INS-9", friend))
        management.shareConversation(conv, visible, owner, ShareRole.VIEW)
        management.shareConversation(conv, friend, owner, ShareRole.VIEW)
        management.shareConversation(conv, "PUBLIC", owner, ShareRole.VIEW)
        coVerify { shareRepo.shareConversationWithCustomer(conv, visible, owner, ShareRole.VIEW) }
        coVerify { shareRepo.shareConversationWithCustomer(conv, friend, owner, ShareRole.VIEW) }
        coVerify { shareRepo.shareConversationWithCustomer(conv, "PUBLIC", owner, ShareRole.VIEW) }
    }

    @Test
    fun `changing the role of someone already shared with needs no lookup`() = runTest {
        shares[hidden] = ShareRow(hidden, ShareRole.VIEW, owner)
        management.shareConversation(conv, hidden, owner, ShareRole.EDIT)
        coVerify { shareRepo.shareConversationWithCustomer(conv, hidden, owner, ShareRole.EDIT) }
    }

    @Test
    fun `a collaborator's list leaves out people they couldn't find, the owner's lists everyone`() = runTest {
        shares[hidden] = ShareRow(hidden, ShareRole.VIEW, owner)
        shares[visible] = ShareRow(visible, ShareRole.VIEW, owner)
        shares["PUBLIC"] = ShareRow("PUBLIC", ShareRole.VIEW, owner)

        val forEditor = management.getSharedUsersForConversation(conv, editor).map { it.customerId }.toSet()
        assertEquals(setOf(editor, visible, "PUBLIC"), forEditor)
        val forOwner = management.getSharedUsersForConversation(conv, owner).map { it.customerId }.toSet()
        assertEquals(setOf(editor, visible, hidden, "PUBLIC"), forOwner)
    }

    @Test
    fun `a collaborator's list shows the hidden people they added themselves`() = runTest {
        shares[hidden] = ShareRow(hidden, ShareRole.VIEW, editor)
        assertEquals(setOf(editor, hidden), management.getSharedUsersForConversation(conv, editor).map { it.customerId }.toSet())
    }

    private val instructionRepo = mockk<InstructionRepository>(relaxed = true)
    private val instructionShares = mutableListOf<ShareRow>()
    private val instructions = InstructionService(
        instructionRepo, shareRepo, profiles, resolver, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList())
    )

    @Test
    fun `an instruction can't be shared with someone who can't be found either`() = runTest {
        coEvery { instructionRepo.getLatestInstructionVersion("INS-1") } returns 1
        coEvery { instructionRepo.getInstruction("INS-1", 1) } returns Instruction(id = "INS-1", creator = owner, name = "I", instructions = "i", version = 1)
        coEvery { shareRepo.getShareRowsForEntity("INS-1") } answers { instructionShares.toList() }
        coEvery { shareRepo.getSharesForEntity("INS-1") } answers { instructionShares.map { it.sharedWith to it.role } }

        assertFailsWith<UserBlockedException> { instructions.shareInstruction("INS-1", hidden, owner, ShareRole.VIEW) }
        instructions.shareInstruction("INS-1", visible, owner, ShareRole.VIEW)
        coVerify(exactly = 0) { shareRepo.shareEntityWithCustomer("INS-1", hidden, any(), any()) }
        coVerify { shareRepo.shareEntityWithCustomer("INS-1", visible, owner, ShareRole.VIEW) }
    }
}
