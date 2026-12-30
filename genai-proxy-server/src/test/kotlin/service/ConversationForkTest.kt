package com.genflowly.service

import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.repository.ConversationAttributes
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Forking copies the prefix of the conversation up to (and including) the fork
 * point into a brand-new conversation owned by the caller. Any read access
 * suffices (the fork only duplicates what the caller can already see), but the
 * per-customer attributes — pin state, project grouping — are inherited only
 * on owner forks. Copies get fresh message ids with remapped
 * previousMessageId chains so they can never collide with the source's.
 */
class ConversationForkTest {

    private val conv = "conv-src"
    private val owner = "cust-owner"
    private val other = "cust-other"

    private val conversationService = mockk<ConversationService>()
    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val indexingService = mockk<ConversationIndexingService>(relaxed = true)
    private val contextSnapshots = mockk<ContextSnapshotService>(relaxed = true)
    private val deletions = mockk<ContentDeletionService>(relaxed = true)
    private val service = ConversationManagementService(
        conversationService, conversationRepo, mockk(relaxed = true),
        mockk(relaxed = true), indexingService,
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        deletions, com.genflowly.di.AppScope(), mockk(relaxed = true), ContentFilter(emptyList()),
        contextSnapshots = contextSnapshots
    )

    private fun msg(
        id: String,
        role: String,
        sequence: Int,
        previousMessageId: String? = null,
        text: String = "text-$id"
    ) = Message(
        messageId = id,
        conversationId = conv,
        text = text,
        client = "REACT_APP",
        role = role,
        customerId = owner,
        sequence = sequence,
        systemPrompt = "",
        aiConfig = emptyList(),
        previousMessageId = previousMessageId,
        createdAt = "2026-01-0${sequence + 1}T00:00:00Z"
    )

    /** user → assistant → user → assistant, chained via previousMessageId. */
    private val messages = listOf(
        msg("u1", "user", 0),
        msg("a1", "assistant", 1, previousMessageId = "u1").copy(contextSnapshot = true),
        msg("u2", "user", 2, previousMessageId = "a1"),
        msg("a2", "assistant", 3, previousMessageId = "u2")
    )

    private fun stub(
        role: ShareRole? = ShareRole.OWNER,
        caller: String = owner,
        attributes: ConversationAttributes? = ConversationAttributes(title = "Trip plan"),
        space: Space = Space.CHAT
    ) {
        coEvery { conversationService.getConversationRole(conv, caller) } returns role
        coEvery { conversationRepo.getConversationById(conv, any()) } returns Conversation(conv, owner, "REACT_APP", space = space)
        coEvery { conversationRepo.getConversationAttributes(conv, owner) } returns attributes
        conversationRepo.stores(conv, messages)
        coEvery {
            conversationRepo.createForkedConversation(any(), any(), any(), any(), any())
        } returns "2026-10-21T00:00:00Z"
    }

    private suspend fun captureCopies(): MutableList<Message> {
        val copies = mutableListOf<Message>()
        coEvery { conversationRepo.createCopies(any(), any()) } answers { copies += secondArg<List<Message>>() }
        return copies
    }

    @Test
    fun `fork copies everything up to and including the fork point, nothing after`() = runTest {
        stub()
        val copies = captureCopies()

        val response = service.forkConversation(conv, "a1", owner)

        assertEquals(listOf("text-u1", "text-a1"), copies.map { it.text })
        assertTrue(copies.none { it.text == "text-u2" || it.text == "text-a2" })
        assertEquals("Forked Trip plan", response.title)
        assertEquals(conv, response.parentConversationId)
        coVerify(exactly = 1) {
            conversationRepo.createForkedConversation(
                match { it.customerId == owner && it.conversationId == response.conversationId },
                "Forked Trip plan", null, conv, copies.map { it.messageId }
            )
        }
    }

