package com.genflowly.providers

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.models.encoding.EncodingConversationData
import com.genflowly.models.encoding.EncodingSaveConversationRequest
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.serialization.kotlinx.json.json
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KLogger
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import kotlin.test.Test

/**
 * Only a signed-in user's token (a JWT) goes to the encoding API (UA-511). A
 * developer's gfy_ key never leaves the proxy: its JWT authorizer refuses it
 * anyway, and sending it would hand a long-lived key to a second service.
 */
class EncodingServerClientDeveloperKeyTest {

    private val requests = mutableListOf<HttpRequestData>()
    private val client = EncodingServerClient(
        HttpClient(MockEngine { request -> requests += request; respond("{}") }) { install(ContentNegotiation) { json() } },
        mockk<KLogger>(relaxed = true),
        "http://encoding-server",
    )

    // Joined at run time: no key-shaped literal in the source.
    private val developerKey = "gfy_" + "dev0123456789abcdefghijklmn"
    private val userToken = JWT.create().withClaim("azp", "web-app-client").sign(Algorithm.HMAC256("test-secret"))

    private val exchange = EncodingSaveConversationRequest(
        client = "api",
        modelType = "voyage",
        modelName = "voyage-4-large",
        data = EncodingConversationData(
            conversation_key = "C1", conversationKey = "C1", message_key = "A1", messageKey = "A1",
            text = "User: hi\nAssistant: hello", title = "", created_at = "2026-12-23T00:00:00Z", createdAt = "2026-12-23T00:00:00Z",
        ),
    )

    @Test
    fun `a developer key is never sent`() = runTest {
        assertNull(client.encodeConversation(exchange, developerKey))
        client.ensureCollections("CU1", "Bearer $developerKey")
        assertTrue(requests.isEmpty(), requests.toString())
    }

    @Test
    fun `a user's token is sent as before`() = runTest {
        assertEquals(200, client.encodeConversation(exchange, userToken))
        client.ensureCollections("CU1", "Bearer $userToken")
        assertEquals(2, requests.size)
        requests.forEach { assertEquals("Bearer $userToken", it.headers[HttpHeaders.Authorization]) }
    }

    @Test
    fun `only a JWT counts as a user's token`() {
        assertTrue(EncodingServerClient.isUserToken(userToken))
        assertTrue(EncodingServerClient.isUserToken("Bearer $userToken"))
        assertFalse(EncodingServerClient.isUserToken(developerKey))
        assertFalse(EncodingServerClient.isUserToken(null))
        assertFalse(EncodingServerClient.isUserToken(""))
    }
}
