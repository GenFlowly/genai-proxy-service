package com.genflowly.service

import com.genflowly.repository.SyncChangeRepository
import io.mockk.coVerifyOrder
import com.genflowly.models.Conversation
import com.genflowly.models.Instruction
import com.genflowly.models.generateCustomerId
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlock
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ReceivedShare
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import java.time.Instant
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import com.genflowly.models.api.BlockedUserResponse
import com.genflowly.models.api.ReportedEntityType
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class BlockServiceTest {
    private val blocks = mockk<CustomerBlockRepository>(relaxed = true)
    private val shares = mockk<ShareRepository>(relaxed = true)
    private val purge = mockk<PurgeRepository>(relaxed = true)
    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val instructions = mockk<InstructionRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val now = Instant.parse("2026-11-08T10:00:00Z")
    private val service = BlockService(blocks, shares, purge, conversations, instructions, profiles) { now }

    private val a = "CU-A"
    private val b = "CU-B"
    private val c = "CU-C"

    private fun stubProfile(id: String, username: String = "user-$id") {
        coEvery { profiles.getCustomerProfileByCustomerId(id) } returns mapOf(
            "username" to AttributeValue.builder().s(username).build(),
            "name" to AttributeValue.builder().s("Name $id").build()
        )
    }

    @Test
    fun `block stores the username at block time`() = runTest {
        stubProfile(b, "mara")
        coEvery { shares.conversationSharesWith(any()) } returns emptyList()
        coEvery { shares.entitySharesWith(any()) } returns emptyList()
        val saved = slot<CustomerBlock>()
        coEvery { blocks.block(capture(saved)) } returns Unit

        service.block(a, b)

        assertEquals(CustomerBlock(a, b, "mara", "Name $b", now.toString()), saved.captured)
    }

    @Test
    fun `block removes what each side shared with the other and nothing else`() = runTest {
        stubProfile(b)
        coEvery { shares.conversationSharesWith(b) } returns listOf(
            ReceivedShare("conv-sharedByA", a),
            ReceivedShare("conv-ownedByA", c),
            ReceivedShare("conv-unrelated", c)
        )
        coEvery { conversations.getConversationById("conv-ownedByA", any()) } returns Conversation(conversationId = "conv-ownedByA", customerId = a, client = "web")
        coEvery { conversations.getConversationById("conv-unrelated", any()) } returns Conversation(conversationId = "conv-unrelated", customerId = c, client = "web")
        coEvery { shares.conversationSharesWith(a) } returns listOf(ReceivedShare("conv-fromB", b))
        coEvery { shares.entitySharesWith(b) } returns listOf(ReceivedShare("INS-ownedByA", c), ReceivedShare("INS-unrelated", c))
        coEvery { shares.entitySharesWith(a) } returns listOf(ReceivedShare("INS-fromB", b))
        coEvery { instructions.getLatestInstructionVersion(any()) } returns 1
        coEvery { instructions.getInstruction("INS-ownedByA", 1) } returns Instruction(id = "INS-ownedByA", creator = a, name = "n", instructions = "t")
        coEvery { instructions.getInstruction("INS-unrelated", 1) } returns Instruction(id = "INS-unrelated", creator = c, name = "n", instructions = "t")

        service.block(a, b)

        coVerify { purge.deleteConversationSharesWith(b, listOf("conv-sharedByA", "conv-ownedByA")) }
        coVerify { purge.deleteConversationSharesWith(a, listOf("conv-fromB")) }
        coVerify { purge.deleteEntitySharesWith(b, listOf("INS-ownedByA")) }
        coVerify { purge.deleteEntitySharesWith(a, listOf("INS-fromB")) }
    }

    @Test
    fun `can't block yourself, PUBLIC or an unknown user`() = runTest {
        assertFailsWith<IllegalArgumentException> { service.block(a, a) }
        assertFailsWith<IllegalArgumentException> { service.block(a, "PUBLIC") }
        coEvery { profiles.getCustomerProfileByCustomerId("nobody") } returns null
        assertFailsWith<BlockTargetNotFoundException> { service.block(a, "nobody") }
        coVerify(exactly = 0) { blocks.block(any()) }
    }

    @Test
    fun `ensureNotBlocked throws for a blocked pair and never for PUBLIC`() = runTest {
        coEvery { blocks.isBlockedEitherWay(a, b) } returns true
        assertFailsWith<UserBlockedException> { service.ensureNotBlocked(a, b) }
        service.ensureNotBlocked(a, "PUBLIC")
        coVerify(exactly = 1) { blocks.isBlockedEitherWay(any(), any()) }
    }

    @Test
    fun `a block neither stores nor lists an email address as the person's name, rows from before included (UA-808)`() = runTest {
        coEvery { profiles.getCustomerProfileByCustomerId(b) } returns mapOf(
            "username" to AttributeValue.builder().s("mara").build(), "name" to AttributeValue.builder().s("mara@example.com").build()
        )
        coEvery { shares.conversationSharesWith(any()) } returns emptyList()
        coEvery { shares.entitySharesWith(any()) } returns emptyList()
        val saved = slot<CustomerBlock>()
        coEvery { blocks.block(capture(saved)) } returns Unit

        service.block(a, b)

        assertEquals(null, saved.captured.blockedName)
        coEvery { blocks.blocksBy(a) } returns listOf(
            CustomerBlock(a, b, "mara", "mara@example.com", now.toString()),
            CustomerBlock(a, c, null, "cleo@example.com", now.toString(), "CONVERSATION", "conv-1"),
        )
        val listed = service.blockedUsers(a)
        assertEquals(2, listed.size)
        assertFalse("@example.com" in Json.encodeToString(listed))
    }

    @Test
    fun `blocked users are listed newest first`() = runTest {
        coEvery { blocks.blocksBy(a) } returns listOf(
            CustomerBlock(a, "old", "old-name", null, "2026-01-01T00:00:00Z"),
            CustomerBlock(a, "new", "new-name", null, "2026-06-01T00:00:00Z")
        )
        assertEquals(listOf("new", "old"), service.blockedUsers(a).map { it.customerId })
    }

    @Test
    fun `a block made from an item keeps no username, and lists by the name and the item, never the person's id (F-50)`() = runTest {
        stubProfile(b, "mara")
        coEvery { shares.conversationSharesWith(any()) } returns emptyList()
        coEvery { shares.entitySharesWith(any()) } returns emptyList()
        val saved = slot<CustomerBlock>()
        coEvery { blocks.block(capture(saved)) } returns Unit

        service.block(a, b, via = BlockedItem(ReportedEntityType.CONVERSATION, "conv-1"))

        assertEquals(CustomerBlock(a, b, null, "Name $b", now.toString(), "CONVERSATION", "conv-1"), saved.captured)
        coEvery { blocks.blocksBy(a) } returns listOf(saved.captured)
        val listed = service.blockedUsers(a).single()
        assertEquals(
            BlockedUserResponse("item:CONVERSATION:conv-1", name = "Name $b", blockedAt = now.toString(), entityType = ReportedEntityType.CONVERSATION, entityId = "conv-1"),
            listed,
        )
        val json = Json.encodeToString(listed)
        assertFalse("\"$b\"" in json || "\"username\"" in json || "mara" in json, json)
    }

    @Test
    fun `an item's stand-in reads back as the item, and no customer id has its form`() {
        for (item in ReportedEntityType.entries.map { BlockedItem(it, "id:with:colons") } + BlockedItem(ReportedEntityType.CONVERSATION, "conv-1")) {
            assertTrue(BlockedItem.isStandIn(item.standInId))
            assertEquals(item, BlockedItem.fromStandIn(item.standInId))
        }
        assertEquals("item:PART:PRT-1", BlockedItem(ReportedEntityType.PART, "PRT-1").standInId)
        assertFalse(BlockedItem.isStandIn(generateCustomerId()) || BlockedItem.isStandIn("PUBLIC"))
        for (id in listOf("CU-B", "item:", "item:NOTE:x", "item:CONVERSATION", "item:CONVERSATION:", "item:CONVERSATION: ", "ITEM:CONVERSATION:conv-1")) {
            assertEquals(null, BlockedItem.fromStandIn(id), id)
        }
    }

    @Test
    fun `a block made from an item is lifted by the item`() = runTest {
        coEvery { blocks.blocksBy(a) } returns listOf(
            CustomerBlock(a, b, null, "Name $b", now.toString(), "CONVERSATION", "conv-1"),
            CustomerBlock(a, c, "cara", "Name $c", now.toString()),
        )

        assertTrue(service.unblockByItem(a, BlockedItem(ReportedEntityType.CONVERSATION, "conv-1")))
        assertFalse(service.unblockByItem(a, BlockedItem(ReportedEntityType.CONVERSATION, "conv-other")))

        coVerify(exactly = 1) { blocks.unblock(a, b) }
        coVerify(exactly = 0) { blocks.unblock(a, c) }
    }

    @Test
    fun `whoever loses an item by a block hears of it after it is taken away, and nothing is taken while that can't be noted`() = runTest {
        coEvery { shares.conversationSharesWith(any()) } returns emptyList()
        coEvery { shares.entitySharesWith(b) } returns listOf(ReceivedShare("INS-1", a), ReceivedShare("PRT-1", a))
        coEvery { shares.entitySharesWith(a) } returns emptyList()
        val feed = mockk<SyncChangeRepository>(relaxed = true)
        val telling = BlockService(blocks, shares, purge, conversations, instructions, profiles, ItemReaders(shares, null, feed)) { now }

        coEvery { feed.note(any(), any(), any(), any()) } throws IllegalStateException("contended")
        assertFailsWith<IllegalStateException> { telling.block(a, b) }
        coVerify(exactly = 0) { purge.deleteEntitySharesWith(b, any()) }

        coEvery { feed.note(any(), any(), any(), any()) } returns Unit
        telling.block(a, b)
        coVerifyOrder {
            feed.note(listOf(b), "instructions", "INS-1", any())
            feed.note(listOf(b), "parts", "PRT-1", any())
            purge.deleteEntitySharesWith(b, listOf("INS-1", "PRT-1"))
            feed.mark(listOf(b), "instructions", "INS-1", any())
            feed.mark(listOf(b), "parts", "PRT-1", any())
        }
    }
}
