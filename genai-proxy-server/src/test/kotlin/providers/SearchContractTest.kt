package com.genflowly.providers

import com.genflowly.service.IndexHits
import com.genflowly.service.found
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.client.plugins.HttpTimeout
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

/**
 * The engine's `/search` as both sides know it: the request and the answer recorded in `resources/search`, which the
 * engine's `tests/test_search_contract.py` asks of its route and gets from it.
 */
class SearchContractTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun recorded(name: String) = checkNotNull(javaClass.getResource("/search/$name")) { name }.readText()

    private var sent = ""

    private fun answering(name: String) = RetrievalServerClient(
        KotlinLogging.logger("SearchContractTest"),
        json,
        HttpClient(MockEngine { request ->
            sent = request.body.toByteArray().decodeToString()
            respond(recorded(name), HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString()))
        }) { install(HttpTimeout) },
        "http://retrieval-server:5001"
    )

    @Test
    fun `the recorded request is sent and every hit of the recorded answer is read`() = runTest {
        val client = answering("shared_instructions.answer.json")

        val (hits, mode, partFailed) = client.search(
            "CU1", "review sources", topN = 10, types = listOf("instructions"),
            allowedFrom = mapOf("instructions" to mapOf("CU2" to listOf("INS-words"), "CU1" to listOf("INS-both", "INS-meaning")))
        )

        assertEquals(json.parseToJsonElement(recorded("shared_instructions.request.json")), json.parseToJsonElement(sent))
        assertEquals("hybrid" to false, mode to partFailed)
        assertEquals(
            listOf(Triple("INS-both", "semantic", 0.8), Triple("INS-words", "keyword", null), Triple("INS-meaning", "semantic", 0.75)),
            hits.map { Triple(it.key, it.match, it.score) }
        )
        assertEquals(
            listOf("Reviewer", "sources to review first", "2026-12-01T00:00:00Z", "instructions"),
            listOf(hits[0].title, hits[1].snippet, hits[2].createdAt, hits[2].type)
        )
    }

    @Test
    fun `an answer of the collections says that a part of the search failed`() = runTest {
        val client = answering("part_failed.answer.json")

        val (hits, mode, partFailed) = client.search("CU1", "sight and one meal", topN = 10, types = listOf("instructions"))
        assertEquals(Triple(listOf("INS-2" to "keyword"), null, true), Triple(hits.map { it.key to it.match }, mode, partFailed))

        // What it found says something else by now: that is no "nothing found".
        val found = client.found("CU1", "sight and one meal", 10, listOf("instructions"))
        assertThrows<SearchUnavailableException> { found.shown(10) { emptyFlow<IndexHits.Answer<String>>() }.toList() }
    }
}
