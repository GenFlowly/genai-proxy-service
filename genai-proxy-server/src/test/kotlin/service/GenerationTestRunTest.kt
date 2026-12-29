package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.api.ResolvedCodingPreference
import com.genflowly.providers.MemoryContext
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.AgentTestRunRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.UsageRollupRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A test run (testRun=true, the agent editor's Try it) streams like a chat
 * turn and leaves no trace: no conversation, no user or assistant message,
 * no title job, no instruction usage, no pending run, no memory-usage log.
 */
class GenerationTestRunTest {

    private val cust = "CU1"
    private val agent = "GR1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val instructionService = mockk<InstructionService>(relaxed = true)
    private val conversationManagement = mockk<ConversationManagementService>(relaxed = true)
    private val credentialsService = mockk<CustomerCredentialsService>()
    private val runsClient = mockk<RunsClient>()
    private val memoryService = mockk<MemoryService>()
    private val graphRepository = mockk<GraphRepository>()
    private val usageRollup = mockk<UsageRollupRepository>(relaxed = true)

    private val orchestrator = GenerationOrchestrator(
        credentialsService,
        instructionService,
        conversationService,
        mockk<RetrievalServerClient>(),
        mockk(relaxed = true),          // requestValidator
        mockk(relaxed = true),          // modelCatalogService
        memoryService,
        mockk(relaxed = true),          // costCalculationService
        graphRepository,
        AppScope(),
        runsClient,
        conversationManagement,
        entitlementServiceWith(),
        usageRollupRepository = usageRollup,
    )

    private val runIds = mutableListOf<String?>()
    private val memoryContext = mutableListOf<MemoryContext?>()
    private val testRunFlags = mutableListOf<Boolean>()

    init {
        coEvery { memoryService.getMemorySettings(cust) } returns
            MemorySettings(learnFromChats = true, learnFromNotes = true, useInReplies = true)
        coEvery { credentialsService.hasCustomerApiKey(any(), cust) } returns true
        coEvery { graphRepository.recordAgentUse(any(), any(), any()) } returns Unit
        coEvery { graphRepository.getCustomerGraph(agent) } returns mapOf(
            "graphId" to AttributeValue.builder().s(agent).build(),
            "customerId" to AttributeValue.builder().s(cust).build(),
        )
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = agent, thinkingLevel = any(), runId = captureNullable(runIds),
                memoryContext = captureNullable(memoryContext),
                entitlements = any(),
                turnId = any(), testRun = capture(testRunFlags)
            )
        } answers { runIds.last() ?: "run_plain" }
        every { runsClient.streamRun(any(), any(), any()) } answers {
            flowOf(
                StreamChunk.RunStarted(secondArg(), 0, null),
                StreamChunk.Activity("""{"v":2,"type":"turn.start","at":0}"""),
                StreamChunk.Content("Hello"),
                StreamChunk.Content(" there"),
                StreamChunk.Usage(inputTokens = 120, outputTokens = 30, totalTokens = 150, tokensReadFromCache = 0),
            )
        }
    }

    private fun orchestratorWith(codingPreferences: CodingPreferenceService) = GenerationOrchestrator(
        credentialsService, instructionService, conversationService, mockk<RetrievalServerClient>(),
        mockk(relaxed = true), mockk(relaxed = true), memoryService, mockk(relaxed = true), graphRepository,
        AppScope(), runsClient, conversationManagement, entitlementServiceWith(),
        usageRollupRepository = usageRollup, codingPreferences = codingPreferences,
    )

    @Test
    fun `a Try it run from the Mac app carries the agent's coding preference`() = runTest {
        val preferences = mockk<CodingPreferenceService>()
        val resolved = ResolvedCodingPreference("edit", "agent", agentId = agent)
        coEvery { preferences.resolve(cust, any(), agent, true) } returns resolved
        val sent = mutableListOf<ResolvedCodingPreference?>()
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = agent, thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any(), graphSnapshot = any(),
                runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", codingPreference = captureNullable(sent),
            )
        } returns "run_mac"

        orchestratorWith(preferences).processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust,
            agentId = agent, testRun = true, runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        ).flow.toList()

        assertEquals(listOf<ResolvedCodingPreference?>(resolved), sent)
    }

    @Test
    fun `a failed preference lookup still starts the run, and the Mac app asks`() = runTest {
        val preferences = mockk<CodingPreferenceService>()
        coEvery { preferences.resolve(any(), any(), any(), any()) } throws RuntimeException("Requested resource not found")
        val sent = mutableListOf<ResolvedCodingPreference?>()
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = agent, thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any(), graphSnapshot = any(),
                runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", codingPreference = captureNullable(sent),
            )
        } returns "run_mac"

        orchestratorWith(preferences).processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust,
            agentId = agent, testRun = true, runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        ).flow.toList()

        assertEquals(listOf<ResolvedCodingPreference?>(ResolvedCodingPreference(null, "none", agentId = agent)), sent)
    }

    @Test
    fun `a run from a browser looks up no coding preference`() = runTest {
        val preferences = mockk<CodingPreferenceService>()

        orchestratorWith(preferences).processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, testRun = true,
        ).flow.toList()

        coVerify(exactly = 0) { preferences.resolve(any(), any(), any(), any()) }
    }

    private suspend fun testRun(prompt: String = "hi") =
        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", prompt, null, null, "REACT_APP", cust,
            agentId = agent, testRun = true,
        )

    @Test
    fun `a test run streams text and activity like a turn`() = runTest {
        val frames = testRun().flow.toList().joinToString("")

        assertTrue(frames.contains("{\"t\":\"ac\",\"v\":{\"v\":2,\"type\":\"turn.start\",\"at\":0}"), frames)
        assertTrue(frames.contains("{\"t\":\"c\",\"v\":\"Hello\""), frames)
        assertTrue(frames.contains("{\"t\":\"c\",\"v\":\" there\""), frames)
        assertTrue(frames.contains("{\"t\":\"done\",\"status\":\"ok\""), frames)
    }

    @Test
    fun `a test run writes no conversation, message, title, instruction or agent use, or pending run`() = runTest {
        val result = testRun()
        result.flow.toList()

        assertEquals("", result.conversationId)
        coVerify(exactly = 0) { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
        coVerify(exactly = 0) { conversationService.addPendingRun(any(), any(), any()) }
        coVerify(exactly = 0) { conversationService.removePendingRun(any(), any(), any()) }
        coVerify(exactly = 0) { conversationManagement.launchTitleGenerationAsync(any(), any(), any(), any()) }
        coVerify(exactly = 0) { instructionService.trackInstructionUsage(any(), any(), any()) }
        coVerify(exactly = 0) { graphRepository.recordAgentUse(any(), any(), any()) }
    }

    @Test
    fun `a test run counts its tokens and cost in usage, a chat turn only through its saved reply`() = runTest {
        val counted = slot<Message>()
        coEvery { usageRollup.incrementLlmUsage(capture(counted)) } returns Unit

        testRun().flow.toList()

        coVerify(exactly = 1) { usageRollup.incrementLlmUsage(any()) }
        assertEquals(cust, counted.captured.customerId)
        assertEquals(listOf(aiConfig.single()), counted.captured.aiConfig)
        assertEquals(120 to 30, counted.captured.inputTokens to counted.captured.outputTokens)

        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"
        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent,
        ).flow.toList()
        coVerify(exactly = 1) { usageRollup.incrementLlmUsage(any()) }
    }

    @Test
    fun `a helper on another vendor reaches usage as its own share, at its own rates`() = runTest {
        val catalog = mockk<ModelCatalogService>().also { c ->
            coEvery { c.getCatalogEntry(AIVendor.OPENAI, "gpt-5.4-nano") } returns
                com.genflowly.models.ModelCatalogEntry("gpt-5.4-nano", null, null, inputCostPerMTok = 1.0, outputCostPerMTok = 2.0)
            coEvery { c.getCatalogEntry(AIVendor.of("xai"), "grok-4.3") } returns
                com.genflowly.models.ModelCatalogEntry("grok-4.3", null, null, inputCostPerMTok = 10.0, outputCostPerMTok = 20.0)
        }
        every { runsClient.streamRun(any(), any(), any()) } answers {
            flowOf(
                StreamChunk.RunStarted(secondArg(), 0, null),
                StreamChunk.Content("Hello"),
                StreamChunk.Usage(
                    inputTokens = 3_000_000, outputTokens = 1_000_000, totalTokens = 4_000_000, tokensReadFromCache = 0,
                    byModel = listOf(com.genflowly.models.retrieval.ModelUsage("xai", "grok-4.3", 1_000_000, 500_000)),
                ),
            )
        }
        val counted = slot<Message>()
        coEvery { usageRollup.incrementLlmUsage(capture(counted)) } returns Unit
        val priced = GenerationOrchestrator(
            credentialsService, instructionService, conversationService, mockk<RetrievalServerClient>(),
            mockk(relaxed = true), mockk(relaxed = true), memoryService, CostCalculationService(catalog), graphRepository,
            AppScope(), runsClient, conversationManagement, entitlementServiceWith(), usageRollupRepository = usageRollup,
        )

        priced.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, testRun = true)
            .flow.toList()

        // Own: 2M in × $1 + 0.5M out × $2 = $3; the helper: 1M × $10 + 0.5M × $20 = $20.
        assertEquals(23.0, counted.captured.costUsd)
        assertEquals(
            listOf(
                com.genflowly.models.ModelShare(AIVendor.OPENAI, "gpt-5.4-nano", 2_000_000, 500_000, costUsd = 3.0),
                com.genflowly.models.ModelShare(AIVendor.of("xai"), "grok-4.3", 1_000_000, 500_000, costUsd = 20.0),
            ),
            counted.captured.usageByModel,
        )
    }

    @Test
    fun `the durable run is named after the customer and carries no memory-usage context`() = runTest {
        testRun().flow.toList()

        val id = runIds.single()!!
        assertTrue(id.startsWith("test_${cust}_"), id)
        assertTrue(TestRuns.belongsTo(id, cust))
        assertNull(memoryContext.single())
        assertEquals(listOf(true), testRunFlags)
    }

    @Test
    fun `two test runs get different run and reply ids`() = runTest {
        val a = testRun()
        a.flow.toList()
        val b = testRun()
        b.flow.toList()

        assertEquals(2, runIds.toSet().size)
        assertTrue(a.responseMessageId != b.responseMessageId)
    }

    @Test
    fun `a test run needs an agent and can't continue a conversation`() = runTest {
        val noAgent = assertFailsWith<InvalidInputException> {
            orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, testRun = true)
        }
        assertEquals("testRun needs an agentId.", noAgent.message)
        assertEquals(GenerationMessage.GENERATION_TEST_RUN_NEEDS_AGENT, noAgent.serverMessage)

        for ((conversation, selected, regenerate) in listOf(
            Triple("CONV1", null, null), Triple(null, "MSG1", null), Triple(null, null, "MSG1"),
        )) {
            val e = assertFailsWith<InvalidInputException> {
                orchestrator.processTextGenerateStreamRequest(
                    aiConfig, "", "", "hi", conversation, selected, "REACT_APP", cust,
                    agentId = agent, regenerateMessageId = regenerate, testRun = true,
                )
            }
            assertEquals("A test run can't continue a conversation.", e.message)
            assertEquals(GenerationMessage.GENERATION_TEST_RUN_IN_CONVERSATION, e.serverMessage)
        }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
    }

    @Test
    fun `a normal turn still writes its conversation and messages`() = runTest {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"

        val result = orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent,
        )
        result.flow.toList()

        assertEquals("conv-1", result.conversationId)
        assertNull(runIds.single())
        assertEquals(listOf(false), testRunFlags)
        assertEquals("conv-1", memoryContext.single()?.conversation_id)
        coVerify(exactly = 2) { conversationService.addMessageInConversation(any()) }
        coVerify(exactly = 1) { conversationService.addPendingRun(cust, "conv-1", any()) }
        coVerify(exactly = 1) { conversationManagement.launchTitleGenerationAsync("conv-1", cust, "hi", any()) }
    }

    @Test
    fun `a turn's pending run records whether a Mac started it, which a developer key may then not answer`() = runTest {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"
        val pending = mutableListOf<com.genflowly.repository.PendingRun>()
        coEvery { conversationService.addPendingRun(cust, "conv-1", capture(pending)) } returns true
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = agent, thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any(), graphSnapshot = any(),
                runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", codingPreference = any(),
            )
        } returns "run_mac"

        orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent).flow.toList()
        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        ).flow.toList()

        assertEquals(listOf(false, true), pending.map { it.onMac })
    }

    @Test
    fun `a chat turn counts once on its agent for its customer, a test run never`() = runTest {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"

        orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent)
            .flow.toList()
        testRun().flow.toList()

        coVerify(timeout = 5_000, exactly = 1) { graphRepository.recordAgentUse(cust, agent, any()) }
        val before = java.time.Instant.now().minusSeconds(60)
        coVerify { graphRepository.recordAgentUse(cust, agent, match { it.isAfter(before) }) }
    }

    @Test
    fun `a turn that runs no agent counts on none`() = runTest {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"

        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, agentic = false,
        ).flow.toList()

        kotlinx.coroutines.delay(200)
        coVerify(exactly = 0) { graphRepository.recordAgentUse(any(), any(), any()) }
    }

    @Test
    fun `a test run whose version can't be read fails, and is kept as no other version's`() = runTest {
        val store = mockk<AgentTestRunRepository>(relaxed = true)
        val drafts = mockk<EntityVersionRepository>()
        val tested = GenerationOrchestrator(
            credentialsService, instructionService, conversationService, mockk<RetrievalServerClient>(),
            mockk(relaxed = true), mockk(relaxed = true), memoryService, mockk(relaxed = true), graphRepository,
            AppScope(), runsClient, conversationManagement, entitlementServiceWith(),
            usageRollupRepository = usageRollup, entityVersions = drafts, testRunStore = store,
        )
        suspend fun run() = tested.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, testRun = true).flow.toList()
        val busy = RuntimeException("busy")

        coEvery { drafts.getDraft(any(), any(), any(), any()) } throws busy
        assertTrue(run().last().contains("\"error\""))
        // The request itself reads the agent first; only the read for its version fails.
        coEvery { drafts.getDraft(any(), any(), any(), any()) } answers { coEvery { graphRepository.getCustomerGraph(agent) } throws busy; null }
        assertTrue(run().last().contains("\"error\""))

        coVerify(exactly = 0) { store.save(any(), any()) }
        assertTrue(runIds.isEmpty())
    }
}
