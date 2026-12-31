package com.genflowly.service

import com.genflowly.models.AIVendor
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import kotlinx.coroutines.test.runTest
import com.genflowly.models.AIConfig
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

/**
 * Characterization tests for ConversationService.getConversationHistory and
 * getConversationRole. Locks in the turn-merging behavior (parallel per-vendor
 * user-message copies collapse into one prompt/response pair) before the logic
 * is relocated during the refactor. Assertions must not change when the code moves.
 */
class ConversationHistoryMergeTest {

    private val conv = "conv-1"
    private val owner = "cust-owner"

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val customerProfileRepo = mockk<CustomerProfileRepository>(relaxed = true)
    private val service = ConversationService(conversationRepo, shareRepo, customerProfileRepo, mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private fun userMsg(id: String, text: String, seq: Int, prev: String? = null, createdAt: String? = null) = Message(
        messageId = id, conversationId = conv, text = text, client = "REACT_APP", role = "user",
        customerId = owner, sequence = seq, systemPrompt = "", aiConfig = emptyList(),
        previousMessageId = prev, instructionId = "inst-1", instructionVersion = "1", createdAt = createdAt
    )

    private fun assistantMsg(id: String, text: String, seq: Int, vendor: AIVendor, model: String, prev: String?) = Message(
        messageId = id, conversationId = conv, text = text, client = "REACT_APP", role = "assistant",
        customerId = owner, sequence = seq, systemPrompt = "", aiConfig = listOf(AIConfig(vendor, model)),
        previousMessageId = prev, inputTokens = 10, outputTokens = 20, totalTokens = 30
    )

    private fun stubConversation(messages: List<Message>) {
        coEvery { conversationRepo.getConversationById(conv, any()) } returns Conversation(conversationId = conv, customerId = owner, client = "REACT_APP")
        conversationRepo.opens(conv, messages)
        coEvery { conversationRepo.getConversationTitle(conv, owner) } returns "My chat"
        coEvery { shareRepo.getConversationShare(any(), any()) } returns null
        coEvery { customerProfileRepo.getCustomerProfileByCustomerId(any()) } returns null
    }

    @Test
    fun `a chat whose title can't be read opens without it`() = runTest {
        stubConversation(listOf(userMsg("u1", "hello", seq = 1), assistantMsg("a1", "hi there", seq = 2, AIVendor.OPENAI, "gpt-4o", prev = "u1")))
        coEvery { conversationRepo.getConversationTitle(conv, owner) } throws DynamoDbException.builder().message("internal").statusCode(500).build()

        val result = service.getConversationHistory(conv, owner)

        assertNull(result.title)
        assertEquals("hello", result.promptAndResponseList.single().prompt.prompt)
    }

    @Test
    fun `single turn maps to one pair with response metadata`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "hello", seq = 1, createdAt = "2026-01-01T00:00:00Z"),
            assistantMsg("a1", "hi there", seq = 2, AIVendor.OPENAI, "gpt-4o", prev = "u1")
        ))

        val result = service.getConversationHistory(conv, owner)

        assertEquals(ShareRole.OWNER, result.role)
        assertEquals("My chat", result.title)
        assertEquals(1, result.promptAndResponseList.size)
        val pair = result.promptAndResponseList[0]
        assertEquals("hello", pair.prompt.prompt)
        assertEquals("inst-1", pair.prompt.instructionId)
        assertEquals("2026-01-01T00:00:00Z", pair.promptCreatedAt)
        assertEquals(1, pair.responses?.size)
        val resp = pair.responses!![0]
        assertEquals("hi there", resp.text)
        assertEquals("OPENAI", resp.aiVendor)
        assertEquals("gpt-4o", resp.model)
        assertEquals("a1", resp.messageId)
        assertEquals(10, resp.inputTokens)
        assertEquals(20, resp.outputTokens)
        assertEquals(30, resp.totalTokens)
    }

    @Test
    fun `parallel per-vendor duplicate user messages merge into one pair keeping first createdAt`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "same prompt", seq = 1, createdAt = "T-first"),
            assistantMsg("a1", "openai answer", seq = 2, AIVendor.OPENAI, "gpt-4o", prev = "u1"),
            // Second copy of the same turn: same text, chained off u1 — a raced parallel stream.
            userMsg("u2", "same prompt", seq = 3, prev = "u1", createdAt = "T-second"),
            assistantMsg("a2", "claude answer", seq = 4, AIVendor.CLAUDE, "claude-sonnet", prev = "u2")
        ))

        val result = service.getConversationHistory(conv, owner)

        assertEquals(1, result.promptAndResponseList.size)
        val pair = result.promptAndResponseList[0]
        assertEquals("T-first", pair.promptCreatedAt)
        assertEquals(listOf("openai answer", "claude answer"), pair.responses?.map { it.text })
    }

    @Test
    fun `chained duplicates keep merging into the same turn`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "p", seq = 1, createdAt = "T0"),
            assistantMsg("a1", "r1", seq = 2, AIVendor.OPENAI, "m1", prev = "u1"),
            userMsg("u2", "p", seq = 3, prev = "u1"),
            assistantMsg("a2", "r2", seq = 4, AIVendor.CLAUDE, "m2", prev = "u2"),
            // Third copy chains off the SECOND copy's id, which joined the turn's id set.
            userMsg("u3", "p", seq = 5, prev = "u2"),
            assistantMsg("a3", "r3", seq = 6, AIVendor.GEMINI, "m3", prev = "u3")
        ))

        val result = service.getConversationHistory(conv, owner)

        assertEquals(1, result.promptAndResponseList.size)
        assertEquals(listOf("r1", "r2", "r3"), result.promptAndResponseList[0].responses?.map { it.text })
    }

    @Test
    fun `distinct prompts stay separate pairs`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "first question", seq = 1),
            assistantMsg("a1", "first answer", seq = 2, AIVendor.OPENAI, "m", prev = "u1"),
            userMsg("u2", "second question", seq = 3, prev = "a1"),
            assistantMsg("a2", "second answer", seq = 4, AIVendor.OPENAI, "m", prev = "u2")
        ))

        val result = service.getConversationHistory(conv, owner)

        assertEquals(2, result.promptAndResponseList.size)
        assertEquals("first question", result.promptAndResponseList[0].prompt.prompt)
        assertEquals("second question", result.promptAndResponseList[1].prompt.prompt)
    }

    @Test
    fun `same prompt text without id chain is NOT merged`() = runTest {
        // Same text but previousMessageId does not point into the current turn's ids:
        // a user genuinely re-asking the same thing later must stay a separate pair.
        stubConversation(listOf(
            userMsg("u1", "again", seq = 1),
            assistantMsg("a1", "r1", seq = 2, AIVendor.OPENAI, "m", prev = "u1"),
            userMsg("u2", "again", seq = 3, prev = "a1"),
            assistantMsg("a2", "r2", seq = 4, AIVendor.OPENAI, "m", prev = "u2")
        ))

        val result = service.getConversationHistory(conv, owner)

        assertEquals(2, result.promptAndResponseList.size)
    }

    @Test
    fun `consecutive assistant messages after one user all join that turn`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "p", seq = 1),
            assistantMsg("a1", "r1", seq = 2, AIVendor.OPENAI, "m1", prev = "u1"),
            assistantMsg("a2", "r2", seq = 3, AIVendor.CLAUDE, "m2", prev = "u1")
        ))

        val result = service.getConversationHistory(conv, owner)

        assertEquals(1, result.promptAndResponseList.size)
        assertEquals(listOf("r1", "r2"), result.promptAndResponseList[0].responses?.map { it.text })
    }

    @Test
    fun `each pair carries its author's profile as sender, under an alias for anyone but the author`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "hello", seq = 1),
            assistantMsg("a1", "hi", seq = 2, AIVendor.OPENAI, "m", prev = "u1")
        ))
        coEvery { customerProfileRepo.getCustomerProfileByCustomerId(owner) } returns mapOf(
            "name" to AttributeValue.builder().s("Owner Name").build(),
            "picture" to AttributeValue.builder().s("https://pics/owner.png").build(),
            com.genflowly.repository.CustomerProfileRepository.PICTURE_FROM_USERINFO to AttributeValue.builder().bool(true).build(),
        )
        // A share recipient must see the OWNER's identity on the messages,
        // not their own — the original bug.
        coEvery { shareRepo.getConversationShare(conv, "cust-viewer") } returns ShareRole.VIEW

        val result = service.getConversationHistory(conv, "cust-viewer")

        val sender = result.promptAndResponseList[0].sender
        assertEquals("participant-1", sender?.customerId)
        assertEquals("Owner Name", sender?.name)
        assertEquals("https://pics/owner.png", sender?.picture)
    }

    @Test
    fun `missing author profile degrades to bare customerId sender`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "hello", seq = 1),
            assistantMsg("a1", "hi", seq = 2, AIVendor.OPENAI, "m", prev = "u1")
        ))

        val sender = service.getConversationHistory(conv, owner).promptAndResponseList[0].sender
        assertEquals(owner, sender?.customerId)
        assertNull(sender?.name)
        assertNull(sender?.picture)
    }

    @Test
    fun `no access throws ConversationAccessDeniedException`() = runTest {
        stubConversation(emptyList())

        assertFailsWith<ConversationAccessDeniedException> {
            service.getConversationHistory(conv, "someone-else")
        }
    }

    @Test
    fun `role resolution - owner wins, then direct share, then PUBLIC, else null`() = runTest {
        stubConversation(emptyList())

        assertEquals(ShareRole.OWNER, service.getConversationRole(conv, owner))

        coEvery { shareRepo.getConversationShare(conv, "cust-viewer") } returns ShareRole.VIEW
        assertEquals(ShareRole.VIEW, service.getConversationRole(conv, "cust-viewer"))

        coEvery { shareRepo.getConversationShare(conv, "cust-anon") } returns null
        coEvery { shareRepo.getConversationShare(conv, "PUBLIC") } returns ShareRole.VIEW
        assertEquals(ShareRole.VIEW, service.getConversationRole(conv, "cust-anon"))

        coEvery { shareRepo.getConversationShare(conv, "PUBLIC") } returns null
        assertNull(service.getConversationRole(conv, "cust-anon"))
    }

    @Test
    fun `shared viewer sees role from direct share in history response`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "q", seq = 1),
            assistantMsg("a1", "r", seq = 2, AIVendor.OPENAI, "m", prev = "u1")
        ))
        coEvery { shareRepo.getConversationShare(conv, "cust-viewer") } returns ShareRole.EDIT

        val result = service.getConversationHistory(conv, "cust-viewer")

        assertEquals(ShareRole.EDIT, result.role)
        assertEquals(1, result.promptAndResponseList.size)
    }

    @Test
    fun `a failed reply comes back with its error, even with no text`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "fix the build", seq = 1),
            assistantMsg("a1", "", seq = 2, AIVendor.OPENAI, "gpt-5.4-nano", prev = "u1").copy(
                errorJson = """{"error":"The coding agent was stopped on the Mac.","code":"CODING_AGENT_STOPPED"}""",
                activityJson = """[{"v":2,"at":100,"type":"step.start","id":"code:1","kind":"coding","node":"code","name":"Fix the build"}]""",
            )
        ))

        val resp = service.getConversationHistory(conv, owner).promptAndResponseList.single().responses!!.single()

        assertEquals("", resp.text)
        assertEquals(
            """{"error":"The coding agent was stopped on the Mac.","code":"CODING_AGENT_STOPPED"}""",
            resp.error.toString(),
        )
        assertEquals(1, (resp.activity.asRead() as kotlinx.serialization.json.JsonArray).size)
    }

    @Test
    fun `a reply that didn't fail has no error`() = runTest {
        stubConversation(listOf(
            userMsg("u1", "hello", seq = 1),
            assistantMsg("a1", "hi", seq = 2, AIVendor.OPENAI, "gpt-5.4-nano", prev = "u1")
        ))

        assertNull(service.getConversationHistory(conv, owner).promptAndResponseList.single().responses!!.single().error)
    }
}
