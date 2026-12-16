package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * /retrieve on a platform key: the request carries the key in
 * llm_credentials, as for a customer's own key, plus the key's id; and a
 * non-streamed turn that failed keeps the error text, so a rejected or
 * rate-limited platform key can be told apart.
 */
class RetrievalServerClientPlatformKeyTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val requests = mutableListOf<HttpRequestData>()

    private fun client(status: HttpStatusCode, body: String, contentType: String = "application/json") = RetrievalServerClient(
        KotlinLogging.logger("RetrievalServerClientPlatformKeyTest"),
        json,
        HttpClient(MockEngine { request ->
            requests += request
            respond(body, status, headersOf(HttpHeaders.ContentType, contentType))
        }) { install(HttpTimeout) },
        "http://retrieval-server:5001"
    )

    private fun sentBody() = Json.parseToJsonElement((requests.single().body as TextContent).text).jsonObject

    @Test
    fun `a streamed turn on a platform key sends the key and its id`() = runTest {
        client(HttpStatusCode.OK, "data: {\"content\":\"hi\"}\n\ndata: [DONE]\n\n", "text/event-stream").retrieveAndGenerateStream(
            customerId = "c", client = "web", query = "q",
            llmCredentials = mapOf("openai_api_key" to "plain-key"), llmProvider = "openai", llmModel = "m",
            platformKeyId = "SK-1",
        ).toList()

        val body = sentBody()
        assertEquals("SK-1", body["platform_key_id"]?.jsonPrimitive?.content)
        assertEquals("plain-key", body["llm_credentials"]?.jsonObject?.get("openai_api_key")?.jsonPrimitive?.content)
    }

    @Test
    fun `a turn on the customer's own key sends no id`() = runTest {
        client(HttpStatusCode.OK, """{"customer_id":"c","generated_response":"hi","usage":{}}""").retrieveAndGenerate(
            customerId = "c", client = "web", query = "q",
            llmCredentials = mapOf("openai_api_key" to "sk-own"), llmProvider = "openai", llmModel = "m",
        )

        assertFalse(sentBody().containsKey("platform_key_id"))
    }

    @Test
    fun `a failed non-streamed turn keeps its error text`() = runTest {
        val failed = client(HttpStatusCode.InternalServerError, """{"detail":"Graph error: AuthenticationError: 401"}""").retrieveAndGenerate(
            customerId = "c", client = "web", query = "q",
            llmCredentials = mapOf("openai_api_key" to "plain-key"), llmProvider = "openai", llmModel = "m", platformKeyId = "SK-1",
        )
        assertNull(failed.text)
        assertTrue(failed.failure!!.startsWith("500 "), failed.failure)
        assertTrue("AuthenticationError: 401" in failed.failure!!)
        assertEquals("SK-1", sentBody()["platform_key_id"]?.jsonPrimitive?.content)

        requests.clear()
        val errored = client(HttpStatusCode.OK, """{"customer_id":"c","generated_response":null,"error":"RateLimitError: 429","usage":{}}""").retrieveAndGenerate(
            customerId = "c", client = "web", query = "q",
            llmCredentials = mapOf("openai_api_key" to "plain-key"), llmProvider = "openai", llmModel = "m",
        )
        assertEquals("RateLimitError: 429", errored.failure)
    }
}
