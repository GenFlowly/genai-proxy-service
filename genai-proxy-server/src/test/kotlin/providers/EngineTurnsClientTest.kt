package providers

import com.genflowly.messages.TurnMessage
import com.genflowly.providers.EngineAnswerLostException
import com.genflowly.providers.EngineIdentity
import com.genflowly.providers.EngineRunRecord
import com.genflowly.providers.EngineTurnsClient
import com.genflowly.providers.retryServerErrorsButEngineRefusals
import com.genflowly.service.EngineRuns
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpRequestRetry
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.Headers
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.cancel
import io.ktor.utils.io.writeStringUtf8
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mu.KotlinLogging
import java.io.IOException
import java.net.ConnectException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/**
 * UA-584: the proxy reaches the engine's turn route with the identity in
 * headers and the web app's body as it came, and relays the stream as it
 * arrives, without the engine's own heartbeat.
 */
class EngineTurnsClientTest {

    private val seen = mutableListOf<HttpRequestData>()

    private fun client(status: HttpStatusCode, body: String) = client { respond(body, status, headersOf("X-Response-Message-Id", "RESP-1")) }

    private fun client(answer: suspend MockRequestHandleScope.() -> HttpResponseData) = engine { answer() }

    private fun engine(answer: suspend MockRequestHandleScope.(HttpRequestData) -> HttpResponseData): EngineTurnsClient {
        val http = HttpClient(MockEngine { request ->
            seen += request
            answer(request)
        }) {
            install(HttpRequestRetry) {
                retryServerErrorsButEngineRefusals(maxRetries = 3)
                constantDelay(millis = 1)
            }
            install(HttpTimeout)
        }
        val url = "http://retrieval-server:5001"
        return EngineTurnsClient(
            KotlinLogging.logger {}, http, url, CoroutineScope(SupervisorJob() + Dispatchers.IO),
            EngineRunRecord(KotlinLogging.logger {}, http, url, askFor = askFor, pause = 10.milliseconds),
        )
    }

    private val identity = EngineIdentity("CU-1")
    private var askFor = 60.seconds
    private val starts get() = seen.filter { it.url.encodedPath.startsWith("/turns/generate-text") }
    private val questions get() = seen.filter { it.url.encodedPath.endsWith("/withdraw") }

    /** An engine whose answer to a start says nothing of the turn, and what it says when it is asked. */
    private fun silent(start: suspend MockRequestHandleScope.() -> HttpResponseData, asked: suspend MockRequestHandleScope.() -> HttpResponseData) = engine { request ->
        when {
            request.url.encodedPath.endsWith("/withdraw") -> asked()
            request.url.encodedPath.endsWith("/stream") -> respond(" {\"t\":\"done\",\"status\":\"ok\"}\n", HttpStatusCode.OK)
            else -> start()
        }
    }

    private val noAnswers: List<suspend MockRequestHandleScope.() -> HttpResponseData> = listOf(
        { respond("Internal Server Error", HttpStatusCode.InternalServerError) },
        { respond("", HttpStatusCode.BadGateway) },
        { respond("", HttpStatusCode.GatewayTimeout) },
        { respond("{\"code\":\"GENERATION_RUN_ID_TAKEN\"}", HttpStatusCode.Conflict) },
        { throw IOException("connection reset") },
    )

    @Test
    fun `a stream that answers hands back its headers and body`() = runBlocking {
        val stream = assertNotNull(client(HttpStatusCode.OK, " {\"t\":\"c\",\"v\":\"café\"}\n{\"t\":\"done\",\"status\":\"ok\"}\n")
            .streamTurn(EngineIdentity("CU-1", "REACT_APP", "runner-1"), "{\"prompt\":{}}"))
        assertEquals("RESP-1", stream.headers.entries.first { it.key.equals("X-Response-Message-Id", true) }.value)
        assertEquals("{\"t\":\"c\",\"v\":\"café\"}\n{\"t\":\"done\",\"status\":\"ok\"}\n", stream.body.toList().joinToString(""))
        val request = seen.single()
        assertEquals("/turns/generate-text-stream", request.url.encodedPath)
        assertTrue(EngineRuns.belongsTo(request.url.parameters["runId"]!!, "CU-1"))
        assertEquals("CU-1", request.headers["X-Customer-Id"])
        assertEquals("REACT_APP", request.headers["X-Client-App"])
        assertEquals("runner-1", request.headers["X-Runner-Id"])
    }

