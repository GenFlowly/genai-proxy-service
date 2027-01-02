package com.genflowly.service

import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import io.mockk.mockk
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Timeout

/** The same request sent again is answered by the first one's turn: one chat, one prompt, one run (UA-855), on DynamoDB Local. */
@Tag("contract")
@Timeout(120)
class RepeatedTurnTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("RepeatedTurnTest")
    private val ada = "CU-ada"
    private val reads = ConversationReads()
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), reads = reads)
    private val service = ConversationService(
        conversations, ShareRepository(ddb, logger), CustomerProfileRepository(ddb, logger), ProjectRepository(ddb, logger),
        CustomerBlockRepository(ddb, logger), ContentFilter(emptyList()),
    )
    private val runs = AtomicInteger()

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE, CONTEXT_SNAPSHOTS_TABLE,
    )

    /** An instance of the server: its own memory of what was sent, over the same tables. */
    private fun instance() = orchestratorOver(service, conversations, reads, runMs = 200, streamed = listOf(StreamChunk.Content("An answer."))) { runs.incrementAndGet() }

    private fun sent(id: String, customer: String = ada) = SentTurn.of(customer, id, "the request")!!

    private suspend fun GenerationOrchestrator.stream(id: String, chat: String? = null, after: String? = null, agentic: Boolean = true, customer: String = ada): Pair<GenerationOrchestrator.StreamExecutionResult, String> {
        val turn = sent(id, customer)
        val result = streamOnce(customer, turn) {
            processTextGenerateStreamRequest(listOf(AIConfig(AIVendor.OPENAI, "m")), "", "", "Hello", chat, after, "web", customer, agentic, sent = turn)
        }
        return result to result.flow.toList().joinToString("")
    }

    private suspend fun GenerationOrchestrator.complete(id: String, chat: String? = null): List<Message> = processTextGenerateRequest(
        listOf(AIConfig(AIVendor.OPENAI, "m"), AIConfig(AIVendor.CLAUDE, "m")), "", "", "Hello", chat, null, "web", ada, sent = sent(id),
    )

    private suspend fun rolesIn(chat: String) = conversations.storedMessages(chat).map { it.role }.sorted()

    @Test
    fun `a stream sent again while the first is at work follows the same reply`() = runBlocking<Unit> {
        for ((n, agentic) in listOf(true, false).withIndex()) {
            runs.set(0)
            val server = instance()
            val got = coroutineScope { List(3) { async(Dispatchers.Default) { server.stream("g$n", agentic = agentic) } }.awaitAll() }
            assertEquals(1, got.map { it.first.conversationId to it.first.responseMessageId }.distinct().size)
            assertEquals(listOf(false, true, true), got.map { it.first.isRepeat }.sorted())
            got.forEach { (_, frames) ->
                assertTrue("An answer." in frames, frames)
                assertTrue(""""status":"ok"""" in frames, frames)
            }
            assertEquals(1, runs.get())
            assertEquals(listOf("assistant", "user"), rolesIn(got[0].first.conversationId))
        }
    }

    @Test
    fun `a stream sent again after its end, also to another instance, gets the stored reply`() = runBlocking<Unit> {
        val server = instance()
        val first = server.stream("g1").first
        for (again in listOf(server, instance())) {
            val (turn, frames) = again.stream("g1")
            assertEquals(first.conversationId to first.responseMessageId, turn.conversationId to turn.responseMessageId)
            assertTrue(turn.isRepeat)
            assertTrue("An answer." in frames, frames)
        }
        assertEquals(1, runs.get())
        assertEquals(listOf("assistant", "user"), rolesIn(first.conversationId))
    }

    @Test
    fun `the same words under another id, or by another customer, are another turn`() = runBlocking<Unit> {
        val server = instance()
        val first = server.stream("g1").first
        assertNotEquals(first.conversationId, server.stream("g2").first.conversationId)
        assertNotEquals(first.conversationId, server.stream("g1", customer = "CU-bob").first.conversationId)
        val next = server.stream("g3", first.conversationId, first.responseMessageId).first
        assertEquals(first.conversationId, next.conversationId)
        assertEquals(4, runs.get())
        assertEquals(listOf("assistant", "assistant", "user", "user"), rolesIn(first.conversationId))
    }

    @Test
    fun `a request without a stream is answered with the replies it has made already`() = runBlocking<Unit> {
        val first = instance().complete("g1")
        val again = instance().complete("g1")
        assertEquals(first.map { Triple(it.conversationId, it.messageId, it.text) }, again.map { Triple(it.conversationId, it.messageId, it.text) })
        assertEquals(2, runs.get())
        assertEquals(listOf("assistant", "assistant", "user"), rolesIn(first[0].conversationId))

        val next = instance().complete("g2", first[0].conversationId)
        assertEquals(next.map { it.messageId }, instance().complete("g2", first[0].conversationId).map { it.messageId })
        assertEquals(4, runs.get())
        assertEquals(6, rolesIn(first[0].conversationId).size)
    }

    @Test
    fun `a reply that wasn't stored is made by the repeat, in the same chat`() = runBlocking<Unit> {
        val first = instance().complete("g1")
        conversations.deleteMessage(first[1].conversationId, first[1].messageId)
        assertEquals(first.map { it.messageId }, instance().complete("g1").map { it.messageId })
        assertEquals(3, runs.get())
        assertEquals(listOf("assistant", "assistant", "user"), rolesIn(first[0].conversationId))
    }
}