    @Test
    fun `copies get fresh ids in the new conversation with remapped chains`() = runTest {
        stub()
        val copies = captureCopies()

        val response = service.forkConversation(conv, "a2", owner)

        assertEquals(4, copies.size)
        assertTrue(copies.all { it.conversationId == response.conversationId })
        assertTrue(copies.none { it.messageId in messages.map { m -> m.messageId } })
        // Chain remap: each copy's previousMessageId is the NEW id of its predecessor
        assertEquals("", copies[0].previousMessageId)
        assertEquals(copies[0].messageId, copies[1].previousMessageId)
        assertEquals(copies[1].messageId, copies[2].previousMessageId)
        assertEquals(copies[2].messageId, copies[3].previousMessageId)
        // Original sequence and timestamps are preserved on write
        assertEquals(listOf(0, 1, 2, 3), copies.map { it.sequence })
        coVerify(exactly = 1) { conversationRepo.createCopies(any(), any()) }
    }

    @Test
    fun `a copy whose original follows a message that isn't stored follows the newest copy before it`() = runTest {
        stub()
        // The second prompt as an earlier release stored it: without a number, so the time tells its place.
        for (number in listOf(2, 0)) {
            conversationRepo.stores(conv, listOf(messages[0], messages[1], msg("u2", "user", number, "not stored").copy(createdAt = messages[2].createdAt), messages[3]))
            val copies = captureCopies()

            service.forkConversation(conv, "a2", owner)

            val sourceOf = copies.associate { it.messageId to it.forkedFromMessageId }
            assertEquals(setOf("u1" to null, "a1" to "u1", "u2" to "a1", "a2" to "u2"), copies.map { it.forkedFromMessageId to sourceOf[it.previousMessageId.orEmpty()] }.toSet())
        }
    }

    @Test
    fun `each copy remembers the message it was copied from, and the snapshots follow onto the copies`() = runTest {
        stub()
        val copies = captureCopies()

        val response = service.forkConversation(conv, "a2", owner)

        assertEquals(listOf("u1", "a1", "u2", "a2"), copies.map { it.forkedFromMessageId })
        val newIds = messages.map { it.messageId }.zip(copies.map { it.messageId }).toMap()
        coVerify(exactly = 1) { contextSnapshots.copyForFork(conv, response.conversationId, owner, newIds, listOf("a1")) }
        assertEquals(listOf(false, true, false, false), copies.map { it.contextSnapshot })
    }

    @Test
    fun `a fork leaves out the snapshots no model reads back to`() = runTest {
        stub()
        val chat = (0 until 75).map { i ->
            msg("m$i", if (i % 2 == 0) "user" else "assistant", i, "m${i - 1}".takeIf { i > 0 }).copy(contextSnapshot = i == 23 || i == 27, createdAt = "2026-01-01T00:00:00Z")
        }
        conversationRepo.stores(conv, chat, bytesEach = 200_000)
        val copies = captureCopies()

        val response = service.forkConversation(conv, "m74", owner)

        // 25 messages take 5 MB, and a model reads back at most 8 MiB.
        coVerify(exactly = 1) { contextSnapshots.copyForFork(conv, response.conversationId, owner, any(), listOf("m27")) }
        assertEquals(listOf("m27"), copies.filter { it.contextSnapshot }.map { it.forkedFromMessageId })
        assertEquals(chat.map { it.messageId }, copies.map { it.forkedFromMessageId })
        coVerify(exactly = 3 * 7) { conversationRepo.createCopies(any(), match { it.size <= 4 }) }
        coVerify(exactly = 1) { conversationRepo.createForkedConversation(any(), any(), any(), conv, copies.takeLast(16).map { it.messageId }) }
    }

