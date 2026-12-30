package com.genflowly.providers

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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

/**
 * Unified /search: a failed search is never reported as an empty one (L2-001).
 * Any error status, and no answer at all, is a search that isn't available.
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
        // Ktor hands over the cause of a cancellation in its place.
        for (cause in listOf(CancellationException("gone"), CancellationException("gone", IOException("connection closed")))) {
            val begun = CompletableDeferred<Unit>()
            val (client, _) = failing { begun.complete(Unit); awaitCancellation() }
            var outcome: Throwable? = null
            val search = launch(Dispatchers.Default) { outcome = runCatching { client.search() }.exceptionOrNull() }
            begun.await()
            search.cancel(cause)
            search.join()
            assertTrue(outcome is CancellationException, outcome.toString())
        }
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
