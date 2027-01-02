package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.providers.RetrievalServerClient
import io.mockk.coEvery
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest

/** A server that has never seen a turn answers its repeat with the reply that is stored, and the stream ends. */
class RepeatAfterRestartTest {

    private val cust = "CU1"
    private val sent = SentTurn.of(cust, "g1", "the request")!!

    private fun message(id: String, role: String, text: String) =
        Message(messageId = id, conversationId = sent.conversationId, customerId = cust, client = "web", role = role, text = text, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null)

    private val conversations = mockk<ConversationService>(relaxed = true) {
        coEvery { resolveWritableConversationId(any(), any(), any(), any(), any(), any(), any()) } returns sent.conversationId
        coEvery { getMessage(any(), any()) } answers {
            val id = secondArg<String>()
            if (id == MessageIds.userMessageId(sent.conversationId, "Hello", null, emptyList(), emptyList())) message(id, "user", "Hello")
            else message(id, "assistant", "An answer.")
        }
    }
    private val orchestrator = GenerationOrchestrator(
        mockk { coEvery { hasCustomerApiKey(any(), any()) } returns true }, mockk(relaxed = true), conversations, mockk<RetrievalServerClient>(),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(),
        mockk(), mockk(relaxed = true), entitlementServiceWith(),
    )

    @Test
    fun `the stored reply is sent, and then the end`() = runTest {
        val turn = orchestrator.streamOnce(cust, sent) {
            orchestrator.processTextGenerateStreamRequest(listOf(AIConfig(AIVendor.OPENAI, "m")), "", "", "Hello", null, null, "web", cust, sent = sent)
        }
        val frames = turn.flow.toList()
        assertTrue(turn.isRepeat)
        assertEquals(2, frames.size, frames.toString())
        assertTrue("An answer." in frames.first() && "\"status\":\"ok\"" in frames.last(), frames.toString())
    }
}
