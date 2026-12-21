package com.genflowly.service

import com.genflowly.Routes
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AgentOutputFormat
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.RequestType
import com.genflowly.models.ResolvedAgent
import com.genflowly.repository.CustomerProfileRepository
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.time.Instant
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * Where a FREE customer at a cap is stopped: a chat turn is refused with 429
 * LIMIT_REACHED before anything runs, and an internal generation skips
 * without calling a vendor.
 */
class PaygoCapEnforcementTest {

    private val resetsAt = Instant.now().plusSeconds(3600)
    private val atCap = PaygoLimitReachedException(FreeCap.DAILY_USD, resetsAt)
    private val caps = mockk<PaygoCapService>()

    init {
        coEvery { caps.requireWithinCaps(any()) } returns Unit
        coEvery { caps.requireWithinCaps(CAPPED) } throws atCap
    }

    private val streamBody = """
        {"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5"},
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"Hello"},
         "selectedResponseId":null,"conversationId":null,"client":"web"}
    """.trimIndent()

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val graphRepository = mockk<com.genflowly.repository.GraphRepository>(relaxed = true)
    private val runsClient = mockk<com.genflowly.providers.RunsClient>(relaxed = true)
    private val orchestrator = GenerationOrchestrator(
        mockk(relaxed = true), mockk(relaxed = true), conversationService, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), graphRepository, AppScope(), runsClient,
        mockk(relaxed = true), entitlementServiceWith(), paygoCaps = caps,
    )

    @Test
    fun `a chat turn at a cap is 429 LIMIT_REACHED with the cap, the reset and Retry-After, and nothing runs`() = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) { bearer("apiKey") { authenticate { ApiKeyPrincipal(CAPPED) } }; bearer("auth0") { authenticate { null } } }
        routing {
            registerGenerateTextStreamRoutes(orchestrator, mockk(relaxed = true), mockk(relaxed = true))
            registerGenerateTextRoutes(orchestrator, mockk(relaxed = true), mockk(relaxed = true))
        }

        listOf(Routes.GENERATE_TEXT_STREAM, Routes.GENERATE_TEXT).forEach { route ->
            val body = if (route == Routes.GENERATE_TEXT_STREAM) streamBody else streamBody.replace(
                """"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5"}""", """"aiConfig":[{"aiVendor":"OPENAI","model":"gpt-5"}]"""
            )
            val response = client.post(route) {
                bearerAuth("gfy_test")
                contentType(ContentType.Application.Json)
                setBody(body)
            }

            assertEquals(HttpStatusCode.TooManyRequests, response.status, route)
            val json = Json.parseToJsonElement(response.bodyAsText()).jsonObject
            assertEquals("LIMIT_REACHED", json["code"]?.jsonPrimitive?.content)
            val params = json["params"]!!.jsonObject
            assertEquals("daily_usd", params["cap"]?.jsonPrimitive?.content)
            assertEquals(resetsAt.toString(), params["resetsAt"]?.jsonPrimitive?.content)
            val retryAfter = response.headers[HttpHeaders.RetryAfter]!!.toLong()
            assertTrue(retryAfter in 3500..3600, "Retry-After $retryAfter")
        }
        coVerify(exactly = 0) { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { graphRepository.recordAgentUse(any(), any()) }
        coVerify(exactly = 0) {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any()
            )
        }
    }

    @Test
    fun `an internal generation at a cap skips without reading a key or calling a vendor`() = runTest {
        val credentials = mockk<CustomerCredentialsService>()
        val retrieval = mockk<com.genflowly.providers.RetrievalServerClient>()
        val profiles = mockk<CustomerProfileRepository>()
        val executor = GenerationAgentExecutor(credentials, RequestAgentSeeds(), mockk(), CustomerAccountCache(profiles), retrieval, paygoCaps = caps)
        val agent = ResolvedAgent(
            requestType = RequestType.CONVERSATION_TITLE, mapKey = "k", graphId = "GRP1",
            outputFormat = AgentOutputFormat.TEXT, modelPreference = AIConfig(AIVendor.OPENAI, "gpt-5"), maxTokens = 100
        )

        val title = executor.executeWithCustomerKey(agent, emptyMap(), CAPPED, "conv-1")
        val memory = assertFailsWith<NoCustomerAIKeyException> {
            executor.executeWithCustomerFailover(agent, emptyMap(), CAPPED, "conv-1", "memory-extraction") { it }
        }

        assertEquals("", title.text)
        assertTrue(memory is PaygoLimitReachedException)
        coVerify(exactly = 0) { credentials.getPrimaryProvider(any()) }
        coVerify(exactly = 0) {
            retrieval.executeAgentGraph(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any())
        }
    }

    private companion object {
        const val CAPPED = "CU-capped"
    }
}
