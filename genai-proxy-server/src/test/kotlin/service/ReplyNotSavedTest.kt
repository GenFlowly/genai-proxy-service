package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.observability.Metrics
import com.genflowly.providers.RunsClient
import com.genflowly.repository.PendingRun
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * A finished reply the store can't take (UA-853): its stream ends with TURN_REPLY_NOT_SAVED instead
 * of "ok", so whoever read it can keep it, and nothing of it shows as still being written.
 */
class ReplyNotSavedTest {

    private val cust = "cust-1"
    private val conv = "conv-1"
    private val entry = { id: String, run: String -> PendingRun(id, run, "OPENAI", "gpt-5.4-nano", author = cust) }
    private val answer = flowOf(StreamChunk.Content("The whole "), StreamChunk.Content("answer."), StreamChunk.StopReason("stop"))

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val orchestrator = GenerationOrchestrator(
        mockk<CustomerCredentialsService>(relaxed = true) { coEvery { hasCustomerApiKey(any(), any()) } returns true },
        mockk(relaxed = true), conversationService, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(), runsClient, mockk(relaxed = true),
        entitlementServiceWith(), pendingRunRetryMillis = listOf(50, 50, 60_000),
    )

    init {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns conv
        coEvery { conversationService.findActiveTurnUserMessage(any(), any(), any(), any(), any()) } returns null
        coEvery { conversationService.removePendingRun(any(), any(), any()) } returns true
        runs("run_1", answer)
    }

