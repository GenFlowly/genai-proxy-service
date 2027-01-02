package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ModelShare
import com.genflowly.models.ShareRole
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * F-10 (UA-688), F-13 (UA-691): what a reader who didn't write a message gets
 * of it. A public-link reader (signed in or not) and every other non-author
 * get the text the page renders and nothing that names the author's account
 * or their spend: senders are per-conversation aliases, attachment keys are
 * blank, instruction ids, tokens, costs and run ids are left out.
 */
class ConversationSharedViewTest {
    private val conv = "conv-1"
    private val owner = "CU-OWNER-1111"
    private val editor = "CU-EDIT-2222"
    private val passerby = "CU-PASSERBY-3333"
    private val anonymous = "PUBLIC"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val blocks = mockk<CustomerBlockRepository>(relaxed = true)
    private val service = ConversationService(conversationRepo, shareRepo, profiles, mockk(relaxed = true), blocks, ContentFilter(emptyList()))

    private fun key(author: String, id: String) = "customers/$author/attachments/$id"

    private fun user(id: String, seq: Int, author: String, instructionId: String, prev: String?) = Message(
        messageId = id, conversationId = conv, text = "question from $id", client = "REACT_APP", role = "user",
        customerId = author, sequence = seq, systemPrompt = "secret persona of $author", aiConfig = emptyList(),
        previousMessageId = prev, instructionId = instructionId, instructionVersion = "3",
        attachments = listOf(AttachmentRef("att-$id", key(author, "att-$id"), "image/png", "scan-$id.png")),
    )

    private fun reply(id: String, seq: Int, author: String, prev: String) = Message(
        messageId = id, conversationId = conv, text = "answer $id", client = "REACT_APP", role = "assistant",
        customerId = author, sequence = seq, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-4o")),
        previousMessageId = prev, inputTokens = 10, outputTokens = 20, totalTokens = 30, tokensReadFromCache = 5,
        reasoningTokens = 4, costUsd = 0.25, reasoningCostUsd = 0.05, stopReason = "end_turn",
        usageByModel = listOf(ModelShare(AIVendor.OPENAI, "gpt-4o", inputTokens = 10, costUsd = 0.2), ModelShare(AIVendor.CLAUDE, "haiku", costUsd = 0.05)),
        attachments = listOf(AttachmentRef("gen-$id", key(author, "gen-$id"), "application/pdf", "report-$id.pdf")),
    )

    private fun profile(name: String, picture: String, fromUserinfo: Boolean = true) = mapOf(
        "name" to AttributeValue.builder().s(name).build(),
        "picture" to AttributeValue.builder().s(picture).build(),
    ) + (if (fromUserinfo) mapOf(CustomerProfileRepository.PICTURE_FROM_USERINFO to AttributeValue.builder().bool(true).build()) else emptyMap())

