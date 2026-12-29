package providers

import com.genflowly.messages.TurnMessage
import com.genflowly.providers.EngineAnswerLostException
import com.genflowly.providers.EngineIdentity
import com.genflowly.providers.EngineTurnsClient
import com.genflowly.providers.retryServerErrorsButEngineRefusals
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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * UA-584: the proxy reaches the engine's turn route with the identity in
 * headers and the web app's body as it came, and relays the stream as it
 * arrives, without the engine's own heartbeat.
 */
class EngineTurnsClientTest {

    private val seen = mutableListOf<HttpRequestData>()

    private fun client(status: HttpStatusCode, body: String) = client { respond(body, status, headersOf("X-Response-Message-Id", "RESP-1")) }

    private fun client(answer: suspend MockRequestHandleScope.() -> HttpResponseData) = EngineTurnsClient(
        KotlinLogging.logger {},
        HttpClient(MockEngine { request ->
            seen += request
            answer()
        }) {
            install(HttpRequestRetry) {
                retryServerErrorsButEngineRefusals(maxRetries = 3)
                constantDelay(millis = 1)
            }
            install(HttpTimeout)
        },
        "http://retrieval-server:5001",
        CoroutineScope(SupervisorJob() + Dispatchers.IO),
    )

    @Test
    fun `a stream that answers hands back its headers and body`() = runBlocking {
        val stream = assertNotNull(client(HttpStatusCode.OK, " {\"t\":\"c\",\"v\":\"café\"}\n{\"t\":\"done\",\"status\":\"ok\"}\n")
            .streamTurn(EngineIdentity("CU-1", "REACT_APP", "runner-1"), "{\"prompt\":{}}"))
        assertEquals("RESP-1", stream.headers.entries.first { it.key.equals("X-Response-Message-Id", true) }.value)
        assertEquals("{\"t\":\"c\",\"v\":\"café\"}\n{\"t\":\"done\",\"status\":\"ok\"}\n", stream.body.toList().joinToString(""))
        val request = seen.single()
        assertEquals("/turns/generate-text-stream", request.url.encodedPath)
        assertEquals("CU-1", request.headers["X-Customer-Id"])
        assertEquals("REACT_APP", request.headers["X-Client-App"])
        assertEquals("runner-1", request.headers["X-Runner-Id"])
    }

    @Test
    fun `a refusal or an engine that isn't up is no stream`() = runBlocking {
        assertNull(client(HttpStatusCode.ServiceUnavailable, "{\"code\":\"ENGINE_STARTING\"}").streamTurn(EngineIdentity("CU-1"), "{}"))
        assertNull(client(HttpStatusCode.NotFound, "").reattach(EngineIdentity("CU-1"), "eng_CU-1_x", 3))
        assertNull(client(HttpStatusCode.Forbidden, "{}").completeTurn(EngineIdentity("CU-1"), "{}"))
        assertNull(client { throw IOException("connection refused") }.completeTurn(EngineIdentity("CU-1"), "{}"))
    }

    @Test
    fun `a turn is asked of the engine once, whatever it answers`() = runBlocking {
        val failing = client(HttpStatusCode.InternalServerError, "Internal Server Error")
        assertNull(failing.completeTurn(EngineIdentity("CU-1"), "{}"))
        assertNull(failing.streamTurn(EngineIdentity("CU-1"), "{}"))
        assertEquals(listOf("/turns/generate-text", "/turns/generate-text-stream"), seen.map { it.url.encodedPath })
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
