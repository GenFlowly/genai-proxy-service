package com.genflowly.providers

import com.genflowly.models.retrieval.STOP_REASON_INTERRUPTED
import com.genflowly.models.retrieval.StreamChunk
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.client.plugins.HttpRequestRetry
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.writeStringUtf8
import io.mockk.mockk
import io.mockk.verify
import java.io.IOException
import java.net.ConnectException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KLogger
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * RunsClient over a Ktor MockEngine. Pins the durable-run contract: the start
 * payload never carries credentials (§5.5), run_id is parsed, and the reattach
 * SSE stream yields the shared StreamChunk vocabulary and stops at [DONE].
 */
class RunsClientTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val logger = KotlinLogging.logger("RunsClientTest")

    /** The stream, the mock server and the reconnect window all run on the test's virtual clock. */
    private fun TestScope.client(
        reconnectWindowMillis: Long = 180_000L,
        log: KLogger = logger,
        repeats: Boolean = false,
        handler: suspend MockRequestHandleScope.(HttpRequestData) -> HttpResponseData
    ): Pair<RunsClient, MutableList<HttpRequestData>> {
        val captured = mutableListOf<HttpRequestData>()
        val dispatcher = StandardTestDispatcher(testScheduler)
        val engine = MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { req ->
                captured += req
                handler(req)
            }
        })
        val http = HttpClient(engine) {
            if (repeats) install(HttpRequestRetry) { retryServerErrorsButEngineRefusals(maxRetries = 3) }
            install(HttpTimeout)
        }
        return RunsClient(log, json, http, "http://retrieval-server:5001", reconnectWindowMillis,
            testScheduler.timeSource, dispatcher) { 1L } to captured
    }

    private fun MockRequestHandleScope.sse(body: String) =
        respond(content = body, status = HttpStatusCode.OK,
            headers = headersOf(HttpHeaders.ContentType, "text/event-stream"))

    private fun MockRequestHandleScope.runStatus(status: String) =
        respond(content = """{"status":"$status","last_seq":3}""", status = HttpStatusCode.OK,
            headers = headersOf(HttpHeaders.ContentType, "application/json"))

    /** What reaches the client as content: the run's markers aside. */
    private fun List<StreamChunk>.relayed() =
        filterNot { it is StreamChunk.RunStarted || it is StreamChunk.Position }

    private val streamRequests: (List<HttpRequestData>) -> List<HttpRequestData> =
        { all -> all.filter { it.url.encodedPath.endsWith("/stream") } }

    @Test
    fun `startRun posts to runs, omits credentials, and returns run_id`() = runTest {
        val (runs, captured) = client {
            respond(
                content = """{"run_id":"run_abc"}""",
                status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "application/json")
            )
        }

        val runId = runs.startRun(
            customerId = "cust-1", client = "REACT_APP", query = "hello",
            llmProvider = "anthropic", llmModel = "claude-sonnet-4-6",
            graphId = "GRAPH1"
        )

        assertEquals("run_abc", runId)
        val req = captured.single()
        assertEquals(HttpMethod.Post, req.method)
        assertEquals("/runs", req.url.encodedPath)
        val body = (req.body as TextContent).text
        // The §5.5 guarantee: credentials never leave the proxy on the durable path.
        assertFalse(body.contains("llm_credentials"), "durable run body must not contain credentials")
        assertFalse(body.contains("stream"), "durable runs are always streamed; no stream flag")
        assertTrue(body.contains("\"llm_provider\":\"anthropic\""))
        assertTrue(body.contains("\"graph_id\":\"GRAPH1\""))
        assertTrue(body.contains("\"query_data\":\"hello\""))
    }

    @Test
    fun `startRun carries a platform key's id and never a key, and no id on a customer's own key`() = runTest {
        val (runs, captured) = client {
            respond(
                content = """{"run_id":"r"}""",
                status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "application/json")
            )
        }

        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m", platformKeyId = "SK-1")
        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m")

        val platform = (captured[0].body as TextContent).text
        assertTrue(platform.contains("\"platform_key_id\":\"SK-1\""), platform)
        assertFalse(platform.contains("llm_credentials"), platform)
        assertFalse((captured[1].body as TextContent).text.contains("platform_key_id"))
    }

    @Test
    fun `startRun tells the retrieval server a test run is one`() = runTest {
        val (runs, captured) = client {
            respond(
                content = """{"run_id":"test_c_1"}""",
                status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "application/json")
            )
        }

        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m", testRun = true)

        assertTrue((captured.single().body as TextContent).text.contains("\"test_run\":true"))
    }

    @Test
    fun `startRun passes the Mac app's runner id, and none without one`() = runTest {
        val (runs, captured) = client {
            respond(
                content = """{"run_id":"r"}""",
                status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "application/json")
            )
        }

        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m",
            runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f")
        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m")

        assertTrue((captured[0].body as TextContent).text.contains("\"runner_id\":\"7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f\""))
        assertTrue(!(captured[1].body as TextContent).text.contains("7f1c2d3e"))
    }

    @Test
    fun `startRun passes the Mac app run's coding preference`() = runTest {
        val (runs, captured) = client {
            respond(
                content = """{"run_id":"r"}""",
                status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "application/json")
            )
        }

        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m",
            runnerId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
            codingPreference = com.genflowly.models.api.ResolvedCodingPreference("edit", "chat", conversationId = "C1", projectId = "P1"),
            codingInstruction = com.genflowly.models.api.CodingInstruction("INS-1", "Reviewer", "2", "Cite every source."))
        runs.startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "m")

        val sent = kotlinx.serialization.json.Json.parseToJsonElement((captured[0].body as TextContent).text).jsonObject["coding_preference"]!!.jsonObject
        assertEquals("edit", sent["level"]!!.jsonPrimitive.content)
        assertEquals("chat", sent["source"]!!.jsonPrimitive.content)
        assertEquals("C1", sent["conversationId"]!!.jsonPrimitive.content)
        val instruction = kotlinx.serialization.json.Json.parseToJsonElement((captured[0].body as TextContent).text).jsonObject["coding_instruction"]!!.jsonObject
        assertEquals(mapOf("id" to "INS-1", "name" to "Reviewer", "version" to "2", "text" to "Cite every source."),
            instruction.mapValues { it.value.jsonPrimitive.content })
        assertTrue(!(captured[1].body as TextContent).text.contains("coding_preference\":{"))
    }

    private suspend fun RunsClient.start(runId: String? = null) =
        startRun(customerId = "c", client = "x", query = "q", llmProvider = "openai", llmModel = "gpt-4o", runId = runId)

    private val HttpRequestData.namedRun: String?
        get() = json.parseToJsonElement((body as TextContent).text).jsonObject["run_id"]?.jsonPrimitive?.contentOrNull
    private val List<HttpRequestData>.starts get() = filter { it.url.encodedPath == "/runs" }
    private val List<HttpRequestData>.questions get() = filter { it.url.encodedPath.endsWith("/withdraw") }

    private val unclear: List<suspend MockRequestHandleScope.() -> HttpResponseData> = listOf(
        { respondError(HttpStatusCode.InternalServerError) },
        { respondError(HttpStatusCode.BadGateway) },
        { respondError(HttpStatusCode.Conflict) },
        { respond("cut off", HttpStatusCode.OK) },
        { throw IOException("connection reset") },
        { delay(31_000); respond("""{"run_id":"late"}""", HttpStatusCode.OK) },
    )

    @Test
    fun `an engine that refuses a run or isn't up leaves the turn to the caller`() = runTest {
        for (answer in listOf<suspend MockRequestHandleScope.() -> HttpResponseData>(
            { respondError(HttpStatusCode.ServiceUnavailable) }, { respondError(HttpStatusCode.Forbidden) }, { throw ConnectException("Connection refused") },
        )) {
            val (runs, captured) = client { answer() }
            assertNull(runs.start())
            assertEquals(1, captured.size)
        }
    }

    @Test
    fun `an engine that isn't up yet is asked again under the same id`() = runTest {
        var up = 0
        val (runs, captured) = client(repeats = true) {
            if (++up < 3) respondError(HttpStatusCode.ServiceUnavailable) else respond("""{"run_id":"r"}""", HttpStatusCode.OK)
        }
        assertEquals("r", runs.start())
        assertEquals(3, captured.size)
        assertEquals(1, captured.map { it.namedRun }.toSet().size)
    }

    @Test
    fun `an engine that records no runs now is asked once, and the turn is the caller's`() = runTest {
        val (runs, captured) = client(repeats = true) { respondError(HttpStatusCode.ServiceUnavailable, headers = headersOf("X-Engine-Runs-Away", "1")) }
        assertNull(runs.start())
        assertEquals(1, captured.size)
    }

    @Test
    fun `a run whose start isn't answered is the caller's only when the engine doesn't have it, and is asked for once`() = runTest {
        for (answer in unclear) for ((said, hasIt) in listOf(HttpStatusCode.NoContent to false, HttpStatusCode.OK to true)) {
            val (runs, captured) = client(repeats = true) { request -> if (request.url.encodedPath == "/runs") answer() else respond("", said) }
            val runId = runs.start()
            val named = captured.starts.single().namedRun!!
            assertTrue(Regex("run_[0-9a-f]{32}").matches(named), named)
            assertEquals(if (hasIt) named else null, runId)
            assertEquals("/turns/runs/$named/withdraw", captured.questions.single().url.encodedPath)
            assertEquals("c", captured.questions.single().headers["X-Customer-Id"])
        }
    }

    @Test
    fun `a run that nobody can say anything of is not run again`() = runTest {
        val (runs, captured) = client { throw IOException("connection reset") }
        assertFailsWith<EngineAnswerLostException> { runs.start() }
        assertEquals(1, captured.starts.size)
    }

    @Test
    fun `a test run keeps its own id, and each other run gets a new one`() = runTest {
        val (runs, captured) = client { respond("""{"run_id":"r"}""", HttpStatusCode.OK) }
        runs.start("test_c_1")
        repeat(2) { runs.start() }
        assertEquals("test_c_1", captured.first().namedRun)
        assertEquals(3, captured.map { it.namedRun }.toSet().size)
    }

    @Test
    fun `an engine that names every run itself is asked as before`() = runTest {
        for (fails in listOf(false, true)) {
            val (runs, captured) = client { request ->
                when {
                    request.namedRun != null -> respond("""{"detail":{"code":"RUN_ID_NOT_ALLOWED"}}""", HttpStatusCode.BadRequest)
                    fails -> respondError(HttpStatusCode.InternalServerError)
                    else -> respond("""{"run_id":"run_own"}""", HttpStatusCode.OK)
                }
            }
            assertEquals(if (fails) null else "run_own", runs.start())
            assertEquals(2, captured.size)
            assertEquals(null, captured.last().namedRun)
        }
    }

    @Test
    fun `streamRun parses SSE into StreamChunks and stops at DONE`() = runTest {
        val sse = buildString {
            append("data: {\"activity\":{\"v\":2,\"at\":0,\"type\":\"turn.start\"}}\n\n")
            append("data: {\"content\":\"Hello\"}\n\n")
            append("data: {\"content\":\" world\"}\n\n")
            append("data: {\"usage\":{\"input_tokens\":1,\"output_tokens\":2,\"total_tokens\":3}}\n\n")
            append("data: {\"status\":\"completed\",\"run_id\":\"run_abc\",\"tool_calls\":null}\n\n") // terminal summary -> nothing to relay
            append("data: [DONE]\n\n")
            append("data: {\"content\":\"after done\"}\n\n") // must NOT be emitted
        }
        val (runs, captured) = client {
            respond(content = sse, status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "text/event-stream"))
        }

        val chunks = runs.streamRun("CU-1", "run_abc", fromSeq = 5).toList().relayed()

        assertEquals("/runs/run_abc/stream", captured.single().url.encodedPath)
        assertEquals("5", captured.single().url.parameters["from_seq"])
        assertEquals(4, chunks.size)
        assertTrue(chunks[0] is StreamChunk.Activity)
        assertEquals(StreamChunk.Content("Hello"), chunks[1])
        assertEquals(StreamChunk.Content(" world"), chunks[2])
        assertEquals(StreamChunk.Usage(1, 2, 3, 0, 0), chunks[3])
    }

    @Test
    fun `a dropped stream reconnects from the last relayed seq`() = runTest {
        var calls = 0
        val (runs, captured) = client { req ->
            if (!req.url.encodedPath.endsWith("/stream")) return@client runStatus("PENDING")
            calls++
            if (calls == 1) {
                // Cut off mid-run: no terminal event, no [DONE].
                sse("id: 1\ndata: {\"content\":\"Hel\"}\n\nid: 2\ndata: {\"content\":\"lo\"}\n\n")
            } else {
                sse("id: 3\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\"}\n\ndata: [DONE]\n\n")
            }
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(listOf("0", "2"), streamRequests(captured).map { it.url.parameters["from_seq"] })
        assertEquals(listOf(StreamChunk.Content("Hel"), StreamChunk.Content("lo")), chunks)
    }

    @Test
    fun `a transport error mid-stream is retried rather than ending the reply`() = runTest {
        var calls = 0
        val (runs, captured) = client { req ->
            calls++
            if (calls == 1) throw java.io.IOException("Chunked stream has ended unexpectedly")
            sse("id: 1\ndata: {\"content\":\"Hi\"}\n\nid: 2\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\"}\n\ndata: [DONE]\n\n")
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(2, streamRequests(captured).size)
        assertEquals(listOf(StreamChunk.Content("Hi")), chunks)
    }

    @Test
    fun `a recovered run resets the reply and falls back to the memoized answer`() = runTest {
        val (runs, _) = client {
            sse(buildString {
                append("id: 1\ndata: {\"content\":\"Partial\"}\n\n")
                append("id: 2\ndata: {\"run_restarted\":true}\n\n")
                append("id: 3\ndata: {\"activity\":{\"v\":2,\"at\":0,\"type\":\"turn.start\"}}\n\n")
                append("id: 4\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\",\"generated_response\":\"Full answer\"}\n\n")
                append("data: [DONE]\n\n")
            })
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(StreamChunk.Content("Partial"), chunks[0])
        assertEquals(StreamChunk.RunRestarted, chunks[1])
        assertTrue(chunks[2] is StreamChunk.Activity)
        assertEquals(StreamChunk.Content("Full answer"), chunks[3])
        assertEquals(4, chunks.size)
    }

    @Test
    fun `a rerun that streams its answer is not given the answer twice`() = runTest {
        val (runs, _) = client {
            sse(buildString {
                append("id: 1\ndata: {\"run_restarted\":true}\n\n")
                append("id: 2\ndata: {\"content\":\"Full answer\"}\n\n")
                append("id: 3\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\",\"generated_response\":\"Full answer\"}\n\n")
                append("data: [DONE]\n\n")
            })
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(listOf(StreamChunk.RunRestarted, StreamChunk.Content("Full answer")), chunks)
    }

    @Test
    fun `a run whose answer step streams no tokens is given its answer at the end`() = runTest {
        val (runs, _) = client {
            sse(buildString {
                append("id: 1\ndata: {\"activity\":{\"v\":2,\"at\":0,\"type\":\"turn.start\"}}\n\n")
                append("id: 2\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\",\"generated_response\":\"The report\"}\n\n")
                append("data: [DONE]\n\n")
            })
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertTrue(chunks[0] is StreamChunk.Activity)
        assertEquals(StreamChunk.Content("The report"), chunks[1])
        assertEquals(2, chunks.size)
    }

    @Test
    fun `a run whose only text was a reset preamble is given its answer at the end`() = runTest {
        val (runs, _) = client {
            sse(buildString {
                append("id: 1\ndata: {\"content\":\"Let me check.\"}\n\n")
                append("id: 2\ndata: {\"content_reset\":true}\n\n")
                append("id: 3\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\",\"generated_response\":\"The report\"}\n\n")
                append("data: [DONE]\n\n")
            })
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(StreamChunk.Content("The report"), chunks.last())
    }

    @Test
    fun `a streamed answer, a reattach and a failed run get no answer at the end`() = runTest {
        val terminal = "data: {\"status\":\"completed\",\"run_id\":\"run_abc\",\"generated_response\":\"The report\"}\n\n"
        val streamed = "id: 1\ndata: {\"content\":\"The report\"}\n\nid: 2\n$terminal" + "data: [DONE]\n\n"
        val reattached = "id: 9\n$terminal" + "data: [DONE]\n\n"
        val failed = "id: 1\ndata: {\"status\":\"error\",\"run_id\":\"run_abc\",\"generated_response\":\"Half a draft\",\"error\":\"boom\"}\n\ndata: [DONE]\n\n"
        val (a, _) = client { sse(streamed) }
        val (b, _) = client { sse(reattached) }
        val (c, _) = client { sse(failed) }

        assertEquals(listOf(StreamChunk.Content("The report")),
            a.streamRun("CU-1", "run_abc").toList().relayed().filterIsInstance<StreamChunk.Content>())
        assertTrue(b.streamRun("CU-1", "run_abc", fromSeq = 8).toList().relayed().none { it is StreamChunk.Content })
        assertTrue(c.streamRun("CU-1", "run_abc").toList().relayed().none { it is StreamChunk.Content })
    }

    @Test
    fun `an unreachable run ends interrupted once the reconnect window passes`() = runTest {
        val (runs, captured) = client(reconnectWindowMillis = 50L) {
            respondError(HttpStatusCode.ServiceUnavailable)
        }
        val start = testScheduler.timeSource.markNow()

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertTrue(streamRequests(captured).size > 1, "retried before giving up")
        assertEquals(50.milliseconds, start.elapsedNow(), "gave up once the window passed")
        assertEquals(listOf(StreamChunk.StopReason(STOP_REASON_INTERRUPTED)), chunks)
    }

    @Test
    fun `a quiet run's keep-alives reach the client and keep its reconnect window open`() = runTest {
        var calls = 0
        val (runs, captured) = client(reconnectWindowMillis = 50L) { req ->
            calls++
            when (calls) {
                1 -> sse("id: 1\ndata: {\"content\":\"Hi\"}\n\n")
                // Longer than the window after the last event, but the run is alive.
                2 -> { delay(120); sse(": keepalive\n\n") }
                else -> sse("id: 2\ndata: {\"status\":\"completed\",\"run_id\":\"run_abc\"}\n\ndata: [DONE]\n\n")
            }
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(listOf("0", "1", "1"), streamRequests(captured).map { it.url.parameters["from_seq"] })
        assertEquals(listOf(StreamChunk.Content("Hi"), StreamChunk.KeepAlive), chunks)
    }

    @Test
    fun `a run that ends without its terminal event is interrupted`() = runTest {
        val (runs, _) = client { req ->
            if (req.url.encodedPath.endsWith("/stream")) sse("id: 1\ndata: {\"content\":\"Part\"}\n\ndata: [DONE]\n\n")
            else runStatus("MAX_RECOVERY_ATTEMPTS_EXCEEDED")
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList().relayed()

        assertEquals(listOf(StreamChunk.Content("Part"), StreamChunk.StopReason(STOP_REASON_INTERRUPTED)), chunks)
    }

    @Test
    fun `a cancelled run ends without an interrupted note`() = runTest {
        val (runs, _) = client { req ->
            if (req.url.encodedPath.endsWith("/stream")) sse("data: [DONE]\n\n") else runStatus("CANCELLED")
        }

        assertEquals(emptyList<StreamChunk>(), runs.streamRun("CU-1", "run_abc").toList().relayed())
    }

    @Test
    fun `a stream cut off by the user's Stop is a cancellation, not a failed run`() = runTest {
        val logger = mockk<KLogger>(relaxed = true)
        val body = ByteChannel(autoFlush = true)
        val (runs, _) = client(log = logger) {
            respond(content = body, status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "text/event-stream"))
        }
        val firstChunk = CompletableDeferred<StreamChunk>()
        // The durable run is still generating: one chunk, then the stream stays open.
        body.writeStringUtf8("data: {\"content\":\"Partial\"}\n\n")

        val generation = launch {
            runs.streamRun("CU-1", "run_abc").collect { if (it is StreamChunk.Content) firstChunk.complete(it) }
        }
        assertEquals(StreamChunk.Content("Partial"), firstChunk.await())
        // What GenerationOrchestrator.cancelGeneration does on Stop.
        generation.cancel(CancellationException("Cancelled by user"))
        generation.join()

        assertTrue(generation.isCancelled)
        verify(exactly = 0) { logger.error(any<Throwable>(), any<() -> Any?>()) }
    }

    @Test
    fun `cancelRun and resumeRun report transport success`() = runTest {
        val (runs, captured) = client {
            respond(content = """{"run_id":"r","status":"cancelled"}""", status = HttpStatusCode.OK,
                headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }
        assertTrue(runs.cancelRun("CU-1", "r"))
        assertTrue(runs.resumeRun("CU-1", "r", """{"results":[]}"""))
        assertEquals("/runs/r/cancel", captured[0].url.encodedPath)
        assertEquals("/runs/r/resume", captured[1].url.encodedPath)
        assertEquals(listOf("CU-1", "CU-1"), captured.map { it.headers["X-Customer-Id"] })
    }

    @Test
    fun `every run call names the account the run belongs to`() = runTest {
        val (runs, captured) = client { req ->
            when {
                req.url.encodedPath == "/runs" -> respond("""{"run_id":"run_abc"}""", HttpStatusCode.OK,
                    headersOf(HttpHeaders.ContentType, "application/json"))
                req.url.encodedPath.endsWith("/stream") -> sse("data: [DONE]\n\n")
                else -> runStatus("SUCCESS")
            }
        }
        runs.startRun(customerId = "CU-7", client = "x", query = "q", llmProvider = "openai", llmModel = "m")
        runs.streamRun("CU-7", "run_abc").toList()
        runs.getRunStatus("CU-7", "run_abc")
        assertTrue(captured.size >= 3)
        captured.forEach { assertEquals("CU-7", it.headers["X-Customer-Id"], it.url.encodedPath) }
    }

    @Test
    fun `getRunStatus parses status and last_seq`() = runTest {
        val (runs, _) = client {
            respond(content = """{"run_id":"r","status":"SUCCESS","last_seq":12}""",
                status = HttpStatusCode.OK, headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }
        val status = runs.getRunStatus("CU-1", "r")
        assertEquals("SUCCESS", status?.status)
        assertEquals(12L, status?.lastSeq)
    }

    @Test
    fun `streamRun opens with the run, its replay seq and the turn clock`() = runTest {
        val sse = buildString {
            append("data: {\"clock_ms\": 41250}\n\n")
            append("id: 6\ndata: {\"content\":\"Hi\"}\n\n")
            append("id: 7\ndata: {\"activity\":{\"v\":2,\"at\":900,\"type\":\"step.end\"}}\n\n")
            append("data: [DONE]\n\n")
        }
        val (runs, _) = client { req ->
            if (req.url.encodedPath.endsWith("/stream")) sse(sse) else runStatus("SUCCESS")
        }

        val chunks = runs.streamRun("CU-1", "run_abc", fromSeq = 5).toList()

        assertEquals(StreamChunk.RunStarted("run_abc", 5, 41250), chunks[0])
        assertEquals(StreamChunk.Position(6), chunks[1])
        assertEquals(StreamChunk.Content("Hi"), chunks[2])
        assertEquals(StreamChunk.Position(7), chunks[3])
        assertTrue(chunks[4] is StreamChunk.Activity)
    }

    @Test
    fun `an older retrieval server without a clock still opens the run first`() = runTest {
        val sse = "id: 1\ndata: {\"content\":\"Hi\"}\n\ndata: [DONE]\n\n"
        val (runs, _) = client { req ->
            if (req.url.encodedPath.endsWith("/stream")) sse(sse) else runStatus("SUCCESS")
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList()

        assertEquals(StreamChunk.RunStarted("run_abc", 0, null), chunks[0])
        assertEquals(StreamChunk.Position(1), chunks[1])
        assertEquals(StreamChunk.Content("Hi"), chunks[2])
    }

    @Test
    fun `a reconnect to the retrieval server announces the run only once`() = runTest {
        var calls = 0
        val (runs, captured) = client { req ->
            if (!req.url.encodedPath.endsWith("/stream")) return@client runStatus("SUCCESS")
            calls++
            if (calls == 1) {
                sse("data: {\"clock_ms\": 100}\n\nid: 1\ndata: {\"content\":\"a\"}\n\n")
            } else {
                sse("data: {\"clock_ms\": 200}\n\nid: 2\ndata: {\"content\":\"b\"}\n\n" +
                    "id: 3\ndata: {\"status\":\"success\",\"run_id\":\"run_abc\"}\n\n")
            }
        }

        val chunks = runs.streamRun("CU-1", "run_abc").toList()

        assertEquals(1, chunks.count { it is StreamChunk.RunStarted })
        assertEquals(StreamChunk.RunStarted("run_abc", 0, 100), chunks.first())
        assertEquals(listOf(1L, 2L, 3L), chunks.filterIsInstance<StreamChunk.Position>().map { it.seq })
        assertTrue(streamRequests(captured)[1].url.toString().contains("from_seq=1"))
    }
}
