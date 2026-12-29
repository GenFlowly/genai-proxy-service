package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.EngineAnswerLostException
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import io.mockk.Called
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A run that fails is saved with its error, even with no text, so reopening the
 * chat still says what happened (UA-145) — before, a failed turn with no text
 * was dropped and the apps showed "No responses were generated".
 */
class GenerationFailedTest {

    private val cust = "cust-1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))
    private val codingStart = """{"v":2,"at":100,"type":"step.start","id":"code:1","kind":"coding","node":"code","name":"Fix the build"}"""
    private val codingFailed = """{"v":2,"at":4100,"type":"step.end","id":"code:1","status":"error","error":"The coding agent was stopped on the Mac.","error_code":"CODING_AGENT_STOPPED"}"""
    private val stopped = StreamChunk.Error(
        message = "The coding agent was stopped on the Mac.",
        errorType = "coding_agent",
        code = "CODING_AGENT_STOPPED",
    )

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val retrievalService = mockk<RetrievalServerClient>(relaxed = true)

    private val orchestrator = GenerationOrchestrator(
        // The customer holds a key for every vendor; it is never read here (UA-508).
        mockk<CustomerCredentialsService>(relaxed = true) { coEvery { hasCustomerApiKey(any(), any()) } returns true },
        mockk(relaxed = true),          // instructionService
        conversationService,
        retrievalService,
        mockk(relaxed = true),          // requestValidator
        mockk(relaxed = true),          // modelCatalogService
        mockk(relaxed = true),          // memoryService
        mockk(relaxed = true),          // costCalculationService
        mockk(relaxed = true),          // graphRepository
        AppScope(),
        runsClient,
        mockk(relaxed = true),          // conversationManagementService
        entitlementServiceWith()
    )

    init {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"
        coEvery { conversationService.findActiveTurnUserMessage(any(), any(), any(), any(), any()) } returns null
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(),
                memoryContext = any(),
                entitlements = any(),
                turnId = any(), testRun = any()
            )
        } returns "run_1"
    }

    private fun generate(stream: Flow<StreamChunk>): Pair<Message, List<String>> = runBlocking {
        every { runsClient.streamRun(any(), "run_1", any()) } returns stream
        val result = orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", "conv-1", null, "REACT_APP", cust
        )
        val frames = withTimeout(5_000) { result.flow.toList() }
        val saved = mutableListOf<Message>()
        coVerify { conversationService.addMessageInConversation(capture(saved)) }
        saved.single { it.role == "assistant" } to frames
    }

    @Test
    fun `a run that fails in a step with no text is saved with its error and its activity log`() {
        val (reply, frames) = generate(flowOf(
            StreamChunk.Activity(codingStart),
            StreamChunk.Activity(codingFailed),
            stopped,
        ))

        assertEquals("", reply.text)
        assertEquals(
            """{"error":"The coding agent was stopped on the Mac.","code":"CODING_AGENT_STOPPED"}""",
            reply.errorJson,
        )
        assertEquals("[$codingStart,$codingFailed]", reply.activityJson)
        assertTrue(frames.any { it.contains("CODING_AGENT_STOPPED") }, "the live stream still carries it: $frames")
    }

    @Test
    fun `a reply that fails after some text keeps both`() {
        val (reply, _) = generate(flowOf(
            StreamChunk.Content("Half an answ"),
            StreamChunk.Error("Your OpenAI key was rejected.", "auth_error", "PROVIDER_KEY_REJECTED", mapOf("vendor" to "OpenAI"), "401 invalid_api_key"),
        ))

        assertEquals("Half an answ", reply.text)
        assertEquals(
            """{"error":"Your OpenAI key was rejected.","code":"PROVIDER_KEY_REJECTED","params":{"vendor":"OpenAI"},"detail":"401 invalid_api_key"}""",
            reply.errorJson,
        )
    }

    @Test
    fun `a turn whose run may have started isn't generated a second time`() = runBlocking {
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(), entitlements = any(),
                turnId = any(), testRun = any()
            )
        } throws EngineAnswerLostException(null, null)
        val frames = withTimeout(5_000) {
            orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", "conv-1", null, "REACT_APP", cust).flow.toList()
        }
        assertTrue(frames.last().contains("TURN_CONNECTION_LOST"), frames.toString())
        verify { retrievalService wasNot Called }
    }

    @Test
    fun `a run that ends well saves no error`() {
        val (reply, _) = generate(flowOf(StreamChunk.Content("All done"), StreamChunk.StopReason("stop")))

        assertEquals("All done", reply.text)
        assertNull(reply.errorJson)
    }

    @Test
    fun `an error the run took back when it restarted is not saved`() {
        val (reply, _) = generate(flowOf(
            stopped,
            StreamChunk.RunRestarted,
            StreamChunk.Content("Recovered"),
            StreamChunk.StopReason("stop"),
        ))

        assertEquals("Recovered", reply.text)
        assertNull(reply.errorJson)
    }
}
