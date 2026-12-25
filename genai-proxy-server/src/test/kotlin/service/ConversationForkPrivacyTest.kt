package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ModelShare
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationAttributes
import com.genflowly.repository.ConversationRepository
import io.mockk.Runs
import io.mockk.coEvery
import io.mockk.just
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * F-12 (UA-690): a fork copies what its caller could read of each message.
 * A message the caller wrote is copied whole; anyone else's keeps its text,
 * model and the redacted activity and sources the shared view shows, and
 * loses the author's system prompt, memories, tool calls and results,
 * attachment keys, instruction, tokens and costs.
 */
class ConversationForkPrivacyTest {
    private val conv = "conv-src"
    private val owner = "CU-OWNER"
    private val reader = "CU-READER"

    private val conversationService = mockk<ConversationService>()
    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val service = ConversationManagementService(
        conversationService, conversationRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), com.genflowly.di.AppScope(),
        mockk(relaxed = true), ContentFilter(emptyList()), contextSnapshots = mockk(relaxed = true)
    )

    private val activityJson = """[{"v":2,"at":0,"type":"step.end","id":"m1:1","kind":"memory","node":"m1","name":"Memory",""" +
        """"counts":{"core":1},"memories":{"core":["Has type 2 diabetes"]}},""" +
        """{"v":2,"at":1,"type":"step.end","id":"g1:1","kind":"llm","node":"g1","name":"Agent","developer":{"prompt_excerpt":"Has type 2 diabetes"}}]"""
    private val webSourcesJson = """[{"index":1,"title":"Endocrinology visit notes","url":"","origin":"knowledge","ref":{"type":"note","key":"note-1"}},""" +
        """{"index":2,"title":"ADA guidelines","url":"https://diabetes.example/guide","origin":"web"}]"""

    private fun prompt(id: String, author: String, seq: Int, prev: String?) = Message(
        messageId = id, conversationId = conv, text = "prompt $id", client = "REACT_APP", role = "user", customerId = author,
        sequence = seq, systemPrompt = "persona of $author", aiConfig = emptyList(), previousMessageId = prev,
        instructionId = "INS-$author", instructionVersion = "2", toolResultsJson = """[{"tool_call_id":"c1","content":"A1c 8.1%"}]""",
        attachments = listOf(AttachmentRef("att-$id", "customers/$author/attachments/att-$id", "application/pdf", "labs.pdf")),
        createdAt = "2026-12-0${seq}T00:00:00Z",
    )

    private fun reply(id: String, author: String, seq: Int, prev: String) = Message(
        messageId = id, conversationId = conv, text = "reply $id", client = "REACT_APP", role = "assistant", customerId = author,
        sequence = seq, systemPrompt = "persona of $author", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-4o")), previousMessageId = prev,
        activityJson = activityJson, learnedFactsJson = """[{"memoryId":"mem-1","text":"Has type 2 diabetes"}]""",
        webSourcesJson = webSourcesJson, toolCallsJson = """[{"id":"c1","name":"search_notes","args":{"q":"A1c"}}]""",
        inputTokens = 100, outputTokens = 50, totalTokens = 150, costUsd = 0.3, reasoningCostUsd = 0.1,
        usageByModel = listOf(ModelShare(AIVendor.OPENAI, "gpt-4o", costUsd = 0.3)), developerKeyId = "DK-1", platformKeyId = "PK-1",
        attachments = listOf(AttachmentRef("gen-$id", "customers/$author/attachments/gen-$id", "application/pdf", "summary.pdf")),
        stopReason = "end_turn", createdAt = "2026-12-0${seq}T00:00:00Z",
    )

    private val copies = mutableListOf<Message>()

    @BeforeTest
    fun setUp() {
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conv, owner, "REACT_APP")
        coEvery { conversationRepo.getConversationAttributes(conv, owner) } returns ConversationAttributes(title = "Diabetes plan")
        coEvery { conversationRepo.getMessagesForConversation(conv) } returns listOf(
            prompt("u1", owner, 1, null), reply("a1", owner, 2, "u1"), prompt("u2", reader, 3, "a1"), reply("a2", reader, 4, "u2"),
        )
        coEvery { conversationRepo.createForkedConversation(any(), any(), any(), any()) } returns "2026-12-25T00:00:00Z"
        coEvery { conversationRepo.createMessage(capture(copies), any()) } just Runs
        coEvery { conversationService.getConversationRole(conv, reader) } returns ShareRole.VIEW
        coEvery { conversationService.getConversationRole(conv, "PUBLIC") } returns ShareRole.VIEW
    }

    private fun copyOf(sourceId: String) = copies.single { it.forkedFromMessageId == sourceId }

    @Test
    fun `the author's private prompt fields stay behind`() = runTest {
        service.forkConversation(conv, "a2", reader)
        val copy = copyOf("u1")
        assertEquals("prompt u1", copy.text)
        assertEquals("", copy.systemPrompt)
        assertNull(copy.toolResultsJson)
        assertNull(copy.instructionId)
        assertNull(copy.instructionVersion)
        assertEquals("", copy.attachments.single().s3Key)
        assertEquals("labs.pdf", copy.attachments.single().filename)
    }

    @Test
    fun `the author's memories, tool calls, knowledge sources and spend stay behind`() = runTest {
        service.forkConversation(conv, "a2", reader)
        val copy = copyOf("a1")
        assertEquals("reply a1", copy.text)
        assertEquals("gpt-4o", copy.aiConfig.single().model)
        assertNull(copy.learnedFactsJson)
        assertNull(copy.toolCallsJson)
        assertFalse(copy.activityJson.orEmpty().contains("diabetes"))
        assertTrue(copy.activityJson.orEmpty().contains("\"counts\""))
        assertFalse(copy.webSourcesJson.orEmpty().contains("Endocrinology"))
        assertTrue(copy.webSourcesJson.orEmpty().contains("ADA guidelines"))
        assertNull(copy.inputTokens); assertNull(copy.outputTokens); assertNull(copy.totalTokens)
        assertNull(copy.costUsd); assertNull(copy.reasoningCostUsd)
        assertTrue(copy.usageByModel.isEmpty())
        assertNull(copy.developerKeyId); assertNull(copy.platformKeyId)
        assertEquals("", copy.attachments.single().s3Key)
        assertEquals("end_turn", copy.stopReason)
    }

    @Test
    fun `the caller's own messages are copied whole`() = runTest {
        service.forkConversation(conv, "a2", reader)
        val prompt = copyOf("u2")
        assertEquals("persona of $reader", prompt.systemPrompt)
        assertEquals("INS-$reader", prompt.instructionId)
        assertEquals("customers/$reader/attachments/att-u2", prompt.attachments.single().s3Key)
        val reply = copyOf("a2")
        assertNotNull(reply.learnedFactsJson)
        assertEquals(0.3, reply.costUsd)
        assertTrue(reply.activityJson.orEmpty().contains("diabetes"))
    }

    @Test
    fun `no copy in a fork by anyone else carries the author's customer id in a key`() = runTest {
        service.forkConversation(conv, "a1", reader)
        assertTrue(copies.flatMap { it.attachments }.none { owner in it.s3Key })
        assertTrue(copies.all { it.systemPrompt.isEmpty() })
    }

    @Test
    fun `the owner forking their own conversation keeps everything`() = runTest {
        coEvery { conversationService.getConversationRole(conv, owner) } returns ShareRole.OWNER
        service.forkConversation(conv, "a1", owner)
        assertEquals("customers/$owner/attachments/att-u1", copyOf("u1").attachments.single().s3Key)
        assertEquals("persona of $owner", copyOf("u1").systemPrompt)
        assertEquals(0.3, copyOf("a1").costUsd)
    }
}
