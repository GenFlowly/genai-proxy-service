package com.genflowly.activity.voice

import com.genflowly.Routes
import com.genflowly.config.configureWebSockets
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.service.VoiceSessionService
import io.ktor.client.plugins.websocket.WebSockets as ClientWebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.ktor.websocket.CloseReason
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The voice relay's WebSocket takes frames up to the configured size, and session.init up to its own cap. */
class VoiceSessionLimitsTest {
    private val voice = mockk<VoiceSessionService>(relaxed = true)

    private fun ApplicationTestBuilder.app(maxFrameBytes: Long) {
        install(ContentNegotiation) { json() }
        application { configureWebSockets(maxFrameBytes) }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing { registerVoiceSessionRoutes(mockk(relaxed = true), voice) }
    }

    @Test
    fun `a frame over the limit closes the session before it is read`() = testApplication {
        app(maxFrameBytes = 1024)
        var closed: CloseReason? = null
        createClient { install(ClientWebSockets) }.webSocket(Routes.VOICE_SESSION, request = { headers.append("Authorization", "Bearer gfy_test") }) {
            send(Frame.Text("x".repeat(4096)))
            closed = withTimeout(10_000) { closeReason.await() }
        }
        assertEquals(CloseReason.Codes.TOO_BIG.code, closed?.code)
        coVerify(exactly = 0) { voice.initSession(any(), any()) }
    }

    @Test
    fun `an oversized session init is refused without being parsed`() = testApplication {
        app(maxFrameBytes = 256 * 1024)
        var reply: String? = null
        createClient { install(ClientWebSockets) }.webSocket(Routes.VOICE_SESSION, request = { headers.append("Authorization", "Bearer gfy_test") }) {
            send(Frame.Text("""{"type":"session.init","pad":"${"p".repeat(MAX_INIT_FRAME_BYTES)}"}"""))
            reply = (withTimeout(10_000) { incoming.receive() } as Frame.Text).readText()
        }
        assertTrue("\"code\":\"REQUEST_TOO_LARGE\"" in reply.orEmpty(), reply)
        coVerify(exactly = 0) { voice.initSession(any(), any()) }
    }
}