    @Test
    fun `a refusal or an engine that isn't up leaves the turn to the caller at once`() = runBlocking {
        assertNull(client(HttpStatusCode.ServiceUnavailable, "{\"code\":\"ENGINE_STARTING\"}").streamTurn(identity, "{}"))
        assertNull(client(HttpStatusCode.NotFound, "").reattach(identity, "eng_CU-1_x", 3))
        assertNull(client(HttpStatusCode.Forbidden, "{}").completeTurn(identity, "{}"))
        assertNull(client { throw ConnectException("Connection refused") }.completeTurn(identity, "{}"))
        assertNull(client { throw ConnectException("Connection refused") }.streamTurn(identity, "{}"))
        assertEquals(emptyList(), questions)
    }

    @Test
    fun `a turn whose answer doesn't come is asked about under the id it was asked for with, and is the caller's when nobody has it`() = runBlocking {
        for (start in noAnswers) {
            seen.clear()
            val engine = silent(start) { respond("", HttpStatusCode.NoContent) }
            assertNull(engine.streamTurn(identity, "{}"))
            assertNull(engine.completeTurn(identity, "{}"))
            assertEquals(listOf("/turns/generate-text-stream", "/turns/generate-text"), starts.map { it.url.encodedPath }, "each turn is asked of the engine once")
            assertEquals(starts.map { "/turns/runs/${it.url.parameters["runId"]}/withdraw" }, questions.map { it.url.encodedPath })
            assertEquals(2, starts.map { it.url.parameters["runId"] }.toSet().size)
            assertEquals(setOf("CU-1"), questions.map { it.headers["X-Customer-Id"] }.toSet())
        }
    }

    @Test
    fun `a turn that the engine has all the same is not the caller's`() = runBlocking {
        for (start in noAnswers) {
            seen.clear()
            val engine = silent(start) { respond("", HttpStatusCode.OK, headersOf("X-Conversation-Id" to listOf("CONV-E"), "X-Response-Message-Id" to listOf("RESP-E"))) }
            val stream = assertNotNull(engine.streamTurn(identity, "{}"))
            assertEquals("RESP-E", stream.headers.entries.first { it.key.equals("X-Response-Message-Id", true) }.value)
            assertEquals("{\"t\":\"done\",\"status\":\"ok\"}\n", stream.body.toList().joinToString(""))
            val followed = seen.last()
            assertEquals("/turns/runs/${starts.single().url.parameters["runId"]}/stream" to "0", followed.url.encodedPath to followed.url.parameters["fromSeq"])

            val lost = assertFailsWith<EngineAnswerLostException> { engine.completeTurn(identity, "{}") }
            assertEquals(mapOf("conversationId" to "CONV-E"), lost.params)
            assertEquals(2, starts.size)
        }
    }

    @Test
    fun `a turn of the engine whose stream can't be had says where to look`() = runBlocking {
        val engine = engine { request ->
            if (request.url.encodedPath.endsWith("/withdraw")) respond("", HttpStatusCode.OK, headersOf("X-Conversation-Id", "CONV-E")) else respond("", HttpStatusCode.BadGateway)
        }
        val lost = assertFailsWith<EngineAnswerLostException> { engine.streamTurn(identity, "{}") }
        assertEquals(mapOf("conversationId" to "CONV-E"), lost.params)
        assertEquals(1, starts.size)
    }