    @Test
    fun `a message that is gone by the time it is copied fails the fork, and leaves none`() = runTest {
        stub()
        val copies = captureCopies()
        coEvery { conversationRepo.getMessages(conv, any()) } returns messages.filter { it.messageId != "u2" }

        val refused = assertFailsWith<ConversationRefusedException> { service.forkConversation(conv, "a2", owner) }

        assertEquals(GeneralMessage.SERVER_BUSY, refused.serverMessage)
        assertEquals(emptyList(), copies)
        coVerify(exactly = 1) { deletions.requestConversationDeletion(owner, any(), conv) }
        verify(exactly = 0) { indexingService.indexCopiesAsync(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `messages the index lists late are copied too, since the owner's row names them`() = runTest {
        stub(role = ShareRole.VIEW, caller = other)
        // The index lists the newest two late; the row names them.
        coEvery { conversationRepo.getConversationHead(owner, conv) } returns ConversationRepository.ConversationHead(null, emptyList(), listOf("u2", "a2"))
        every { conversationRepo.messageHeads(conv, any(), any()) } returns messages.take(2).map { MessageHead.of(it, usageOf = "") }.asFlow()
        val copies = captureCopies()

        service.forkConversation(conv, "a2", other)

        assertEquals(listOf("u1", "a1", "u2", "a2"), copies.map { it.forkedFromMessageId })
    }

    @Test
    fun `a snapshot copy that fails leaves the fork made`() = runTest {
        stub()
        captureCopies()
        coEvery { contextSnapshots.copyForFork(any(), any(), any(), any(), any()) } throws IllegalStateException("ddb down")

        val response = service.forkConversation(conv, "a2", owner)

        assertEquals(conv, response.parentConversationId)
    }

    @Test
    fun `a fork stays in its parent's space`() = runTest {
        for (space in Space.entries) {
            stub(space = space)
            captureCopies()

            val response = service.forkConversation(conv, "a1", owner)

            assertEquals(space, response.space)
            coVerify(exactly = 1) {
                conversationRepo.createForkedConversation(
                    match { it.conversationId == response.conversationId && it.space == space }, any(), any(), conv, any()
                )
            }
        }
    }

    @Test
    fun `a shared build conversation forks into the forker's build space`() = runTest {
        stub(role = ShareRole.VIEW, caller = other, space = Space.BUILD)
        captureCopies()

        val response = service.forkConversation(conv, "a1", other)

        assertEquals(Space.BUILD, response.space)
        coVerify(exactly = 1) {
            conversationRepo.createForkedConversation(match { it.customerId == other && it.space == Space.BUILD }, any(), any(), conv, any())
        }
    }

    @Test
    fun `owner fork inherits pin state and project`() = runTest {
        stub(attributes = ConversationAttributes(title = "Trip plan", pinnedAt = "2026-01-01T00:00:00Z", projectId = "PRJ1"))
        captureCopies()

        val response = service.forkConversation(conv, "a1", owner)

        assertEquals("PRJ1", response.projectId)
        coVerify(exactly = 1) {
            conversationRepo.createForkedConversation(
                match { it.projectId == "PRJ1" }, any(), match { it != null }, conv, any()
            )
        }
    }

    @Test
    fun `shared viewer can fork but inherits neither pin nor project`() = runTest {
        stub(role = ShareRole.VIEW, caller = other,
            attributes = ConversationAttributes(title = "Trip plan", pinnedAt = "2026-01-01T00:00:00Z", projectId = "PRJ1"))
        val copies = captureCopies()

        val response = service.forkConversation(conv, "a1", other)

        assertNull(response.projectId)
        assertNull(response.pinnedAt)
        coVerify(exactly = 1) {
            conversationRepo.createForkedConversation(
                match { it.customerId == other && it.projectId == null }, any(), null, conv, any()
            )
        }
        // Author attribution on copies is preserved, not rewritten to the caller
        assertTrue(copies.all { it.customerId == owner })
    }

    @Test
    fun `no access cannot fork`() = runTest {
        stub(role = null, caller = other)

        assertFailsWith<ConversationAccessDeniedException> { service.forkConversation(conv, "a1", other) }

        coVerify(exactly = 0) { conversationRepo.createForkedConversation(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversationRepo.createCopies(any(), any()) }
    }

    @Test
    fun `unknown fork point is rejected before anything is created`() = runTest {
        stub()

        assertFailsWith<IllegalArgumentException> { service.forkConversation(conv, "nope", owner) }

        coVerify(exactly = 0) { conversationRepo.createForkedConversation(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `untitled source falls back to Forked conversation`() = runTest {
        stub(attributes = ConversationAttributes(title = "  "))
        captureCopies()

        val response = service.forkConversation(conv, "a1", owner)

        assertEquals("Forked conversation", response.title)
    }

    @Test
    fun `copied exchanges are re-indexed under the fork's ids`() = runTest {
        stub()
        val copies = captureCopies()

        val response = service.forkConversation(conv, "a2", owner, bearerToken = "tok")

        assertEquals(4, copies.size)
        verify(exactly = 1) {
            indexingService.indexCopiesAsync(
                owner, response.conversationId, "REACT_APP", listOf(copies[0].messageId to copies[1].messageId, copies[2].messageId to copies[3].messageId), "tok"
            )
        }
    }
}
