package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Message
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.retrieval.parseRetrievalEvent
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The files a reply made are saved on it once each. A Tools step's file
 * streams when the step ends, and a durable run's last event sends the turn's
 * whole list again (after a recovery, it is the only place the files made
 * before it arrive), so the same file can come twice.
 */
class GenerationArtifactsTest {

    private val cust = "CU1"
    private val agent = "GR1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val credentialsService = mockk<CustomerCredentialsService>()
    private val runsClient = mockk<RunsClient>()
    private val memoryService = mockk<MemoryService>()
    private val graphRepository = mockk<GraphRepository>(relaxed = true)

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
        testRunStore = mockk(relaxed = true),
        activityDetails = mockk(relaxed = true),
    )

    private fun artifact(id: String, name: String) =
        """{"artifact_id":"$id","key":"artifacts/$cust/$id.pdf","media_type":"application/pdf","filename":"$name","size_bytes":2048}"""

    private val pdf = artifact("3d4fa381-f76b-44cb-b3ea-864585687cfd", "why-the-sky-is-blue.pdf")
    private val notes = artifact("9b1e0c42-5a7d-4f13-8e2a-0c6d1f3b7a90", "notes.pdf")

    /** A retrieval-server event, parsed as the runs client parses it. */
    private fun event(json: String): StreamChunk = parseRetrievalEvent(Json.parseToJsonElement(json).jsonObject)!!

    /** The run's terminal event (runs.agent_run's summary) with the turn's whole file list. */
    private fun terminal(vararg files: String) = event(
        """{"status":"completed","run_id":"run_1","customer_id":"$cust","generated_response":"Here it is.",""" +
            """"tool_calls":null,"generated_artifacts":[${files.joinToString(",")}],""" +
            """"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2},"error":null,"error_type":null}"""
    )

    private var stream: () -> Flow<StreamChunk> = { flowOf() }

    init {
        coEvery { memoryService.getMemorySettings(cust) } returns
            MemorySettings(learnFromChats = true, learnFromNotes = true, useInReplies = true)
        coEvery { credentialsService.getCustomerApiKeyForVendor(any(), cust) } returns "api-key"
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
        every { runsClient.streamRun(any(), any()) } answers { stream() }
    }

    private suspend fun savedFiles(): List<AttachmentRef> {
        orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agent)
            .flow.toList()
        val saved = mutableListOf<Message>()
        coVerify { conversationService.addMessageInConversation(capture(saved)) }
        return saved.single { it.role == "assistant" }.attachments
    }

    @Test
    fun `a file that streams and comes again in the run's last event is saved once`() = runTest {
        stream = {
            flowOf(
                StreamChunk.RunStarted("run_1", 0, null),
                event("""{"generated_artifacts":[$pdf]}"""),
                StreamChunk.Content("Here it is."),
                terminal(pdf),
            )
        }

        val files = savedFiles()

        assertEquals(listOf("3d4fa381-f76b-44cb-b3ea-864585687cfd"), files.map { it.attachmentId })
        assertEquals("why-the-sky-is-blue.pdf", files.single().filename)
    }

    @Test
    fun `every distinct file is kept, the last event adding only those that never streamed`() = runTest {
        stream = {
            flowOf(
                StreamChunk.RunStarted("run_1", 0, null),
                event("""{"generated_artifacts":[$pdf]}"""),
                StreamChunk.Content("Here they are."),
                terminal(pdf, notes),
            )
        }

        assertEquals(listOf("why-the-sky-is-blue.pdf", "notes.pdf"), savedFiles().map { it.filename })
    }

    @Test
    fun `after a recovery the last event brings back the files the first attempt streamed`() = runTest {
        stream = {
            flowOf(
                StreamChunk.RunStarted("run_1", 0, null),
                event("""{"generated_artifacts":[$pdf]}"""),
                StreamChunk.RunRestarted,
                StreamChunk.Content("Here it is."),
                terminal(pdf),
            )
        }

        assertEquals(listOf("why-the-sky-is-blue.pdf"), savedFiles().map { it.filename })
    }
}
