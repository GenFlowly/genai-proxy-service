package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpTimeout
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import java.time.Instant
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The encode routes refuse a PAYGO FREE customer at a cap with 429 and
 * LIMIT_REACHED: the exception says when the embed can succeed, and is not
 * permanent, so the memory or exchange stays queued for after the reset.
 */
class RetrievalServerClientEncodeLimitTest {

    private val limitBody =
        """{"error":"You've reached the free plan's usage limit. It resets at 2026-12-17T00:00:00Z.","code":"LIMIT_REACHED","params":{"cap":"daily_usd","resetsAt":"2026-12-17T00:00:00Z"}}"""

    private fun client(status: HttpStatusCode, body: String, vararg headers: Pair<String, String>) = RetrievalServerClient(
        KotlinLogging.logger("RetrievalServerClientEncodeLimitTest"),
        Json { ignoreUnknownKeys = true },
        HttpClient(MockEngine {
            respond(body, status, headersOf(*(headers.map { it.first to listOf(it.second) } +
                (HttpHeaders.ContentType to listOf("application/json"))).toTypedArray()))
        }) { install(HttpTimeout) },
        "http://retrieval-server:5001"
    )

    @Test
    fun `a memory refused at a cap is retried at the reset`() = runTest {
        val e = assertFailsWith<VectorEncodeException> {
            client(HttpStatusCode.TooManyRequests, limitBody, HttpHeaders.RetryAfter to "3600")
                .encodeMemoryVector("CU1", "MEM#a", "Lives in Seattle.", "t", "c", "voyage", "voyage-3.5")
        }
        assertEquals(429, e.status)
        assertFalse(e.permanent)
        assertEquals(Instant.parse("2026-12-17T00:00:00Z"), e.retryAt)
    }

    @Test
    fun `an exchange refused at a cap is retried at the reset`() = runTest {
        val e = assertFailsWith<VectorEncodeException> {
            client(HttpStatusCode.TooManyRequests, limitBody)
                .encodeConversationVector("CU1", "CONV1", "MSG2", "User: hi", "t", "web", "voyage", "voyage-3.5")
        }
        assertEquals(Instant.parse("2026-12-17T00:00:00Z"), e.retryAt)
    }

    @Test
    fun `a missing setting is still permanent, with no retry time`() = runTest {
        val e = assertFailsWith<VectorEncodeException> {
            client(HttpStatusCode.Conflict, """{"detail":"No vector DB configured"}""")
                .encodeMemoryVector("CU1", "MEM#a", "x", "t", "c", null, null)
        }
        assertTrue(e.permanent)
        assertNull(e.retryAt)
    }

    @Test
    fun `a 429 without the code falls back to Retry-After, and anything else has no retry time`() {
        val now = Instant.parse("2026-12-16T12:00:00Z")
        assertEquals(now.plusSeconds(120), retryAtOf(HttpStatusCode.TooManyRequests, "busy", "120", now))
        assertEquals(now.plusSeconds(120), retryAtOf(HttpStatusCode.TooManyRequests, """{"code":"LIMIT_REACHED","params":{"resetsAt":"soon"}}""", "120", now))
        assertNull(retryAtOf(HttpStatusCode.TooManyRequests, "busy", null, now))
        assertNull(retryAtOf(HttpStatusCode.TooManyRequests, "busy", "-5", now))
        assertNull(retryAtOf(HttpStatusCode.InternalServerError, limitBody, "120", now))
    }
}