    private fun runs(runId: String, stream: Flow<StreamChunk>) {
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any()
            )
        } returns runId
        every { runsClient.streamRun(any(), runId, any()) } returns stream
    }

    private fun theReplyFailsWith(failure: Exception?) {
        coEvery { conversationService.addMessageInConversation(match { it.role == "assistant" }) } answers {
            failure?.let { throw it }
            firstArg<Message>().messageId
        }
    }

    private suspend fun turn(regenerate: String? = null, generationId: String? = null) = orchestrator.processTextGenerateStreamRequest(
        listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano")), "", "", "hi", conv, null, "REACT_APP", cust,
        regenerateMessageId = regenerate, clientGenerationId = generationId,
    )

    private fun frames(): List<String> = runBlocking { withTimeout(5_000) { turn().flow.toList() } }.filter { it.isNotBlank() }

    private val notSaved = """{"t":"done","status":"error","m":"This response may not be saved. Copy it if you want to keep it: """ +
        """it might not be here the next time you open this chat.","c":"TURN_REPLY_NOT_SAVED"}""" + "\n"

    @Test
    fun `a reply that can't be saved ends with an error of its own, after its whole text`() {
        val registry = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)
        Metrics.init(registry, service = "test-svc")
        theReplyFailsWith(IllegalStateException("the table is gone"))

        val frames = frames()

        assertEquals(listOf("The whole ", "answer."), frames.filter { it.contains("\"t\":\"c\"") }.map { it.substringAfter("\"v\":\"").substringBefore("\"") })
        assertEquals(notSaved, frames.last())
        assertFalse(frames.any { it.contains("\"t\":\"err\"") }, "the run itself did not fail: $frames")
        assertContains(registry.scrape().lines().first { it.startsWith("generation_total{") }, "status=\"not_saved\"")
    }

    @Test
    fun `its run is no longer pending, so no reload shows it as still being written`() = runBlocking {
        theReplyFailsWith(IllegalStateException("the table is gone"))
        val result = turn()
        withTimeout(5_000) { result.flow.toList() }

        coVerify(exactly = 1) { conversationService.removePendingRun(cust, conv, entry(result.responseMessageId, "run_1")) }
        assertTrue(orchestrator.replySaves.isLost("run_1", conv))
    }

    @Test
    fun `a removal the store refuses too is tried again`() = runBlocking {
        theReplyFailsWith(IllegalStateException("the table is gone"))
        val tries = AtomicInteger()
        coEvery { conversationService.removePendingRun(cust, conv, match { it.runId == "run_1" }) } answers {
            when (tries.incrementAndGet()) {
                1 -> false
                2 -> throw IllegalStateException("still gone")
                else -> true
            }
        }
        assertEquals(notSaved, withTimeout(5_000) { turn().flow.toList() }.last())

        withTimeout(5_000) { while (tries.get() < 3) delay(10) }
        delay(200)
        assertEquals(3, tries.get(), "until one goes through")
    }

    @Test
    fun `a saved reply and one dropped with its deleted chat end as they always did`() = runBlocking {
        for (end in listOf(null, ConversationRefusedException.deleted())) {
            theReplyFailsWith(end)
            assertEquals("{\"t\":\"done\",\"status\":\"ok\"}\n", frames().last(), "$end")
            assertFalse(orchestrator.replySaves.isLost("run_1", conv))
        }
    }

    @Test
    fun `a run that failed says its own error, saved or not`() {
        runs("run_1", flowOf(StreamChunk.Content("Half"), StreamChunk.Error("Slow down.", "rate_limit", "TURN_RATE_LIMIT", mapOf("provider" to "openai"))))
        theReplyFailsWith(IllegalStateException("the table is gone"))

        val done = frames().last()

        assertContains(done, "\"c\":\"TURN_RATE_LIMIT\"")
        assertFalse(done.contains("NOT_SAVED"), done)
    }

    @Test
    fun `a stopped reply that can't be saved says so too`() = runBlocking {
        val streaming = CompletableDeferred<Unit>()
        runs("run_1", flow { emit(StreamChunk.Content("Half")); streaming.complete(Unit); awaitCancellation() })
        coEvery { runsClient.cancelRun(any(), any()) } returns true
        theReplyFailsWith(IllegalStateException("the table is gone"))
        val frames = turn(generationId = "gen-1").flow.let { async { it.toList() } }
        withTimeout(5_000) { streaming.await() }

        assertTrue(orchestrator.cancelGeneration(cust, "gen-1"))

        assertEquals(notSaved, withTimeout(5_000) { frames.await() }.last())
    }

    @Test
    fun `asking for the reply again writes it under its own run, with nothing left of the first`() = runBlocking {
        val prompt = Message(
            messageId = "u-1", conversationId = conv, text = "hi", client = "REACT_APP", role = "user", customerId = cust,
            systemPrompt = "", aiConfig = emptyList(), previousMessageId = null,
        )
        coEvery { conversationService.getMessage(conv, "u-1") } returns prompt
        theReplyFailsWith(IllegalStateException("the table is gone"))
        val first = turn(regenerate = "u-1")
        assertEquals(notSaved, withTimeout(5_000) { first.flow.toList() }.last())

        theReplyFailsWith(null)
        runs("run_2", answer)
        val second = turn(regenerate = "u-1")
        assertEquals("{\"t\":\"done\",\"status\":\"ok\"}\n", withTimeout(5_000) { second.flow.toList() }.last())

        assertEquals(first.responseMessageId, second.responseMessageId, "the card the person asked again on")
        for (run in listOf("run_1", "run_2")) {
            coVerify(exactly = 1) { conversationService.addPendingRun(cust, conv, entry(first.responseMessageId, run)) }
            coVerify(exactly = 1) { conversationService.removePendingRun(cust, conv, entry(first.responseMessageId, run)) }
        }
        assertFalse(orchestrator.replySaves.isLost("run_2", conv))
        coVerify(exactly = 0) { conversationService.addMessageInConversation(match { it.role == "user" }) }
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class ReplySavesTest {

    @Test
    fun `a save still going is waited for, and says how it ended`() = runTest {
        val saves = ReplySaves()
        saves.started("run_1")
        val lost = async { saves.isLost("run_1", "conv-1") }
        delay(3_000)
        assertFalse(lost.isCompleted)
        saves.ended("run_1", "conv-1", isLost = true)
        assertTrue(lost.await())
        assertTrue(saves.isLost("run_1", "conv-1"), "and to whoever asks later")
    }

    @Test
    fun `a save that takes too long counts as saved`() = runTest {
        val saves = ReplySaves()
        saves.started("run_1")
        assertFalse(saves.isLost("run_1", "conv-1"))
        assertEquals(ReplySaves.SAVE_WAIT_MS, testScheduler.currentTime)
    }

    @Test
    fun `a saved reply, an unknown run and another conversation's are not lost`() = runTest {
        val saves = ReplySaves()
        for (lost in listOf(false, true)) {
            saves.started("run_$lost")
            saves.ended("run_$lost", "conv-1", isLost = lost)
        }
        assertFalse(saves.isLost("run_false", "conv-1"))
        assertFalse(saves.isLost("run_unknown", "conv-1"))
        assertFalse(saves.isLost("run_true", "conv-2"))
        assertEquals(0, testScheduler.currentTime)
    }

    @Test
    fun `the oldest lost replies are forgotten first`() = runTest {
        val saves = ReplySaves()
        for (i in 0..ReplySaves.MAX_LOST) saves.ended("run_$i", "conv-1", isLost = true)
        assertFalse(saves.isLost("run_0", "conv-1"))
        assertTrue(saves.isLost("run_1", "conv-1"))
        assertTrue(saves.isLost("run_${ReplySaves.MAX_LOST}", "conv-1"))
    }
}
