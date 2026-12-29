package com.genflowly.service

import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.retrieval.ConversationMessage
import com.genflowly.models.retrieval.RetrievalResult
import com.genflowly.providers.ContextWindowPayload
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.TurnIds
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import io.mockk.verify
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlin.time.Duration.Companion.milliseconds
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Each turn's thread comes from the context window: the history the model
 * sees (a pinned snapshot opening the first verbatim user turn) and what
 * the retrieval server is told of it, on the batch and the stream path. A
 * message larger than the model's whole budget is refused with a code
 * before anything is saved; without a catalog window, nothing changes.
 */
class GenerationContextWindowTest {

    private val cust = "cust-1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val credentialsService = mockk<CustomerCredentialsService>()
    private val retrievalService = mockk<RetrievalServerClient>()
    private val runsClient = mockk<RunsClient>()
    private val catalog = mockk<ModelCatalogService>()
    private val snapshots = mockk<ContextSnapshotService>(relaxed = true)

    private val reads = ConversationReads(ConversationLimits(threadBudgetBytes = 2_000_000, wait = 50.milliseconds))

    private val orchestrator = GenerationOrchestrator(
        credentialsService,
        mockk(relaxed = true),          // instructionService
        conversationService,
        retrievalService,
        mockk(relaxed = true),          // requestValidator
        catalog,
        mockk(relaxed = true),          // memoryService
        mockk(relaxed = true),          // costCalculationService
        mockk(relaxed = true),          // graphRepository
        AppScope(),
        runsClient,
        mockk(relaxed = true),          // conversationManagementService
        entitlementServiceWith(),
        contextSnapshots = snapshots,
        reads = reads,
    )

    private val history = slot<List<ConversationMessage>>()
    private val context = slot<ContextWindowPayload>()
    private val threadRoom = slot<ThreadRoom>()

    private fun message(id: String, role: String, previous: String?) = Message(
        messageId = id, conversationId = "conv-1", text = "text of $id", client = "REACT_APP", role = role,
        customerId = cust, systemPrompt = "", aiConfig = aiConfig, previousMessageId = previous,
    )

    private val pinned = ContextSnapshot(
        conversationId = "conv-1", customerId = cust, replyId = "a6", userMessageId = "u6", turn = 6, basedOn = "a3",
        foldsFromTurn = 4, rebuiltAtTurn = 3, foldsSinceRebuild = 1,
        turns = (1..6).associateWith { TurnIds("u$it", "a$it") }, authors = setOf(cust),
        doc = SnapshotDoc(goal = "Plan the trip", timeline = listOf(SnapshotTimelineLine(1, 6, "planning"))), tokensEstimate = 40,
    )

