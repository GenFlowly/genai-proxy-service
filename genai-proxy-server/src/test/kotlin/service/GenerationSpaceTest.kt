package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Space
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs

/**
 * Every generate path (stream, non-stream, voice) resolves the turn's
 * conversation in its agent's space: a Code agent's in build, any other
 * agent's (or no agent's) in chat. The space checks themselves live in
 * ConversationService.resolveWritableConversationId (ConversationSpaceTest).
 */
class GenerationSpaceTest {

    private val cust = "CU1"
    private val aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano"))

    private val conversationService = mockk<ConversationService>()
    private val credentialsService = mockk<CustomerCredentialsService>()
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
        mockk(relaxed = true),          // runsClient
        mockk(relaxed = true),          // conversationManagementService
        entitlementServiceWith(),
    )

    private class Stop : RuntimeException("stop after the conversation is resolved")

    private val asked = mutableListOf<Space>()

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    init {
        coEvery { memoryService.getMemorySettings(cust) } returns
            MemorySettings(learnFromChats = true, learnFromNotes = true, useInReplies = true)
        coEvery { credentialsService.hasCustomerApiKey(any(), cust) } returns true
        every { conversationService.requireStorable(any(), any()) } returns Unit
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any(), any()) } answers {
            asked += arg<Space>(5)
            throw Stop()
        }
        agent("GR-code", category = "CODE")
        agent("GR-legacy-code", category = "CONVERSATION", "N1", "N2")
        agent("GR-plain", category = "CONVERSATION", "N1")
        coEvery { graphRepository.getCustomerGraphNodes(any()) } answers {
            val types = mapOf("N1" to "GENERATION", "N2" to "CODING_AGENT")
            firstArg<Collection<String>>().map { mapOf(NODE_ID_KEY to s(it), NODE_TYPE_KEY to s(types.getValue(it))) }
        }
    }

    private fun agent(id: String, category: String, vararg nodeIds: String) {
        coEvery { graphRepository.getCustomerGraph(id) } returns mapOf(
            "graphId" to s(id),
            "customerId" to s(cust),
            GRAPH_CATEGORY_KEY to s(category),
            GRAPH_NODE_IDS_KEY to AttributeValue.builder().l(nodeIds.map(::s)).build(),
        )
    }

    private val agents = listOf("GR-code", "GR-legacy-code", "GR-plain", null)
    private val expected = listOf(Space.BUILD, Space.BUILD, Space.CHAT, Space.CHAT)

    @Test
    fun `the stream path resolves the conversation in the agent's space`() = runTest {
        for (agentId in agents) {
            assertFailsWith<Stop> {
                orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = agentId)
            }
        }
        assertEquals(expected, asked)
    }

    @Test
    fun `the non-stream path resolves the conversation in the agent's space`() = runTest {
        for (agentId in agents) {
            assertFailsWith<Stop> {
                orchestrator.processTextGenerateRequest(aiConfig, "", "", "hi", "conv-1", null, "REACT_APP", cust, agentId = agentId)
            }
        }
        assertEquals(expected, asked)
    }

    @Test
    fun `a test run has no conversation, so no space`() = runTest {
        runCatching {
            orchestrator.processTextGenerateStreamRequest(aiConfig, "", "", "hi", null, null, "REACT_APP", cust, agentId = "GR-code", testRun = true)
        }
        coVerify(exactly = 0) { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any(), any()) }
    }

    // ─── Voice ────────────────────────────────────────────────────────────────

    private val voice = VoiceSessionService(
        conversationService, mockk(relaxed = true), credentialsService, mockk(relaxed = true),
        mockk(relaxed = true), Json, graphRepository
    )

    private fun init(agentId: String?, conversationId: String? = null) = buildString {
        append("""{"type":"session.init","aiConfig":{"aiVendor":"OPENAI","model":"gpt-realtime"},"client":"REACT_APP"""")
        agentId?.let { append(""","agentId":"$it"""") }
        conversationId?.let { append(""","conversationId":"$it"""") }
        append("}")
    }

    @Test
    fun `a voice session resolves its conversation in the agent's space`() = runTest {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any(), any()) } answers {
            asked += arg<Space>(5)
            "conv-1"
        }
        coEvery { conversationService.getLatestMessageId("conv-1", any()) } returns null
        coEvery { conversationService.getThread("conv-1", null, null, any(), any()) } returns ContextWindow(messages = emptyList())

        for (agentId in agents) {
            assertIs<VoiceSessionService.SessionInitResult.Ready>(voice.initSession(cust, init(agentId)))
        }
        assertEquals(expected, asked)
    }

    @Test
    fun `a voice session into a conversation of the other space is refused with that message`() = runTest {
        coEvery { conversationService.resolveWritableConversationId(cust, any(), "conv-build", any(), any(), Space.CHAT) } throws
            InvalidInputException(ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE)

        val result = voice.initSession(cust, init("GR-plain", conversationId = "conv-build"))

        assertEquals(
            ConversationMessage.AGENT_NOT_IN_CONVERSATION_SPACE,
            assertIs<VoiceSessionService.SessionInitResult.Rejected>(result).message
        )
    }
}
