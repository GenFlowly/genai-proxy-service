package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * UA-679: the engine acts only for the signed X-Customer-Id and refuses a
 * body that names anyone else, so every call that names a customer in its
 * body sends that customer as the header too.
 */
class RetrievalServerClientCustomerHeaderTest {

    private val seen = mutableListOf<Pair<HttpRequestData, String>>()

    private val client = RetrievalServerClient(
        KotlinLogging.logger("RetrievalServerClientCustomerHeaderTest"),
        Json { ignoreUnknownKeys = true },
        HttpClient(MockEngine { request ->
            seen += request to String(request.body.toByteArray())
            respond("{}", HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
        }) { install(HttpTimeout) },
        "http://retrieval-server:5001",
    )

    /** Every customer_id the body names: at its top level and in its vendor entries. */
    private fun namedCustomers(body: String): List<String> {
        val root = runCatching { Json.parseToJsonElement(body) as? JsonObject }.getOrNull() ?: return emptyList()
        val top = listOfNotNull((root["customer_id"] as? JsonPrimitive)?.contentOrNull)
        val nested = (root["vendors"] as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.get("customer_id") as? JsonPrimitive)?.contentOrNull }
        return top + nested
    }

    @Test
    fun `every call that names a customer sends it as X-Customer-Id`() = runTest {
        val calls: List<suspend () -> Unit> = listOf(
            { client.retrieveAndGenerate("CU-1", "web", "q", "openai", "m") },
            { client.retrieveAndGenerateStream("CU-1", "web", "q", "openai", "m").toList() },
            { client.executeAgentGraph("GRAPH-1", "CU-1", emptyMap(), "openai", "m") },
            { client.probeEmbeddingModels(listOf("voyage"), "CU-1") },
            { client.validateStoredKey("openai", customerId = "CU-1", storedVendor = "OPENAI") },
            { client.createRealtimeClientSecret("CU-1", "gpt-realtime", "hi", null, null) },
            { client.attachVoiceCall("call_1", "CU-1", null, null, null) },
            { client.sendVoiceCallEvents("call_1", "CU-1", listOf(buildJsonObject {})) },
            { client.voiceCallStatus("call_1", "CU-1") },
            { client.detachVoiceCall("call_1", "CU-1") },
            { client.deleteNoteVectors("CU-1", "NOTE-1") },
            { client.search("CU-1", "q", topN = 3, types = listOf("memory")) },
            { client.deleteInstructionVectors("CU-1", "INS-1") },
            { client.deletePartVectors("CU-1", "PRT-1") },
            { client.encodeMemoryVector("CU-1", "MEM-1", "v", "t", "2026-12-24T00:00:00Z", null, null) },
            { client.encodeConversationVector("CU-1", "C1", "M1", "text", "2026-12-24T00:00:00Z", "web", null, null) },
            { client.deleteMemoryVectors("CU-1", "MEM-1") },
            { client.deleteConversationVectors("CU-1", "C1") },
            { client.deleteCustomerVectors("CU-1") },
        )
        calls.forEach { call -> runCatching { call() } }
        assertEquals(calls.size, seen.size)
        seen.forEach { (request, body) ->
            val named = namedCustomers(body)
            assertTrue(named.isNotEmpty(), request.url.encodedPath)
            named.forEach { assertEquals(it, request.headers["X-Customer-Id"], request.url.encodedPath) }
            assertEquals(null, request.headers["X-Service-Scope"], request.url.encodedPath)
        }
    }

    @Test
    fun `only the calls that open platform-wide secrets ask for the admin scope`() = runTest {
        runCatching { client.checkVectorDbCluster("SAK-1") }
        runCatching { client.fetchModelMetadata(listOf(com.genflowly.service.CatalogKey(com.genflowly.models.AIVendor.OPENAI, "SAK-2"))) }
        runCatching { client.validateStoredKey("openai", platformKeyId = "SAK-3") }
        runCatching { client.validateStoredKey("openai", customerId = "CU-1", storedVendor = "OPENAI") }
        runCatching { client.getProviderCatalog() }
        assertEquals(listOf<String?>("admin", "admin", "admin", null, null), seen.map { (request, _) -> request.headers["X-Service-Scope"] })
    }

    @Test
    fun `the platform-secret calls are made only by the system key and catalog services`() {
        val callers = java.io.File("src/main/kotlin").walk()
            .filter { it.isFile && it.extension == "kt" && it.name != "RetrievalServerClient.kt" }.filter { file ->
            val text = file.readText()
            ".checkVectorDbCluster(" in text || ".fetchModelMetadata(" in text ||
                Regex("""validateStoredKey\([^)]*platformKeyId""").containsMatchIn(text)
        }.map { it.name }.toSet()
        assertEquals(setOf("SystemApiKeyService.kt", "ModelCatalogService.kt"), callers)
    }

    @Test
    fun `a call that names no customer sends none`() = runTest {
        runCatching { client.validateStoredKey("openai", platformKeyId = "SK-1") }
        runCatching { client.getProviderCatalog() }
        assertEquals(2, seen.size)
        seen.forEach { (request, _) -> assertEquals(null, request.headers["X-Customer-Id"], request.url.encodedPath) }
    }
}