    init {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"
        coEvery { conversationService.findActiveTurnUserMessage(any(), any(), any(), any(), any()) } returns null
        coEvery { conversationService.getLatestMessageId("conv-1", any()) } returns "a9"
        coEvery { credentialsService.hasCustomerApiKey(any(), cust) } returns true
        coEvery { catalog.getCatalogEntry(AIVendor.OPENAI, "gpt-5.4-nano") } returns ModelCatalogEntry("gpt-5.4-nano", 32_000, 40_000)
        coEvery { catalog.resolveMaxTokens(any(), any(), any(), any()) } returns 4_000
        coEvery { snapshots.settingsOf(cust) } returns ContextSettings(turnsPerSnapshot = 3)
        coEvery { snapshots.buildWindow("conv-1", "a9", any(), any(), capture(threadRoom), any()) } answers {
            val current = thirdArg<Message>()
            ContextWindow(
                messages = listOf(message("u7", "user", "a6"), message("a7", "assistant", "u7"), message("u8", "user", "a7"),
                    message("a8", "assistant", "u8"), message("u9", "user", "a8"), message("a9", "assistant", "u9"), current),
                pinned = pinned,
                block = SnapshotRenderer.render(pinned.doc, 6, 7),
                lastTurn = 9,
                turnsSinceSnapshot = 3,
            )
        }
        coEvery {
            retrievalService.retrieveAndGenerate(
                any(), any(), any(), any(), any(), any(), conversationHistory = capture(history), any(),
                any(), any(), any(), any(), any(), any(), any(), any(), any(),
                memoryContext = any(), entitlements = any(), platformKeyId = any(), contextWindow = capture(context)
            )
        } returns RetrievalResult("ok", 1, 2, 3, null)
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = capture(history), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(), entitlements = any(),
                turnId = any(), testRun = any(), contextWindow = capture(context)
            )
        } returns "run_1"
        every { runsClient.streamRun(any(), "run_1", any()) } returns flowOf()
    }

    private fun assertSnapshotThread() {
        assertTrue(history.captured.first().content.startsWith("<conversation_snapshot turns=\"1–6\">"))
        assertTrue(history.captured.first().content.endsWith("\n\ntext of u7"))
        assertEquals("text of a9", history.captured[history.captured.size - 2].content)
        assertEquals(listOf("a7", "a8", "a9"), context.captured.exclude_message_ids)
        assertEquals(6, context.captured.pinned_turn)
        assertEquals((1..9).map { it.toString() }.toSet(), context.captured.turns.keys)
        assertEquals("conv-1", context.captured.conversation_id)
    }

    @Test
    fun `a streamed turn sends the snapshot thread and queues the fold`() = runTest {
        val result = orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "next question", "conv-1", null, "REACT_APP", cust)
        result.flow.toList()

        assertSnapshotThread()
        // 40,000 − 4,000 out − 8,000 tools and memories − 3,000 snapshot (medium), less the system prompt.
        assertTrue(threadRoom.captured.budget!! in 24_000..25_000, "budget ${threadRoom.captured}")
        // Up to here it is sent whole: 40,000 − 8,000, less the system prompt.
        assertEquals(7_000, threadRoom.captured.largest!! - threadRoom.captured.budget!!)
        verify { snapshots.onTurnStarted(cust, "conv-1", "a9", any(), ContextSettings(turnsPerSnapshot = 3)) }
    }

    @Test
    fun `a batch turn sends the snapshot thread too`() = runTest {
        orchestrator.processTextGenerateRequest(aiConfig, "", "", "next question", "conv-1", null, "REACT_APP", cust)
        assertSnapshotThread()
    }

    @Test
    fun `a message larger than the model's budget is refused before anything is saved`() = runTest {
        val huge = "x".repeat(120_000)
        val streamed = assertFailsWith<InvalidInputException> {
            orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", huge, "conv-1", null, "REACT_APP", cust)
        }
        assertEquals(GenerationMessage.GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL, streamed.serverMessage)
        assertEquals(mapOf("model" to "gpt-5.4-nano"), streamed.params)
        val batch = assertFailsWith<InvalidInputException> {
            orchestrator.processTextGenerateRequest(aiConfig, "", "", huge, "conv-1", null, "REACT_APP", cust)
        }
        assertEquals(GenerationMessage.GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL, batch.serverMessage)
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
    }

    @Test
    fun `a turn holds its thread while it runs, and is 503 when running turns hold all there is room for (UA-799)`() = runTest {
        val running = Channel<Unit>()
        var heldWhileRunning = 0L
        every { runsClient.streamRun(any(), "run_1", any()) } returns flow { heldWhileRunning = reads.threadsInUse; running.receive() }
        val result = orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "next question", "conv-1", null, "REACT_APP", cust)
        running.send(Unit)
        result.flow.toList()
        assertTrue(heldWhileRunning > 0)
        eventually { assertEquals(0L, reads.threadsInUse) }

        val others = reads.holdThread(cust, 1_000_000)
        for (turn in listOf<suspend () -> Any>(
            { orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "next question", "conv-1", null, "REACT_APP", cust) },
            { orchestrator.processTextGenerateRequest(aiConfig, "", "", "next question", "conv-1", null, "REACT_APP", cust) },
        )) {
            val refused = assertFailsWith<ConversationRefusedException> { turn() }
            assertEquals(GeneralMessage.SERVER_BUSY, refused.serverMessage)
        }
        others.close()
        orchestrator.processTextGenerateRequest(aiConfig, "", "", "next question", "conv-1", null, "REACT_APP", cust)
        assertEquals(0L to 0L, reads.threadsInUse to reads.inUse)
    }

    private suspend fun eventually(check: () -> Unit) = withContext(Dispatchers.Default) {
        withTimeout(5_000) { while (runCatching(check).isFailure) delay(10) }
    }

    @Test
    fun `without a catalog window nothing is refused and nothing is pinned`() = runTest {
        coEvery { catalog.getCatalogEntry(AIVendor.OPENAI, "gpt-5.4-nano") } returns null
        coEvery { snapshots.buildWindow("conv-1", "a9", any(), any(), ThreadRoom.UNKNOWN, any()) } answers {
            ContextWindow(messages = listOf(message("u9", "user", null), message("a9", "assistant", "u9"), thirdArg()))
        }
        val result = orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "x".repeat(120_000), "conv-1", null, "REACT_APP", cust
        )
        result.flow.toList()

        coVerify { snapshots.buildWindow("conv-1", "a9", any(), any(), ThreadRoom.UNKNOWN, any()) }
        assertEquals("text of u9", history.captured.first().content)
        assertEquals(listOf("a9"), context.captured.exclude_message_ids)
        assertNull(context.captured.pinned_turn)
    }
}
