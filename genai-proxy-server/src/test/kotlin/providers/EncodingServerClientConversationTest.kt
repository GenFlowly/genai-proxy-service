package com.genflowly.providers

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.models.encoding.EncodingConversationData
import com.genflowly.models.encoding.EncodingSaveConversationRequest
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandler
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.mockk.mockk
import io.mockk.slot
import io.mockk.verify
import java.io.IOException
import java.time.Instant
import java.util.Date
import kotlinx.coroutines.test.runTest
import mu.KLogger
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * The caller decides what to do with an exchange the encoding API didn't
 * take, so the call reports the status it got. A 4xx is a warning that says
 * how long the user's token had left; the token itself is never logged.
 */
class EncodingServerClientConversationTest {

    private val logger = mockk<KLogger>(relaxed = true)

    private fun client(handler: MockRequestHandler) = EncodingServerClient(
        HttpClient(MockEngine(handler)) { install(ContentNegotiation) { json() } },
        logger,
        "http://encoding-server"
    )

    private val request = EncodingSaveConversationRequest(
        client = "web",
        modelType = "voyage",
        modelName = "voyage-4-large",
        data = EncodingConversationData(
            conversation_key = "C1", conversationKey = "C1",
            message_key = "A1", messageKey = "A1",
            text = "User: What can I deduct?\nAssistant: Home office costs.",
            title = "", created_at = "2026-12-16T01:47:28Z", createdAt = "2026-12-16T01:47:28Z"
        )
    )

    private fun token(expiresAt: Instant) = JWT.create()
        .withClaim("azp", "web-app-client")
        .withExpiresAt(Date.from(expiresAt))
        .sign(Algorithm.HMAC256("test-secret"))

    private fun warning(): String {
        val message = slot<() -> Any?>()
        verify(exactly = 1) { logger.warn(capture(message)) }
        return message.captured().toString()
    }

    @Test
    fun `an accepted exchange reports its status`() = runTest {
        val client = client { respond("{}", HttpStatusCode.Accepted) }

        assertEquals(202, client.encodeConversation(request, token(Instant.now().plusSeconds(600))))
        verify(exactly = 0) { logger.warn(any<() -> Any?>()) }
        verify(exactly = 0) { logger.error(any<() -> Any?>()) }
    }

    @Test
    fun `a rejected token is a warning that says it had expired`() = runTest {
        val expired = token(Instant.now().minusSeconds(30))
        val client = client { respond("""{"message":"Unauthorized"}""", HttpStatusCode.Unauthorized) }

        assertEquals(401, client.encodeConversation(request, expired))

        val line = warning()
        assertTrue(line.contains("401 Unauthorized"), line)
        assertTrue(line.contains("from web-app-client expired"), line)
        assertFalse(line.contains(expired), "the token itself must not be logged")
        verify(exactly = 0) { logger.error(any<() -> Any?>()) }
    }

    @Test
    fun `a rejected token that was still valid says how long it had left`() = runTest {
        val client = client { respond("""{"message":"Unauthorized"}""", HttpStatusCode.Unauthorized) }

        client.encodeConversation(request, token(Instant.now().plusSeconds(90)))

        assertTrue(Regex("from web-app-client expires in (8\\d|90)s").containsMatchIn(warning()))
    }

    @Test
    fun `a bearer that isn't a JWT is never sent, and never logged`() = runTest {
        var called = false
        val client = client { called = true; respond("""{"message":"Unauthorized"}""", HttpStatusCode.Unauthorized) }

        assertNull(client.encodeConversation(request, "gfy_developer_key"))

        // A developer key stays in the proxy (UA-511).
        assertFalse(called)
        verify(exactly = 0) { logger.warn(any<() -> Any?>()) }
    }

    @Test
    fun `a server error is still an error`() = runTest {
        val client = client { respond("bad gateway", HttpStatusCode.BadGateway) }

        assertEquals(502, client.encodeConversation(request, token(Instant.now().plusSeconds(600))))
        verify(exactly = 1) { logger.error(any<() -> Any?>()) }
        verify(exactly = 0) { logger.warn(any<() -> Any?>()) }
    }

    @Test
    fun `no answer reports no status`() = runTest {
        val client = client { throw IOException("connection reset") }

        assertNull(client.encodeConversation(request, token(Instant.now().plusSeconds(600))))
        verify(exactly = 1) { logger.error(any<Throwable>(), any<() -> Any?>()) }
    }
}