    @BeforeTest
    fun setUp() {
        coEvery { conversationRepo.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        coEvery { conversationRepo.getConversationTitle(conv, owner) } returns "Lab results"
        conversationRepo.opens(conv, listOf(
            user("u1", 1, owner, "INS-OWNER", null), reply("a1", 2, owner, "u1"),
            user("u2", 3, editor, "INS-EDITOR", "a1"), reply("a2", 4, editor, "u2"),
            user("u3", 5, editor, "INS-EDITOR", "a2"),
        ))
        coEvery { conversationRepo.getPendingRuns(owner, conv) } returns listOf(PendingRun("a3", "run-1", "OPENAI", "gpt-4o"))
        coEvery { shareRepo.getConversationShare(conv, any()) } returns null
        coEvery { shareRepo.getConversationShare(conv, editor) } returns ShareRole.EDIT
        coEvery { shareRepo.getConversationShare(conv, anonymous) } returns ShareRole.VIEW
        coEvery { blocks.isBlockedEitherWay(any(), any()) } returns false
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns profile("Olivia Owner", "https://img.example/olivia.png")
        coEvery { profiles.getCustomerProfileByCustomerId(editor) } returns profile("Ed Editor", "https://img.example/ed.png")
    }

    private suspend fun readAs(viewer: String) = service.getConversationHistory(conv, viewer)

    private fun json(response: GetConversationResponse) = Json.encodeToString(GetConversationResponse.serializer(), response)

    private fun turn(response: GetConversationResponse, promptId: String) = response.promptAndResponseList.first { it.promptMessageId == promptId }

    @Test
    fun `a public-link reader finds no customer id anywhere in the response`() = runTest {
        for (viewer in listOf(anonymous, passerby)) {
            val body = json(readAs(viewer))
            assertFalse(owner in body, viewer)
            assertFalse(editor in body, viewer)
            assertTrue("question from u1" in body && "answer a2" in body, viewer)
        }
    }

    @Test
    fun `a public-link reader sees each sender as an alias with a display name and no picture`() = runTest {
        val response = readAs(anonymous)
        val first = turn(response, "u1").sender!!
        val second = turn(response, "u2").sender!!
        assertEquals("participant-1", first.customerId)
        assertEquals("participant-2", second.customerId)
        assertEquals("Olivia Owner", first.name)
        assertNull(first.picture)
        assertNull(second.picture)
    }

    @Test
    fun `nobody but the person gets the email address that is their profile name (UA-808)`() = runTest {
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns profile("olivia@example.com", "https://img.example/olivia.png")
        for (viewer in listOf(anonymous, passerby, editor)) {
            val response = readAs(viewer)
            assertNull(turn(response, "u1").sender!!.name, viewer)
            assertFalse("olivia@example.com" in json(response), viewer)
            assertEquals("Ed Editor", turn(response, "u2").sender!!.name, viewer)
        }
        assertEquals("olivia@example.com", turn(readAs(owner), "u1").sender!!.name)
    }

    @Test
    fun `a public-link reader gets no attachment keys, prompt or generated`() = runTest {
        val response = readAs(anonymous)
        val prompt = turn(response, "u1").prompt.attachments.single()
        assertEquals("", prompt.s3Key)
        assertEquals("att-u1" to "image/png", prompt.attachmentId to prompt.mediaType)
        val generated = turn(response, "u1").responses!!.single().generatedAttachments.single()
        assertEquals("", generated.s3Key)
        assertEquals("report-a1.pdf", generated.filename)
    }

    @Test
    fun `a public-link reader gets no instruction id`() = runTest {
        val response = readAs(anonymous)
        assertTrue(response.promptAndResponseList.all { it.prompt.instructionId.isEmpty() && it.prompt.instructionVersion.isEmpty() })
    }

    @Test
    fun `a public-link reader gets no tokens, no costs and no vendor totals`() = runTest {
        val response = readAs(anonymous)
        val replies = response.promptAndResponseList.flatMap { it.responses.orEmpty() }.filter { !it.inFlight }
        assertEquals(2, replies.size)
        for (r in replies) {
            assertNull(r.inputTokens); assertNull(r.outputTokens); assertNull(r.totalTokens); assertNull(r.tokensReadFromCache)
            assertNull(r.reasoningTokens); assertNull(r.costUsd); assertNull(r.reasoningCostUsd); assertNull(r.usageByModel)
            assertEquals("gpt-4o", r.model)
            assertEquals("end_turn", r.stopReason)
        }
        assertTrue(response.vendorTotals.isEmpty())
    }

    @Test
    fun `an anonymous reader, who can't reattach, gets no run ids, and the in-flight card stays`() = runTest {
        val response = readAs(anonymous)
        assertNull(response.pendingRunId)
        val inFlight = turn(response, "u3").responses!!.single { it.inFlight }
        assertNull(inFlight.runId)
        assertEquals("a3", inFlight.messageId)
    }

    @Test
    fun `a signed-in reader who isn't the turn's author gets its run id, to watch the redacted stream live`() = runTest {
        for (viewer in listOf(owner, passerby)) {
            val response = readAs(viewer)
            assertEquals("run-1", response.pendingRunId, viewer)
            assertEquals("run-1", turn(response, "u3").responses!!.single { it.inFlight }.runId, viewer)
        }
    }

    @Test
    fun `the id of an engine run, which names its account, goes to that account only`() = runTest {
        val runId = EngineRuns.newRunId(editor)
        coEvery { conversationRepo.getPendingRuns(owner, conv) } returns listOf(PendingRun("a3", runId, "OPENAI", "gpt-4o"))
        for (viewer in listOf(owner, passerby, anonymous, editor)) {
            val response = readAs(viewer)
            val inFlight = turn(response, "u3").responses!!.single { it.inFlight }
            assertEquals("a3", inFlight.messageId, viewer)
            assertEquals(setOf(runId.takeIf { viewer == editor }), setOf(response.pendingRunId, inFlight.runId), viewer)
        }
    }

    @Test
    fun `a picture Auth0 didn't give is shown to its owner only, never to the other people in the conversation`() = runTest {
        coEvery { profiles.getCustomerProfileByCustomerId(owner) } returns profile("Olivia Owner", "https://tracker.example/o.gif", fromUserinfo = false)
        coEvery { profiles.getCustomerProfileByCustomerId(editor) } returns profile("Ed Editor", "https://tracker.example/e.gif", fromUserinfo = false)

        val asEditor = readAs(editor)
        assertNull(turn(asEditor, "u1").sender!!.picture)
        assertEquals("https://tracker.example/e.gif", turn(asEditor, "u2").sender!!.picture)
        val asOwner = readAs(owner)
        assertEquals("https://tracker.example/o.gif", turn(asOwner, "u1").sender!!.picture)
        assertNull(turn(asOwner, "u2").sender!!.picture)
    }

    @Test
    fun `a collaborator sees their own turns whole and the owner's redacted, pictures included`() = runTest {
        val response = readAs(editor)
        val own = turn(response, "u2")
        assertEquals(editor, own.sender!!.customerId)
        assertEquals("INS-EDITOR", own.prompt.instructionId)
        assertEquals(key(editor, "att-u2"), own.prompt.attachments.single().s3Key)
        assertEquals(0.25, own.responses!!.single().costUsd)
        assertNotNull(own.responses!!.single().usageByModel)

        val owners = turn(response, "u1")
        assertEquals("participant-1", owners.sender!!.customerId)
        assertEquals("https://img.example/olivia.png", owners.sender!!.picture)
        assertEquals("", owners.prompt.instructionId)
        assertEquals("", owners.prompt.attachments.single().s3Key)
        assertNull(owners.responses!!.single().costUsd)
        assertEquals(listOf(30L), response.vendorTotals.map { it.totalTokens })
        assertFalse(owner in json(response))
    }

    @Test
    fun `the owner sees a collaborator's turns redacted`() = runTest {
        val response = readAs(owner)
        val theirs = turn(response, "u2")
        assertEquals("participant-2", theirs.sender!!.customerId)
        assertEquals("", theirs.prompt.instructionId)
        assertEquals("", theirs.prompt.attachments.single().s3Key)
        assertNull(theirs.responses!!.single().inputTokens)
        assertEquals(owner, turn(response, "u1").sender!!.customerId)
        assertEquals("INS-OWNER", turn(response, "u1").prompt.instructionId)
        assertFalse(editor in json(response))
    }

    @Test
    fun `whoever sent the turn still generating gets its run ids`() = runTest {
        val response = readAs(editor)
        assertEquals("run-1", response.pendingRunId)
        assertEquals("run-1", turn(response, "u3").responses!!.single { it.inFlight }.runId)
    }

    @Test
    fun `the usage of a reply goes to its author only`() = runTest {
        coEvery { conversationRepo.getMessage(conv, "a1") } returns reply("a1", 2, owner, "u1")
        assertEquals(0.25, service.getMessageUsage(conv, "a1", owner)?.costUsd)
        assertNull(service.getMessageUsage(conv, "a1", editor))
        assertNull(service.getMessageUsage(conv, "a1", passerby))
    }
}
