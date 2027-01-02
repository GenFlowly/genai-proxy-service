package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.di.AppScope
import com.genflowly.models.ContextSettings
import com.genflowly.models.ModelCatalogEntry
import com.genflowly.models.retrieval.ConversationMessage
import com.genflowly.models.retrieval.RetrievalResult
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flow

/** Turns over real conversations: the engine is a mock that answers once [engine] returns, by default after [runMs], and keeps nothing; [sent] hears of each thread it gets. A streamed turn streams [streamed]. Without [snapshots] a thread is always sent whole. */
fun orchestratorOver(
    service: ConversationService, conversations: ConversationRepository, reads: ConversationReads, runMs: Long, snapshots: Boolean = true,
    instructions: InstructionService = mockk(relaxed = true),
    streamed: List<StreamChunk> = emptyList(),
    engine: suspend () -> Unit = { delay(runMs) },
    sent: (List<ConversationMessage>) -> Unit = {},
): GenerationOrchestrator {
    fun threadIn(args: List<Any?>) = args.filterIsInstance<List<*>>().firstOrNull { it.firstOrNull() is ConversationMessage }.orEmpty().filterIsInstance<ConversationMessage>()
    val profiles = mockk<CustomerProfileRepository> { coEvery { getContextSettings(any()) } returns ContextSettings() }
    val retrieval = mockk<RetrievalServerClient>()
    coEvery {
        retrieval.retrieveAndGenerate(
            any(), any(), any(), any(), any(), any(), conversationHistory = any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
            any(), memoryContext = any(), entitlements = any(), platformKeyId = any(), contextWindow = any()
        )
    } coAnswers { sent(threadIn(args)); engine(); RetrievalResult("An answer.", 1, 2, 3, null) }
    every {
        retrieval.retrieveAndGenerateStream(
            any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
            any(), any(), any(), any(), any()
        )
    } answers { sent(threadIn(args)); flow { engine(); streamed.forEach { emit(it) } } }
    val runs = mockk<RunsClient>()
    coEvery {
        runs.startRun(
            customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(), llmMaxTokens = any(),
            conversationHistory = any(), systemPrompt = any(), agentic = any(), queryImages = any(), queryFiles = any(), tools = any(),
            toolChoice = any(), toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(), graphId = any(),
            thinkingLevel = any(), runId = any(), memoryContext = any(), entitlements = any(), turnId = any(), testRun = any(), contextWindow = any()
        )
    } coAnswers { sent(threadIn(args)); "run" }
    // The mock keeps what it was called with, whole threads: dropped once the run is on.
    every { runs.streamRun(any(), any(), any()) } answers { clearMocks(runs, answers = false, childMocks = false); flow { engine(); streamed.forEach { emit(it) } } }
    val catalog = mockk<ModelCatalogService> {
        coEvery { getCatalogEntry(any(), any()) } returns ModelCatalogEntry("model", 32_000, 1_000_000)
        coEvery { resolveMaxTokens(any(), any(), any(), any()) } returns 4_000
    }
    return GenerationOrchestrator(
        mockk { coEvery { hasCustomerApiKey(any(), any()) } returns true }, instructions, service, retrieval, GenerationRequestValidator(mockk()), catalog,
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), AppScope(), runs, mockk(relaxed = true), entitlementServiceWith(),
        contextSnapshots = ContextSnapshotService(
            mockk(relaxed = true) { coEvery { get(any(), any()) } returns null; coEvery { claimPending(any(), any(), any(), any()) } returns false },
            conversations, profiles, mockk(), mockk(), mockk(), AppScope(),
        ).takeIf { snapshots },
        reads = reads,
    )
}
