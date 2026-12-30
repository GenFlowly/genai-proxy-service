package com.genflowly.providers

import com.genflowly.messages.PaygoMessage
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpRequestRetry
import io.ktor.client.plugins.HttpRequestTimeoutException
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.HttpTimeoutCapability
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import java.io.IOException
import java.net.ConnectException
import java.nio.channels.UnresolvedAddressException
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

/**
 * Unified /search: a failed search is never reported as an empty one (L2-001).
 * A PAYGO refusal (a FREE cap, no platform key) is relayed with its code; any
 * other error status is a generic failure.
 */
class RetrievalServerClientSearchErrorTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun client(status: HttpStatusCode, body: String) = RetrievalServerClient(
        KotlinLogging.logger("RetrievalServerClientSearchErrorTest"),
        json,
        HttpClient(MockEngine {
            respond(body, status, headersOf(HttpHeaders.ContentType, "application/json"))
        }) { install(HttpTimeout) },
        "http://retrieval-server:5001"
    )

    private suspend fun RetrievalServerClient.search() = search("CU-1", "tests", topN = 10, types = listOf("conversation"))

    @Test
    fun `a search is asked for once, as an engine without an index answers at once`() = runTest {
        for (status in listOf(HttpStatusCode.ServiceUnavailable, HttpStatusCode.InternalServerError)) {
            var asked = 0
            val http = HttpClient(MockEngine {
                asked++
                respond("""{"detail":{"code":"SEARCH_UNAVAILABLE"}}""", status, headersOf(HttpHeaders.ContentType, "application/json"))
            }) {
                install(HttpRequestRetry) {
                    retryServerErrorsButEngineRefusals(maxRetries = 3)
                    constantDelay(millis = 1)
                }
            }
            val client = RetrievalServerClient(KotlinLogging.logger("RetrievalServerClientSearchErrorTest"), json, http, "http://retrieval-server:5001")
            assertEquals(status.value, assertThrows<SearchUnavailableException> { client.search() }.status)
            assertEquals(1, asked)
        }
    }

    private fun failing(timeoutMillis: Long? = null, fail: suspend () -> Unit): Pair<RetrievalServerClient, () -> Int> {
        var asked = 0
        val http = HttpClient(MockEngine {
            asked++
            timeoutMillis?.let { limit -> assertEquals(limit, it.getCapabilityOrNull(HttpTimeoutCapability)?.requestTimeoutMillis) }
            fail()
            respond("{}")
        }) {
            install(HttpRequestRetry) {
                retryServerErrorsButEngineRefusals(maxRetries = 3)
                constantDelay(millis = 1)
            }
            install(HttpTimeout) { requestTimeoutMillis = 60_000 }
        }
        return RetrievalServerClient(KotlinLogging.logger("RetrievalServerClientSearchErrorTest"), json, http, "http://retrieval-server:5001") to { asked }
    }

    @Test
    fun `an engine that can't be reached is a search that isn't available, asked for once`() = runTest {
        for (failure in listOf(ConnectException("refused"), IOException("reset"), UnresolvedAddressException())) {
            val (client, asked) = failing { throw failure }
            assertEquals(502, assertThrows<SearchUnavailableException>(failure.toString()) { client.search() }.status)
            assertEquals(1, asked())
        }
    }

    @Test
    fun `a search without an answer ends soon after the engine's own limit of 20 s`() = runTest {
        val (client, asked) = failing(timeoutMillis = 25_000) { throw HttpRequestTimeoutException("http://retrieval-server:5001/search", 25_000) }
        assertEquals(504, assertThrows<SearchUnavailableException> { client.search() }.status)
        assertEquals(1, asked())
    }

    @Test
    fun `a search whose caller is gone is cancelled, not failed`() = runTest {
        val (client, _) = failing { awaitCancellation() }
        var outcome: Throwable? = null
        val search = launch(Dispatchers.Default) { outcome = runCatching { client.search() }.exceptionOrNull() }
        withContext(Dispatchers.Default) { delay(100) }
        search.cancelAndJoin()
        assertTrue(outcome is CancellationException, outcome.toString())
    }

    @Test
    fun `a FREE cap refusal is relayed with its checked params and the wait until the reset`() = runTest {
        val resetsAt = Instant.now().plusSeconds(7200).truncatedTo(ChronoUnit.SECONDS)
        for ((status, body) in listOf(
            HttpStatusCode.TooManyRequests to
                """{"error":"limit","code":"LIMIT_REACHED","params":{"cap":"daily_usd","resetsAt":"$resetsAt","extra":"x"}}""",
            HttpStatusCode.Conflict to
                """{"detail":{"error_type":"embedding_key_missing","message":"limit","code":"LIMIT_REACHED","params":{"cap":"daily_usd","resetsAt":"$resetsAt"}}}""",
        )) {
            val refusal = assertThrows<SearchRefusedException>(body) { client(status, body).search() }
            assertEquals(HttpStatusCode.TooManyRequests, refusal.status)
            assertEquals(PaygoMessage.LIMIT_REACHED, refusal.serverMessage)
            assertEquals(mapOf("cap" to "daily_usd", "resetsAt" to resetsAt.toString()), refusal.params)
            assertTrue(refusal.retryAfterSeconds!! in 7100..7200, refusal.retryAfterSeconds.toString())
        }
    }

    @Test
    fun `no platform key is relayed as a 503, and a refusal with bad params is not relayed`() = runTest {
        val noKey = assertThrows<SearchRefusedException> {
            client(HttpStatusCode.ServiceUnavailable, """{"error":"none","code":"NO_PLATFORM_KEY"}""").search()
        }
        assertEquals(HttpStatusCode.ServiceUnavailable, noKey.status)
        assertEquals(PaygoMessage.NO_PLATFORM_KEY, noKey.serverMessage)
        assertEquals(emptyMap<String, String>(), noKey.params)

        assertNull(searchRefusalOf("""{"code":"LIMIT_REACHED","params":{"cap":"<script>","resetsAt":"2026-12-17T00:00:00Z"}}""", null))
        assertNull(searchRefusalOf("""{"code":"LIMIT_REACHED","params":{"cap":"daily_usd","resetsAt":"soon"}}""", null))
        assertEquals(1L, searchRefusalOf("""{"code":"LIMIT_REACHED","params":{"cap":"daily_usd","resetsAt":"2020-01-01T00:00:00Z"}}""", null)?.retryAfterSeconds)
    }

    @Test
    fun `other error statuses are a failure, not an empty result`() = runTest {
        for ((status, body) in listOf(
            HttpStatusCode.InternalServerError to """{"detail":"Search failed"}""",
            HttpStatusCode.BadRequest to """{"detail":"customer_id and query are required"}""",
            HttpStatusCode.Conflict to """{"detail":"Conflict"}""",
            HttpStatusCode.ServiceUnavailable to """{"detail":{"code":"SEARCH_UNAVAILABLE"}}""",
            HttpStatusCode.BadGateway to "not json"
        )) {
            val error = assertThrows<SearchUnavailableException>(body) { client(status, body).search() }
            assertEquals(status.value, error.status)
        }
    }

    @Test
    fun `a successful search returns its hits`() = runTest {
        val answer = client(
            HttpStatusCode.OK,
            """{"results":[{"type":"notes","key":"N-1","score":0.8,"snippet":"s","title":"t","matched_chunks":2}]}"""
        ).search()
        assertEquals(listOf("N-1"), answer.hits.map { it.key })
        assertEquals(2, answer.hits.single().matchedChunks)
    }

    @Test
    fun `a hit that only its words found has no score and is returned with the others`() = runTest {
        val hits = client(
            HttpStatusCode.OK,
            """{"results":[{"type":"conversation","key":"C-1","score":0.8,"snippet":"s","title":"t","match":"semantic"},""" +
                """{"type":"conversation","key":"C-2","score":null,"snippet":"s","title":"t","match":"keyword"},""" +
                """{"type":"parts","key":"P-1","snippet":"s","title":"t","match":"keyword"}]}"""
        ).search().hits
        assertEquals(listOf("C-1" to 0.8, "C-2" to null, "P-1" to null), hits.map { it.key to it.score })
        assertEquals(listOf("semantic", "keyword", "keyword"), hits.map { it.match })
    }
}
