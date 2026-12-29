package com.genflowly.service

import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.messages.GeneralMessage
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.ConversationRepository
import com.genflowly.service.VoiceSessionService.SessionInitResult
import com.genflowly.utils.HeapWeight
import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** A voice session keeps its thread counted among the running ones for as long as it lasts (UA-799). */
class VoiceThreadTest {
    private val customer = "CU-1"
    private val messages = List(6) { i ->
        Message(
            messageId = "m$i", conversationId = "conv", text = "Said $i ".repeat(100), client = "voice", role = if (i % 2 == 0) "user" else "assistant", customerId = customer,
            sequence = i, systemPrompt = "", aiConfig = emptyList(), previousMessageId = "m${i - 1}".takeIf { i > 0 },
        )
    }
    private val weight = HeapWeight.ofThread(messages)

    private val repository = mockk<ConversationRepository>(relaxed = true).also { it.stores("conv", messages) }

    private fun service(reads: ConversationReads, catalog: ModelCatalogService? = null): VoiceSessionService {
        val conversations = mockk<ConversationService> {
            val real = ConversationService(repository, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))
            coEvery { resolveWritableConversationId(customer, any(), "conv", any(), any(), any()) } returns "conv"
            coEvery { getLatestMessageId("conv", any()) } returns "m5"
            coEvery { getThread(any(), any(), any(), any(), any()) } coAnswers { real.getThread(firstArg(), secondArg(), thirdArg(), arg(3), arg(4)) }
        }
        val keys = mockk<CustomerCredentialsService> { coEvery { hasCustomerApiKey(any(), any()) } returns true }
        return VoiceSessionService(conversations, mockk(), keys, mockk<RetrievalServerClient>(), mockk(), Json, mockk(relaxed = true), reads = reads, modelCatalog = catalog)
    }

    private fun texts(session: SessionInitResult) = assertIs<SessionInitResult.Ready>(session).session.upstreamInit.getValue("conversation_history").jsonArray
        .map { it.jsonObject.getValue("content").jsonPrimitive.content }

    private fun history(session: SessionInitResult) = texts(session).map { it.removePrefix(note).take(6) }

    /** What the first of the latest turns begins with when the older ones are missing. */
    private val note = LeftOutNote.TEXT + "\n\n"

    private suspend fun VoiceSessionService.start() =
        initSession(customer, """{"type":"session.init","aiConfig":{"aiVendor":"OPENAI","model":"gpt-realtime"},"conversationId":"conv"}""")

    @Test
    fun `the thread is held until the session ends`() = runBlocking<Unit> {
        val reads = ConversationReads()
        val session = assertIs<SessionInitResult.Ready>(service(reads).start()).session
        assertEquals(6, session.upstreamInit.getValue("conversation_history").jsonArray.size)
        assertEquals(weight to 0L, reads.threadsInUse to reads.inUse)
        session.threadHold.close()
        assertEquals(0L, reads.threadsInUse)
    }

    @Test
    fun `without room for it the session is told to try again, and one that never fits opens with its latest turns`() = runBlocking<Unit> {
        val busy = ConversationReads(ConversationLimits(threadBudgetBytes = 3 * weight, wait = 20.milliseconds))
        val others = busy.holdThread(customer, weight)
        assertEquals(GeneralMessage.SERVER_BUSY, assertIs<SessionInitResult.Rejected>(service(busy).start()).message)
        others.close()
        assertIs<SessionInitResult.Ready>(service(busy).start())

        clearMocks(repository, answers = false)
        val small = ConversationReads(ConversationLimits(threadBudgetBytes = weight))
        val session = service(small).start()
        assertEquals(listOf("Said 4", "Said 5"), history(session))
        assertEquals(listOf(true, false), texts(session).map { it.startsWith(note) })
        coVerify(atMost = 4) { repository.getThreadMessage("conv", any()) }
        assertEquals(HeapWeight.ofThread(listOf(messages[4].copy(text = note + messages[4].text), messages[5])) to 0L, small.threadsInUse to small.inUse)
    }

    @Test
    fun `a session opens with the latest turns its model can read`() = runBlocking<Unit> {
        fun catalog(tokens: Int?) = mockk<ModelCatalogService> { coEvery { getCatalogEntry(AIVendor.OPENAI, "gpt-realtime") } returns ModelCatalogEntry("gpt-realtime", 1_000, tokens) }
        // 208 tokens a message, and 8,000 for the tools.
        val cut = service(ConversationReads(), catalog(8_900)).start()
        assertEquals(listOf("Said 2", "Said 3", "Said 4", "Said 5"), history(cut))
        assertTrue(texts(cut).first().startsWith(note))
        val whole = service(ConversationReads(), catalog(null)).start()
        assertEquals(6, history(whole).size)
        assertTrue(texts(whole).none { "missing" in it })
        val down = mockk<ModelCatalogService> { coEvery { getCatalogEntry(any(), any()) } throws IllegalStateException("ddb down") }
        assertEquals(6, history(service(ConversationReads(), down).start()).size)
    }
}
