package com.genflowly.activity

import io.ktor.server.auth.jwt.JWTPrincipal
import com.auth0.jwt.algorithms.Algorithm
import com.auth0.jwt.JWT
import com.genflowly.Routes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.GraphRepository
import com.genflowly.service.ConversationIndexingService
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.ExchangeSideEffects
import com.genflowly.service.GenerationOrchestrator
import com.genflowly.service.MemoryExtractionService
import com.genflowly.service.MemoryService
import com.genflowly.service.MemorySettings
import com.genflowly.service.entitlementServiceWith
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.Application
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.flow.flowOf
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Try it over HTTP: POST /generate-text-stream with testRun=true through the
 * real orchestrator (retrieval and DynamoDB mocked) streams the answer and
 * the activity log, saves nothing and triggers no learning or indexing; its
 * durable run can be reattached and resumed by its owner only.
 */
class TestRunRoutesTest {

    private val cust = "CU1"
    private val agent = "GR1"

    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val memoryExtraction = mockk<MemoryExtractionService>(relaxed = true)
    private val indexing = mockk<ConversationIndexingService>(relaxed = true)
    private val credentials = mockk<CustomerCredentialsService>()
    private val memoryService = mockk<MemoryService>()
    private val graphRepository = mockk<GraphRepository>()
    private val titles = mockk<ConversationManagementService>(relaxed = true)

    private val savedRuns = mockk<com.genflowly.repository.AgentTestRunRepository>(relaxed = true)
    private val orchestrator = GenerationOrchestrator(
        credentials, mockk(relaxed = true), conversationService, mockk<RetrievalServerClient>(),
        mockk(relaxed = true), mockk(relaxed = true), memoryService, mockk(relaxed = true),
        graphRepository, AppScope(), runsClient, titles, entitlementServiceWith(),
        testRunStore = savedRuns,
    )

    private var startedRunId: String? = null