    @Test
    fun `an engine that comes back within the time is asked again, one that doesn't leaves the turn to nobody`() = runBlocking {
        var asked = 0
        val restarting = silent(noAnswers.last()) {
            when (++asked) {
                1 -> throw ConnectException("Connection refused")
                2 -> respond("{\"code\":\"ENGINE_STARTING\"}", HttpStatusCode.ServiceUnavailable)
                else -> respond("", HttpStatusCode.NoContent)
            }
        }
        assertNull(restarting.streamTurn(identity, "{}"))
        assertEquals(3, asked)

        seen.clear()
        askFor = 50.milliseconds
        val away = silent(noAnswers.last()) { throw IOException("connection reset") }
        for (turn in listOf<suspend () -> Any?>({ away.streamTurn(identity, "{}") }, { away.completeTurn(identity, "{}") })) {
            val lost = assertFailsWith<EngineAnswerLostException> { turn() }
            assertEquals(TurnMessage.TURN_CONNECTION_LOST to emptyMap<String, String>(), lost.serverMessage to lost.params)
        }
        assertEquals(2, starts.size)
    }

    @Test
    fun `an engine that is older than the question answers as before`() = runBlocking {
        val ownId = "eng_CU-1_0123456789abcdef0123456789abcdef"
        val answers = engine { respond(" {\"t\":\"done\",\"status\":\"ok\"}\n", HttpStatusCode.OK, headersOf("X-Engine-Run-Id", ownId)) }
        assertEquals(ownId, assertNotNull(answers.streamTurn(identity, "{}")).headers.entries.first { it.key.equals("X-Engine-Run-Id", true) }.value)

        val fails = silent(noAnswers.first()) { respond("{\"detail\":\"Not Found\"}", HttpStatusCode.NotFound) }
        assertNull(fails.streamTurn(identity, "{}"))
        assertNull(fails.completeTurn(identity, "{}"))
    }

    @Test
    fun `the answer comes behind the spaces that kept its connection open`() = runBlocking {
        assertEquals("{\"results\":[]}", client(HttpStatusCode.OK, "   {\"results\":[]}").completeTurn(EngineIdentity("CU-1"), "{}"))
    }

    @Test
    fun `an answer that breaks off once the engine took the turn is a failure, not a turn for the Kotlin path`() = runBlocking {
        fun brokenOff(sent: String, headers: Headers = headersOf("X-Conversation-Id", "CONV-E")) = client {
            val body = ByteChannel()
            body.writeStringUtf8(sent)
            body.flush()
            body.cancel(IOException("connection reset"))
            respond(body, HttpStatusCode.OK, headers)
        }
        fun ended(sent: String) = client { respond(sent, HttpStatusCode.OK, headersOf("X-Conversation-Id", "CONV-E")) }
        for (engine in listOf(brokenOff("  "), brokenOff("  {\"results\":[{\"te"), ended("  "), ended("  {\"results\":[{\"te"))) {
            val lost = assertFailsWith<EngineAnswerLostException> { engine.completeTurn(EngineIdentity("CU-1"), "{}") }
            assertEquals(TurnMessage.TURN_CONNECTION_LOST, lost.serverMessage)
            assertEquals(mapOf("conversationId" to "CONV-E"), lost.params)
        }
        val nameless = assertFailsWith<EngineAnswerLostException> { brokenOff(" ", headersOf()).completeTurn(EngineIdentity("CU-1"), "{}") }
        assertEquals(emptyMap(), nameless.params)
        assertEquals(5, seen.size)
    }

    @Test
    fun `a caller that is cancelled hears of its cancellation only`() = runBlocking {
        val asked = CompletableDeferred<Unit>()
        val engine = client {
            asked.complete(Unit)
            respond(ByteChannel(), HttpStatusCode.OK, headersOf("X-Conversation-Id", "CONV-E"))
        }
        var heard: Throwable? = null
        val turn = launch(Dispatchers.IO) {
            try {
                engine.completeTurn(EngineIdentity("CU-1"), "{}")
            } catch (e: Throwable) {
                heard = e
                throw e
            }
        }
        withTimeout(10_000) { asked.await() }
        turn.cancelAndJoin()
        assertIs<CancellationException>(heard)
        Unit
    }
}
