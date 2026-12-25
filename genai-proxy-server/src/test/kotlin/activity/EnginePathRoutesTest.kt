package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.generation.registerCancelGenerationRoute
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.EngineStream
import com.genflowly.providers.EngineTurnsClient
import com.genflowly.providers.RunsClient
import com.genflowly.service.EnginePathSwitch
import com.genflowly.service.EngineRuns
import com.genflowly.service.EngineTurnRelay
import com.genflowly.service.ExchangeSideEffects
import com.genflowly.service.GenerationOrchestrator
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.flowOf
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * UA-583 at the routes: an account on the engine path gets its turn from the
 * engine relay with the Kotlin path untouched; a turn the engine doesn't take
 * falls back to the Kotlin path; everyone else stays on it; and the engine's
 * runs reattach, resume and stop for their owner only.
 */
class EnginePathRoutesTest {

    private val customer = "CU-1"
    private val orchestrator = mockk<GenerationOrchestrator>()
    private val runs = mockk<RunsClient>()
    private val engine = mockk<EngineTurnsClient>()
    private val relay = EngineTurnRelay(engine, runs)
    private val memoryExtraction = mockk<com.genflowly.service.MemoryExtractionService>(relaxed = true)
    private val indexing = mockk<com.genflowly.service.ConversationIndexingService>(relaxed = true)
    private val sideEffects = ExchangeSideEffects(memoryExtraction, indexing, AppScope())
    private var engineRunStarts = true

    private val requestJson = """
        {"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5.4-nano"},
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"hi"},
         "selectedResponseId":null,"conversationId":null,"client":"web"}
    """.trimIndent()

    init {
        coEvery { engine.streamTurn(any(), any()) } answers {
            if (engineRunStarts) EngineStream(
                mapOf("X-Conversation-Id" to "CONV-E", "X-Message-Id" to "MSG-E", "X-Response-Message-Id" to "RESP-E", "X-Engine-Run-Id" to "eng_CU-1_x"),
                flowOf("{\"t\":\"c\",\"v\":\"from the engine\"}\n", "{\"t\":\"done\",\"status\":\"ok\"}\n"),
            ) else null
        }
        coEvery { engine.reattach(any(), any(), any()) } answers {
            EngineStream(emptyMap(), flowOf("{\"t\":\"c\",\"v\":\"from the engine\"}\n"))
        }
        coEvery { engine.completeTurn(any(), any()) } returns "{\"results\":[{\"text\":\"from the engine\"}]}"
        coEvery { runs.resumeRun(any(), any(), any()) } returns true
        coEvery {
            orchestrator.processTextGenerateStreamRequest(
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
                any(), any(), any(),
            )
        } returns GenerationOrchestrator.StreamExecutionResult("CONV-K", "MSG-K", flowOf("from kotlin"), "RESP-K")
        coEvery { orchestrator.cancelGeneration(any(), any()) } returns false
    }

    private fun ApplicationTestBuilder.app(switch: EnginePathSwitch, caller: String = customer) {
        application {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { null } }
                bearer("apiKey") { authenticate { ApiKeyPrincipal(caller) } }
            }
            routing {
                registerGenerateTextStreamRoutes(orchestrator, mockk(relaxed = true), sideEffects, enginePath = switch, engineRelay = relay)
                registerGenerateTextRoutes(orchestrator, mockk(relaxed = true), sideEffects, enginePath = switch, engineRelay = relay)
                registerCancelGenerationRoute(orchestrator, mockk(relaxed = true), relay)
                registerRunRoutes(runs, mockk(relaxed = true), mockk(relaxed = true), relay)
            }
        }
    }

    private val onEngine = EnginePathSwitch({ null }, setOf(customer), everyone = false)

    private suspend fun ApplicationTestBuilder.turn(): HttpResponse = client.post(Routes.GENERATE_TEXT_STREAM) {
        bearerAuth("gfy_test")
        contentType(ContentType.Application.Json)
        setBody(requestJson)
    }

    private fun kotlinPathRan(times: Int) = coVerify(exactly = times) {
        orchestrator.processTextGenerateStreamRequest(
            any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
            any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
            any(), any(), any(),
        )
    }

    @Test
    fun `an account on the engine path gets the engine's frames and the Kotlin path never runs`() = testApplication {
        app(onEngine)
        val response = turn()
        assertEquals(HttpStatusCode.OK, response.status)
        val body = response.bodyAsText()
        assertContains(body, "{\"t\":\"c\",\"v\":\"from the engine\"}")
        assertContains(body, "{\"t\":\"done\",\"status\":\"ok\"}")
        assertEquals("RESP-E", response.headers["X-Response-Message-Id"])
        assertEquals(null, response.headers["X-Engine-Run-Id"])
        kotlinPathRan(0)
        io.mockk.verify(timeout = 5_000) { indexing.indexExchangeAsync(customer, "CONV-E", "web", "hi", "RESP-E", "gfy_test") }
    }

    @Test
    fun `a turn the engine doesn't take falls back to the Kotlin path`() = testApplication {
        engineRunStarts = false
        app(onEngine)
        assertEquals(" from kotlin", turn().bodyAsText())
        kotlinPathRan(1)
    }

    @Test
    fun `everyone else stays on the Kotlin path`() = testApplication {
        app(EnginePathSwitch.OFF)
        assertEquals(" from kotlin", turn().bodyAsText())
        kotlinPathRan(1)
        coVerify(exactly = 0) { engine.streamTurn(any(), any()) }
    }

    @Test
    fun `the non-streaming route answers from the engine`() = testApplication {
        app(onEngine)
        val batch = """
            {"aiConfig":[{"aiVendor":"OPENAI","model":"gpt-5.4-nano"}],
             "prompt":{"instructionId":"","instructionVersion":"","prompt":"hi"},
             "selectedResponseId":null,"conversationId":null,"client":"web"}
        """.trimIndent()
        val answered = client.post(Routes.GENERATE_TEXT) { bearerAuth("gfy_test"); contentType(ContentType.Application.Json); setBody(batch) }
        assertEquals(HttpStatusCode.OK, answered.status)
        assertContains(answered.bodyAsText(), "\"text\":\"from the engine\"")
        coVerify(exactly = 0) { orchestrator.processTextGenerateRequest(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `an engine run reattaches and resumes for its owner only`() = testApplication {
        val mine = EngineRuns.newRunId(customer)
        val theirs = EngineRuns.newRunId("CU-2")
        app(onEngine)
        val reattached = client.get("/api/v1/runs/$mine/stream") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, reattached.status)
        assertContains(reattached.bodyAsText(), "from the engine")
        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/runs/$theirs/stream") { bearerAuth("gfy_test") }.status)

        val resumed = client.post("/api/v1/runs/$mine/resume") { bearerAuth("gfy_test"); setBody("{}") }
        assertEquals(HttpStatusCode.OK, resumed.status)
        assertEquals(HttpStatusCode.NotFound, client.post("/api/v1/runs/$theirs/resume") { bearerAuth("gfy_test"); setBody("{}") }.status)
        coVerify(exactly = 1) { runs.resumeRun(customer, mine, "{}") }
    }
}
