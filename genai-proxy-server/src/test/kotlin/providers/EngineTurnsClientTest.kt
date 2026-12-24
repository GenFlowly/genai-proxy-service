package providers

import com.genflowly.providers.EngineIdentity
import com.genflowly.providers.EngineTurnsClient
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * UA-584: the proxy reaches the engine's turn route with the identity in
 * headers and the web app's body as it came, and relays the stream as it
 * arrives, without the engine's own heartbeat.
 */
class EngineTurnsClientTest {

    private val seen = mutableListOf<HttpRequestData>()

    private fun client(status: HttpStatusCode, body: String) = EngineTurnsClient(
        KotlinLogging.logger {},
        HttpClient(MockEngine { request ->
            seen += request
            respond(body, status, headersOf("X-Response-Message-Id", "RESP-1"))
        }) { install(HttpTimeout) },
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
    }
}
