package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.api.SavedTestRunDetail
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.retrieval.parseRetrievalEvent
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.ActivityDetailRepository
import com.genflowly.repository.AgentTestRunRepository
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A turn's `step.detail` events (each llm step's full texts) never reach a
 * client or the activity log: they are gathered into one record, kept beside
 * a saved reply for its author, or in a test run's record. A `step.text`
 * (a running step's text so far) reaches the live client and nothing keeps it.
 */
class GenerationActivityDetailTest {

    private val cust = "CU1"
    private val agent = "GR1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val credentialsService = mockk<CustomerCredentialsService>()
    private val runsClient = mockk<RunsClient>()
    private val memoryService = mockk<MemoryService>()
    private val graphRepository = mockk<GraphRepository>(relaxed = true)
    private val details = mockk<ActivityDetailRepository>(relaxed = true)
    private val testRuns = mockk<AgentTestRunRepository>(relaxed = true)

    private val orchestrator = GenerationOrchestrator(
        credentialsService,
        mockk(relaxed = true),          // instructionService
        conversationService,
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
        usageRollupRepository = mockk(relaxed = true),
        testRunStore = testRuns,
        activityDetails = details,
    )

    private val stepStart = """{"v":2,"at":10,"type":"step.start","id":"N:1","kind":"llm","node":"N","name":"Agent"}"""
    private val firstDetail = """{"v":2,"at":900,"type":"step.detail","id":"N:1","system":"You are kind.","prompt":"Q?","response":"round 1"}"""
    private val laterDetail = """{"v":2,"at":1500,"type":"step.detail","id":"N:1","response":"${"r".repeat(10)}","response_chars":250000}"""
    private val otherDetail = """{"v":2,"at":1600,"type":"step.detail","id":"M:1","prompt":"Check it"}"""
    private val stepText = """{"v":2,"at":500,"type":"step.text","id":"N:1","text":"Thinking about","chars":14}"""

    /** The retrieval-server events, parsed as the runs client parses them. */
    private fun events(vararg activity: String): List<StreamChunk> =
        activity.map { parseRetrievalEvent(Json.parseToJsonElement("""{"activity":$it}""").jsonObject)!! }

    private var stream: () -> Flow<StreamChunk> = {
        flowOf(
            StreamChunk.RunStarted("run_1", 0, null),
            *events(stepStart, stepText, firstDetail, laterDetail, otherDetail).toTypedArray(),
            StreamChunk.Content("Hello"),
        )
    }

    init {
        coEvery { memoryService.getMemorySettings(cust) } returns
            MemorySettings(learnFromChats = true, learnFromNotes = true, useInReplies = true)
        coEvery { credentialsService.hasCustomerApiKey(any(), cust) } returns true
        coEvery { graphRepository.getCustomerGraph(agent) } returns mapOf(
            "graphId" to AttributeValue.builder().s(agent).build(),
            "customerId" to AttributeValue.builder().s(cust).build(),
        )
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "conv-1"
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = agent, thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any(), graphSnapshot = any(),
            )
        } returns "run_1"
        every { runsClient.streamRun(any(), any(), any()) } answers { stream() }
    }

    private suspend fun chatTurn() =
        orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent)

    private val expectedSteps = Json.parseToJsonElement(
        """{"N:1":{"system":"You are kind.","prompt":"Q?","response":"${"r".repeat(10)}","response_chars":250000},"M:1":{"prompt":"Check it"}}"""
    ).jsonObject

    private fun savedReply(): Message {
        val saved = mutableListOf<Message>()
        coVerify { conversationService.addMessageInConversation(capture(saved)) }
        return saved.single { it.role == "assistant" }
    }

    @Test
    fun `a chat turn relays the running text, never the details, and keeps neither in its log`() = runTest {
        val frames = chatTurn().flow.toList().joinToString("")

        assertTrue(frames.contains("\"type\":\"step.text\""), frames)
        assertFalse(frames.contains("step.detail") || frames.contains("You are kind."), frames)
        val log = savedReply().activityJson!!
        assertTrue(log.contains("\"type\":\"step.start\""), log)
        assertFalse(log.contains("step.text") || log.contains("step.detail"), log)
    }

    @Test
    fun `a saved reply's details are stored as one record under its author, a later detail merging over the earlier`() = runTest {
        val record = slot<JsonObject>()
        coEvery { details.save(any(), any(), any(), capture(record)) } returns true

        val result = chatTurn()
        result.flow.toList()

        coVerify(exactly = 1) { details.save(cust, "conv-1", result.responseMessageId, any()) }
        assertEquals("1", record.captured["v"].toString())
        assertEquals(expectedSteps, record.captured["steps"])
    }

    @Test
    fun `a reply its conversation's deletion refused leaves no record, and its turn ends as usual`() = runTest {
        coEvery { conversationService.addMessageInConversation(match { it.role == "assistant" }) } throws ConversationRefusedException.deleted()

        val frames = chatTurn().flow.toList().joinToString("")

        assertTrue(frames.contains("{\"t\":\"done\",\"status\":\"ok\""), frames)
        coVerify(exactly = 1) { conversationService.addMessageInConversation(match { it.role == "assistant" }) }
        coVerify(exactly = 0) { details.save(any(), any(), any(), any()) }
        coVerify { conversationService.removePendingRun(cust, "conv-1", any()) }
    }

    @Test
    fun `a turn without details stores no record`() = runTest {
        stream = { flowOf(StreamChunk.RunStarted("run_1", 0, null), *events(stepStart).toTypedArray(), StreamChunk.Content("Hi")) }

        chatTurn().flow.toList()

        coVerify(exactly = 0) { details.save(any(), any(), any(), any()) }
    }

    @Test
    fun `a failure to store the record never fails the turn`() = runTest {
        coEvery { details.save(any(), any(), any(), any()) } throws IllegalStateException("S3 down")

        val frames = chatTurn().flow.toList().joinToString("")

        assertTrue(frames.contains("{\"t\":\"done\",\"status\":\"ok\""), frames)
        assertEquals("Hello", savedReply().text)
    }

    @Test
    fun `details of an attempt a durable restart abandoned are dropped`() = runTest {
        stream = {
            flowOf(
                StreamChunk.RunStarted("run_1", 0, null),
                *events(otherDetail).toTypedArray(),
                StreamChunk.RunRestarted,
                *events(firstDetail).toTypedArray(),
                StreamChunk.Content("Hello"),
            )
        }
        val record = slot<JsonObject>()
        coEvery { details.save(any(), any(), any(), capture(record)) } returns true

        chatTurn().flow.toList()

        assertEquals(setOf("N:1"), (record.captured["steps"] as JsonObject).keys)
    }

    @Test
    fun `a test run keeps the details in its record and the running text nowhere`() = runTest {
        val saved = slot<SavedTestRunDetail>()
        coEvery { testRuns.save(cust, capture(saved)) } returns Unit

        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, testRun = true,
        ).flow.toList()

        assertEquals(expectedSteps, saved.captured.details)
        val activity = saved.captured.activity.joinToString()
        assertTrue(activity.contains("step.start"), activity)
        assertFalse(activity.contains("step.text") || activity.contains("step.detail"), activity)
        coVerify(exactly = 0) { details.save(any(), any(), any(), any()) }
    }

    @Test
    fun `a test run without details saves none`() = runTest {
        stream = { flowOf(StreamChunk.RunStarted("run_1", 0, null), StreamChunk.Content("Hi")) }
        val saved = slot<SavedTestRunDetail>()
        coEvery { testRuns.save(cust, capture(saved)) } returns Unit

        orchestrator.processTextGenerateStreamRequest(
            aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent, testRun = true,
        ).flow.toList()

        assertNull(saved.captured.details)
    }
}
