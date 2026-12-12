package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test

/**
 * A comparison run's stats are recorded once its reply is saved, under the
 * agent it ran; a test run (Try it) never records any.
 */
class ProviderStatsRecordingTest {

    private val cust = "CU1"
    private val agent = "GR1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))
    private val events: List<String> = (Json.parseToJsonElement(
        javaClass.getResource("/activity/claim-comparison-audit.json")!!.readText()
    ) as JsonArray).map { it.toString() }

    private val credentialsService = mockk<CustomerCredentialsService>()
    private val runsClient = mockk<RunsClient>()
    private val memoryService = mockk<MemoryService>()
    private val graphRepository = mockk<GraphRepository>()
    private val stats = mockk<ProviderStatsService>(relaxed = true)

    private val orchestrator = GenerationOrchestrator(
        credentialsService,
        mockk(relaxed = true),          // instructionService
        mockk(relaxed = true),          // conversationService
        mockk<RetrievalServerClient>(),
        mockk(relaxed = true),          // requestValidator
        mockk(relaxed = true),          // modelCatalogService
        memoryService,
        mockk(relaxed = true),          // costCalculationService
        graphRepository,
        AppScope(),
        runsClient,
        mockk(relaxed = true),          // conversationManagementService
        entitlementServiceWith(),
        stats,
    )

    init {
        coEvery { memoryService.getMemorySettings(cust) } returns
            MemorySettings(learnFromChats = true, learnFromNotes = true, useInReplies = true)
        coEvery { credentialsService.getCustomerApiKeyForVendor(any(), cust) } returns "api-key"
        coEvery { graphRepository.recordAgentUse(any(), any()) } returns Unit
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
                graphId = agent, thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any()
            )
        } answers { "run_compare" }
        every { runsClient.streamRun(any(), any()) } answers {
            flowOf(StreamChunk.RunStarted(firstArg(), 0, null), *events.map { StreamChunk.Activity(it) }.toTypedArray(),
                StreamChunk.Content("The report."))
        }
    }

    @Test
    fun `a saved comparison run records its stats under the agent`() = runTest {
        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "How tall is the Eiffel Tower?", null, null, "REACT_APP", cust, agentId = agent,
        ).flow.toList()

        coVerify(timeout = 5_000) { stats.recordRun(cust, agent, "run_compare", events, any()) }
    }

    @Test
    fun `a test run leaves the stats unchanged`() = runTest {
        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "How tall is the Eiffel Tower?", null, null, "REACT_APP", cust,
            agentId = agent, testRun = true,
        ).flow.toList()

        Thread.sleep(300)
        coVerify(exactly = 0) { stats.recordRun(any(), any(), any(), any(), any()) }
    }
}