    init {
        coEvery { memoryService.getMemorySettings(cust) } returns MemorySettings(true, true, true)
        coEvery { credentials.hasCustomerApiKey(any(), cust) } returns true
        coEvery { graphRepository.getCustomerGraph(agent) } returns mapOf(
            "customerId" to AttributeValue.builder().s(cust).build(),
            "latestVersion" to AttributeValue.builder().n("7").build(),
        )
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = any(),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any()
            )
        } answers { (arg<String?>(19) ?: "run_plain").also { startedRunId = it } }
        every { runsClient.streamRun(any(), any(), any()) } answers {
            flowOf(
                StreamChunk.RunStarted(secondArg(), 0, null),
                StreamChunk.Activity("""{"v":2,"type":"turn.start","at":0}"""),
                StreamChunk.Content("Paris."),
            )
        }
        coEvery { runsClient.resumeRun(any(), any(), any()) } returns true
    }

    /** [session]: the caller is a signed-in session of [cust]'s, as the editor's Try it is; else a developer key of theirs. */
    private val sessionProfiles = mockk<com.genflowly.service.CustomerProfileService>(relaxed = true).also {
        coEvery { it.getCustomerIdForToken(any(), any()) } returns cust
    }

    private fun Application.module(session: Boolean = false) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { if (session) JWTPrincipal(JWT.decode(JWT.create().withClaim("sub", "u").sign(Algorithm.none()))) else null } }
            bearer("apiKey") { authenticate { if (session) null else ApiKeyPrincipal(cust) } }
        }
        routing {
            registerGenerateTextStreamRoutes(
                orchestrator, mockk(relaxed = true), ExchangeSideEffects(memoryExtraction, indexing, AppScope()),
            )
            registerRunRoutes(runsClient, sessionProfiles, conversationService)
        }
    }

    private fun body(testRun: Boolean, agentId: String? = agent, conversationId: String? = null) = """
        {"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5.4-nano"},
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"Capital of France?"},
         "selectedResponseId":null,"conversationId":${conversationId?.let { "\"$it\"" } ?: "null"},
         "client":"REACT_APP","testRun":$testRun${agentId?.let { ",\"agentId\":\"$it\"" } ?: ""}}
    """.trimIndent()

    @Test
    fun `a test run is kept with its agent, with the question, the version it ran, how it went and every event`() = testApplication {
        application { module() }

        client.post(Routes.GENERATE_TEXT_STREAM) {
            bearerAuth("gfy_test")
            contentType(ContentType.Application.Json)
            setBody(body(testRun = true))
        }.bodyAsText()

        coVerify(timeout = 5_000) {
            savedRuns.save(cust, match { saved ->
                val run = saved.run
                run.graphId == agent && run.question == "Capital of France?" && run.version == 7 && !run.draft &&
                    run.status == "done" && run.model == "gpt-5.4-nano" && run.id.endsWith("#$startedRunId") &&
                    saved.response == "Paris." && saved.activity.size == 1
            })
        }
    }

    @Test
    fun `a test run streams the answer and activity and leaves no trace`() = testApplication {
        application { module() }

        val response = client.post(Routes.GENERATE_TEXT_STREAM) {
            bearerAuth("gfy_test")
            contentType(ContentType.Application.Json)
            setBody(body(testRun = true))
        }

        assertEquals(HttpStatusCode.OK, response.status)
        val text = response.bodyAsText()
        assertTrue(text.contains("{\"t\":\"run\",\"v\":\"test_${cust}_"), text)
        assertTrue(text.contains("{\"t\":\"ac\",\"v\":{\"v\":2,\"type\":\"turn.start\""), text)
        assertTrue(text.contains("{\"t\":\"c\",\"v\":\"Paris.\""), text)
        assertEquals("", response.headers["X-Conversation-Id"].orEmpty())
        coVerify(exactly = 0) { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
        coVerify(exactly = 0) { conversationService.addPendingRun(any(), any(), any()) }
        verify(exactly = 0) { titles.launchTitleGenerationAsync(any(), any(), any(), any()) }
        coVerify(exactly = 0) { memoryExtraction.enqueueConversationExtraction(any(), any(), any(), any(), any()) }
        verify(exactly = 0) { indexing.indexExchangeAsync(any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a test run without an agent or inside a conversation is a 400`() = testApplication {
        application { module() }

        for ((request, message, code) in listOf(
            Triple(body(testRun = true, agentId = null), "testRun needs an agentId.", "GENERATION_TEST_RUN_NEEDS_AGENT"),
            Triple(body(testRun = true, conversationId = "CONV1"), "A test run can't continue a conversation.",
                "GENERATION_TEST_RUN_IN_CONVERSATION"),
        )) {
            val response = client.post(Routes.GENERATE_TEXT_STREAM) {
                bearerAuth("gfy_test")
                contentType(ContentType.Application.Json)
                setBody(request)
            }
            assertEquals(HttpStatusCode.BadRequest, response.status)
            assertTrue(response.bodyAsText().contains(message), response.bodyAsText())
            assertTrue(response.bodyAsText().contains("\"code\":\"$code\""), response.bodyAsText())
        }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
    }

    @Test
    fun `a normal turn still saves, learns and indexes, and isn't kept as a test run`() = testApplication {
        application { module() }
        coEvery { conversationService.resolveWritableConversationId(cust, any(), any(), any(), any()) } returns "CONV9"

        val response = client.post(Routes.GENERATE_TEXT_STREAM) {
            bearerAuth("gfy_test")
            contentType(ContentType.Application.Json)
            setBody(body(testRun = false))
        }

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("run_plain", startedRunId)
        coVerify(exactly = 2) { conversationService.addMessageInConversation(any()) }
        coVerify(exactly = 1) { memoryExtraction.enqueueConversationExtraction(cust, "CONV9", any(), any(), any()) }
        coVerify(exactly = 0) { savedRuns.save(any(), any()) }
    }

    @Test
    fun `the owner reattaches to and resumes a test run without a conversation`() = testApplication {
        application { module(session = true) }
        val runId = "test_${cust}_abc123"

        val stream = client.get("/api/v1/runs/$runId/stream") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, stream.status)
        assertTrue(stream.bodyAsText().contains("{\"t\":\"c\",\"v\":\"Paris.\""))

        val resume = client.post("/api/v1/runs/$runId/resume") {
            bearerAuth("gfy_test")
            setBody("""{"reply":"yes"}""")
        }
        assertEquals(HttpStatusCode.OK, resume.status)
        coVerify(exactly = 1) { runsClient.resumeRun(cust, runId, """{"reply":"yes"}""") }
        coVerify(exactly = 0) { conversationService.pendingRunIdsIfAccessible(any(), any(), any()) }
    }

    @Test
    fun `another customer's test run is not found and a chat run still needs its conversation`() = testApplication {
        application { module(session = true) }
        val foreign = "test_CU2_abc123"

        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/runs/$foreign/stream") { bearerAuth("gfy_test") }.status)
        assertEquals(HttpStatusCode.NotFound, client.post("/api/v1/runs/$foreign/resume") { bearerAuth("gfy_test") }.status)
        // A customer id that merely starts with ours is someone else.
        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/runs/test_CU12_abc/stream") { bearerAuth("gfy_test") }.status)
        assertEquals(HttpStatusCode.BadRequest, client.get("/api/v1/runs/run_plain/stream") { bearerAuth("gfy_test") }.status)
        assertEquals(HttpStatusCode.BadRequest, client.post("/api/v1/runs/run_plain/resume") { bearerAuth("gfy_test") }.status)
        coVerify(exactly = 0) { runsClient.resumeRun(any(), any(), any()) }
        verify(exactly = 0) { runsClient.streamRun(any(), any(), any()) }
    }

    @Test
    fun `a kept run's time is the run's own, as its log ends it`() {
        val log = listOf(
            """{"v":2,"type":"turn.start"}""",
            """{"v":2,"type":"step.end","duration_ms":900}""",
            """{"v":2,"type":"turn.end","outcome":"completed","duration_ms":3102}""",
        ).map { kotlinx.serialization.json.Json.parseToJsonElement(it) }
        assertEquals(3102L, com.genflowly.service.turnDurationMs(log))
        assertEquals(null, com.genflowly.service.turnDurationMs(log.dropLast(1)))
    }
}
