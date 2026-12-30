package com.genflowly.activity

import io.ktor.server.auth.jwt.JWTPrincipal
import com.auth0.jwt.algorithms.Algorithm
import com.auth0.jwt.JWT
import com.genflowly.Routes
import com.genflowly.activity.generation.registerCancelGenerationRoute
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.activity.generation.registerGenerateTextStreamRoutes
import com.genflowly.activity.generation.registerRunRoutes
import com.genflowly.config.configureRequestErrors
import com.genflowly.di.AppScope
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.BatchGenerateTextResponse
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.models.api.ErrorResponse
import com.genflowly.providers.EngineAnswerLostException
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
import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.flow.flowOf
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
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
    private val conversations = mockk<com.genflowly.service.ConversationService>(relaxed = true)
    private val index = mockk<com.genflowly.service.IndexEvents>(relaxed = true)
    private val sideEffects = ExchangeSideEffects(memoryExtraction, indexing, AppScope(), index)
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
        coEvery { orchestrator.validateCallerInput(any(), any(), any(), any(), any(), any(), any(), any(), any(), any()) } returns true
    }

    /** [session]: the caller is a signed-in session of [caller]'s, as the Mac app is; else a developer key of theirs. */
    private fun ApplicationTestBuilder.app(switch: EnginePathSwitch, caller: String = customer, session: Boolean = false) {
        val profiles = mockk<com.genflowly.service.CustomerProfileService>(relaxed = true).also {
            coEvery { it.getCustomerIdForToken(any(), any()) } returns caller
        }
        application {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { if (session) JWTPrincipal(JWT.decode(JWT.create().withClaim("sub", "u").sign(Algorithm.none()))) else null } }
                bearer("apiKey") { authenticate { if (session) null else ApiKeyPrincipal(caller) } }
            }
            routing {
                registerGenerateTextStreamRoutes(orchestrator, mockk(relaxed = true), sideEffects, enginePath = switch, engineRelay = relay)
                registerGenerateTextRoutes(orchestrator, mockk(relaxed = true), sideEffects, enginePath = switch, engineRelay = relay)
                registerCancelGenerationRoute(orchestrator, mockk(relaxed = true), relay)
                registerRunRoutes(runs, profiles, conversations, relay, exchangeSideEffects = sideEffects)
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
    fun `a turn the checks refuse never reaches the engine, on either route`() = testApplication {
        coEvery { orchestrator.validateCallerInput(customer, any(), any(), any(), any(), any(), any(), "CONV-FULL", any(), any()) } throws ConversationRefusedException.full()
        app(onEngine)
        application { configureRequestErrors() }
        val full = requestJson.replace("\"conversationId\":null", "\"conversationId\":\"CONV-FULL\"")
        for ((route, body) in listOf(Routes.GENERATE_TEXT_STREAM to full, Routes.GENERATE_TEXT to full.replace(Regex("\"aiConfig\":(\\{[^}]*\\})"), "\"aiConfig\":[$1]"))) {
            val response = client.post(route) { bearerAuth("gfy_test"); contentType(ContentType.Application.Json); setBody(body) }
            assertEquals(HttpStatusCode.PayloadTooLarge, response.status, route)
            assertContains(response.bodyAsText(), "CONVERSATION_FULL")
        }
        coVerify(exactly = 0) { engine.streamTurn(any(), any()) }
        coVerify(exactly = 0) { engine.completeTurn(any(), any()) }
        kotlinPathRan(0)
    }

    @Test
    fun `a turn the engine doesn't take falls back to the Kotlin path`() = testApplication {
        engineRunStarts = false
        app(onEngine)
        assertEquals(" from kotlin", turn().bodyAsText())
        kotlinPathRan(1)
    }

    @Test
    fun `a turn in a chat that is too long for the engine runs on the Kotlin path, on either route`() = testApplication {
        coEvery { orchestrator.validateCallerInput(customer, any(), any(), any(), any(), any(), any(), "CONV-LONG", any(), any(), any()) } returns false
        app(onEngine)
        val long = requestJson.replace("\"conversationId\":null", "\"conversationId\":\"CONV-LONG\"")
        for ((route, body) in listOf(Routes.GENERATE_TEXT_STREAM to long, Routes.GENERATE_TEXT to long.replace(Regex("\"aiConfig\":(\\{[^}]*\\})"), "\"aiConfig\":[$1]"))) {
            client.post(route) { bearerAuth("gfy_test"); contentType(ContentType.Application.Json); setBody(body) }
        }
        coVerify(exactly = 0) { engine.streamTurn(any(), any()) }
        coVerify(exactly = 0) { engine.completeTurn(any(), any()) }
        kotlinPathRan(1)
        coVerify(exactly = 1) { orchestrator.processTextGenerateRequest(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `everyone else stays on the Kotlin path`() = testApplication {
        app(EnginePathSwitch.OFF)
        assertEquals(" from kotlin", turn().bodyAsText())
        kotlinPathRan(1)
        coVerify(exactly = 0) { engine.streamTurn(any(), any()) }
    }

    private suspend fun ApplicationTestBuilder.turnWithoutAStream(): HttpResponse = client.post(Routes.GENERATE_TEXT) {
        bearerAuth("gfy_test")
        contentType(ContentType.Application.Json)
        setBody(requestJson.replace(Regex("\"aiConfig\":(\\{[^}]*\\})"), "\"aiConfig\":[$1]"))
    }

    private fun kotlinPathNeverAnswered() = coVerify(exactly = 0) {
        orchestrator.processTextGenerateRequest(any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any())
    }

    @Test
    fun `the non-streaming route answers from the engine`() = testApplication {
        app(onEngine)
        val answered = turnWithoutAStream()
        assertEquals(HttpStatusCode.OK, answered.status)
        assertContains(answered.bodyAsText(), "\"text\":\"from the engine\"")
        kotlinPathNeverAnswered()
    }

    @Test
    fun `a model that failed in the engine's answer reads as one that failed, not as an empty reply`() = testApplication {
        coEvery { engine.completeTurn(any(), any()) } returns File("../genai-engine/tests/fixtures/turn_results.json").readText()
        app(onEngine)
        val results = Json { ignoreUnknownKeys = true }.decodeFromString<BatchGenerateTextResponse>(turnWithoutAStream().bodyAsText()).results
        assertEquals(listOf("r0", "r1", null, null, null, null), results.map { it.messageId })
        for (answered in results.take(2)) assertEquals(null, answered.error)
        for (failed in results.drop(2)) {
            assertTrue(failed.text!!.isNotBlank())
            val error = failed.error!!.jsonObject
            assertTrue(error.getValue("error").jsonPrimitive.content.isNotBlank())
            assertTrue(error.getValue("code").jsonPrimitive.content.isNotBlank())
        }
        kotlinPathNeverAnswered()
    }

    @Test
    fun `an answer that is lost once the engine took the turn says where to look, and nothing runs it again`() = testApplication {
        val lost = EngineAnswerLostException("CONV-E", IOException("reset by 10.0.0.7"))
        coEvery { engine.completeTurn(any(), any()) } throws lost
        coEvery { engine.streamTurn(any(), any()) } throws lost
        app(onEngine)
        for (answered in listOf(turnWithoutAStream(), turn())) {
            assertEquals(HttpStatusCode.InternalServerError, answered.status)
            val error = Json.decodeFromString<ErrorResponse>(answered.bodyAsText())
            assertEquals("TURN_CONNECTION_LOST", error.code)
            assertEquals(mapOf("conversationId" to "CONV-E"), error.params)
            assertFalse("10.0.0.7" in answered.bodyAsText())
        }
        kotlinPathNeverAnswered()
        kotlinPathRan(0)
    }

    @Test
    fun `the index is told that a reply is stored only when the engine says so, on either route`() = testApplication {
        app(onEngine)
        fun toldOf(expected: Int, stored: Int) {
            coVerify(exactly = expected) { index.expectReply(any(), "CONV-E", "RESP-E") }
            coVerify(exactly = stored) { index.saved(any()) }
            clearMocks(index, answers = false)
        }
        fun stream(end: String) = coEvery { engine.streamTurn(any(), any()) } returns EngineStream(
            mapOf("X-Conversation-Id" to "CONV-E", "X-Response-Message-Id" to "RESP-E", "X-Engine-Run-Id" to "eng_CU-1_x"), flowOf(end),
        )
        turn().bodyAsText()
        toldOf(expected = 1, stored = 1)
        stream("{\"t\":\"done\",\"status\":\"error\",\"c\":\"TURN_REPLY_NOT_SAVED\"}\n")
        turn().bodyAsText()
        toldOf(expected = 1, stored = 0)
        stream("{\"t\":\"c\",\"v\":\"broken off\"}\n")
        turn().bodyAsText()
        toldOf(expected = 1, stored = 0)

        val reply = "\"text\":\"hi\",\"conversationId\":\"CONV-E\",\"messageId\":\"RESP-E\""
        coEvery { engine.completeTurn(any(), any()) } returns "{\"results\":[{$reply}]}"
        turnWithoutAStream()
        toldOf(expected = 1, stored = 1)
        coEvery { engine.completeTurn(any(), any()) } returns "{\"results\":[{$reply,\"code\":\"TURN_REPLY_NOT_SAVED\"}]}"
        turnWithoutAStream()
        toldOf(expected = 1, stored = 0)
    }

    @Test
    fun `an engine run reattaches and resumes for its owner only`() = testApplication {
        val mine = EngineRuns.newRunId(customer)
        val theirs = EngineRuns.newRunId("CU-2")
        app(onEngine, session = true)
        val reattached = client.get("/api/v1/runs/$mine/stream") { bearerAuth("gfy_test") }
        assertEquals(HttpStatusCode.OK, reattached.status)
        assertContains(reattached.bodyAsText(), "from the engine")
        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/runs/$theirs/stream") { bearerAuth("gfy_test") }.status)

        val resumed = client.post("/api/v1/runs/$mine/resume") { bearerAuth("gfy_test"); setBody("{}") }
        assertEquals(HttpStatusCode.OK, resumed.status)
        assertEquals(HttpStatusCode.NotFound, client.post("/api/v1/runs/$theirs/resume") { bearerAuth("gfy_test"); setBody("{}") }.status)
        coVerify(exactly = 1) { runs.resumeRun(customer, mine, "{}") }
    }

    @Test
    fun `whoever watches a run to its end has the index told of its reply`() = testApplication {
        val mine = EngineRuns.newRunId(customer)
        app(onEngine, session = true)
        coEvery { conversations.replyOfRun(any(), any(), any()) } returns null
        coEvery { conversations.replyOfRun(customer, "CONV-E", mine) } returns "RESP-E"
        suspend fun watch(end: String, conversation: String = "?conversationId=CONV-E") {
            coEvery { engine.reattach(any(), any(), any()) } returns EngineStream(emptyMap(), flowOf(end))
            assertEquals(HttpStatusCode.OK, client.get("/api/v1/runs/$mine/stream$conversation") { bearerAuth("gfy_test") }.also { it.bodyAsText() }.status)
        }
        fun told(times: Int) {
            coVerify(exactly = times) { index.expectReply(any(), "CONV-E", "RESP-E") }
            coVerify(exactly = times) { index.saved(any()) }
        }
        watch("{\"t\":\"c\",\"v\":\"broken off\"}\n")
        watch("{\"t\":\"done\",\"status\":\"error\"}\n")
        watch("{\"t\":\"done\",\"status\":\"ok\"}\n", conversation = "")
        watch("{\"t\":\"done\",\"status\":\"ok\"}\n", conversation = "?conversationId=another")
        told(0)
        watch("{\"t\":\"done\",\"status\":\"ok\"}\n")
        told(1)
    }

    /** The real checks: the orchestrator's own validation, with a real GenerationRequestValidator. */
    private val s3 = mockk<com.genflowly.providers.S3Provider>()
    private val validating = GenerationOrchestrator(
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        com.genflowly.service.GenerationRequestValidator(s3), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true),
    )

    private fun ApplicationTestBuilder.validatingApp() {
        application {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { null } }
                bearer("apiKey") { authenticate { ApiKeyPrincipal(customer) } }
            }
            routing {
                registerGenerateTextStreamRoutes(validating, mockk(relaxed = true), sideEffects, enginePath = onEngine, engineRelay = relay)
                registerGenerateTextRoutes(validating, mockk(relaxed = true), sideEffects, enginePath = onEngine, engineRelay = relay)
            }
        }
    }

    private fun foreign(path: String, attachments: String = "[]", toolResults: String = "[]") = """
        {"aiConfig":$path,
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"describe it","attachments":$attachments},
         "toolResults":$toolResults,
         "selectedResponseId":null,"conversationId":null,"client":"web"}
    """.trimIndent()

    private val victimImage = """[{"attachmentId":"a1","s3Key":"customers/CU-VICTIM/attachments/a1","mediaType":"image/png"}]"""

    @Test
    fun `the engine path refuses another customer's attachment before relaying (UA-718)`() = testApplication {
        validatingApp()
        val streamed = client.post(Routes.GENERATE_TEXT_STREAM) {
            bearerAuth("gfy_test"); contentType(ContentType.Application.Json)
            setBody(foreign("""{"aiVendor":"OPENAI","model":"gpt-5.4-nano"}""", attachments = victimImage))
        }
        val batch = client.post(Routes.GENERATE_TEXT) {
            bearerAuth("gfy_test"); contentType(ContentType.Application.Json)
            setBody(foreign("""[{"aiVendor":"OPENAI","model":"gpt-5.4-nano"}]""", attachments = victimImage))
        }
        listOf(streamed, batch).forEach { response ->
            assertEquals(HttpStatusCode.BadRequest, response.status)
            assertContains(response.bodyAsText(), "GENERATION_ATTACHMENT_NOT_OWNED")
        }
        coVerify(exactly = 0) { engine.streamTurn(any(), any()) }
        coVerify(exactly = 0) { engine.completeTurn(any(), any()) }
        coVerify(exactly = 0) { s3.head(any()) }
    }

    @Test
    fun `the engine path refuses another customer's tool-result image before relaying (UA-718)`() = testApplication {
        validatingApp()
        val response = client.post(Routes.GENERATE_TEXT_STREAM) {
            bearerAuth("gfy_test"); contentType(ContentType.Application.Json)
            setBody(foreign(
                """{"aiVendor":"CLAUDE","model":"claude-sonnet-4-6"}""",
                toolResults = """[{"toolCallId":"t1","content":"","images":[{"s3Key":"customers/CU-VICTIM/attachments/a1","mediaType":"image/png"}]}]""",
            ))
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertContains(response.bodyAsText(), "GENERATION_TOOL_RESULT_IMAGE_NOT_OWNED")
        coVerify(exactly = 0) { engine.streamTurn(any(), any()) }
    }
}
