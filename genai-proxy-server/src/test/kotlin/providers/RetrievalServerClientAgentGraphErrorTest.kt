package com.genflowly.providers

import com.genflowly.service.KeyFailure
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A request-agent run that ended in error answers 200 with the error as data
 * and `generated_response` null (UA-500): the result is a failure carrying
 * that error, never the word "null" as text. The platform key the run runs
 * on travels by id (UA-506).
 */
class RetrievalServerClientAgentGraphErrorTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val requests = mutableListOf<HttpRequestData>()

    private fun client(body: String, status: HttpStatusCode = HttpStatusCode.OK) = RetrievalServerClient(
        KotlinLogging.logger("RetrievalServerClientAgentGraphErrorTest"),
        json,
        HttpClient(MockEngine { request ->
            requests += request
            respond(body, status, headersOf(HttpHeaders.ContentType, "application/json"))
        }) { install(HttpTimeout) },
        "http://retrieval-server:5001"
    )

    private fun sentBody() = Json.parseToJsonElement((requests.single().body as TextContent).text).jsonObject

    @Test
    fun `a run that ended in error is a failure with the error text, not the text null`() = runTest {
        val result = client(
            """{"generated_response":null,"error":"The provider returned an error (openai): model not found",""" +
                """"error_type":"provider_error","code":"TURN_PROVIDER_ERROR","params":{"provider":"openai"},"usage":{}}"""
        ).executeAgentGraph("GRP1", "CU1", emptyMap(), "openai", "gpt-4", durable = true)

        assertNull(result.text)
        assertEquals("The provider returned an error (openai): model not found", result.failure)
        assertFalse(result.modelGone)
    }

    @Test
    fun `only the engine's own word says that the model is gone, on a 200 and on a 500`() = runTest {
        suspend fun gone(body: String, status: HttpStatusCode = HttpStatusCode.OK) =
            client(body, status).executeAgentGraph("GRP1", "CU1", emptyMap(), "openai", "gpt-4").modelGone

        assertTrue(gone("""{"generated_response":null,"error":"x","model_gone":true,"usage":{}}"""))
        assertTrue(gone("""{"detail":{"code":"ENGINE_GRAPH_FAILED","model_gone":true}}""", HttpStatusCode.InternalServerError))
        assertFalse(gone("""{"detail":{"code":"ENGINE_GRAPH_FAILED","model_gone":false}}""", HttpStatusCode.InternalServerError))
        assertFalse(gone("""{"detail":"graph GRP1 not found"}""", HttpStatusCode.NotFound))
        assertFalse(gone("<html>404 model_gone</html>", HttpStatusCode.BadGateway))
    }

    @Test
    fun `the engine's word says what the failure means for the key, and an older engine's text does`() = runTest {
        val failed = HttpStatusCode.InternalServerError
        for ((status, body, expected) in listOf(
            Triple(failed, """{"detail":{"code":"ENGINE_GRAPH_FAILED","key_failure":"rejected"}}""", KeyFailure.REJECTED),
            Triple(failed, """{"detail":{"code":"ENGINE_GRAPH_FAILED","key_failure":"rate_limited"}}""", KeyFailure.RATE_LIMITED),
            Triple(failed, """{"detail":{"code":"ENGINE_GRAPH_FAILED","key_failure":null}}""", KeyFailure.OTHER),
            Triple(failed, """{"detail":{"code":"ENGINE_GRAPH_FAILED","detail":"tool invalid_api_key","key_failure":null}}""", KeyFailure.OTHER),
            Triple(failed, """{"detail":{"code":"ENGINE_GRAPH_FAILED"}}""", KeyFailure.OTHER),
            Triple(failed, """{"detail":"Graph error: AuthenticationError: Error code: 401"}""", KeyFailure.REJECTED),
            // The engine's own refusal of the proxy says nothing about a vendor's key.
            Triple(HttpStatusCode.Unauthorized, """{"detail":"unauthorized"}""", KeyFailure.OTHER),
            Triple(HttpStatusCode.TooManyRequests, """{"detail":"rate limit"}""", KeyFailure.OTHER),
        )) {
            assertEquals(expected, client(body, status).executeAgentGraph("GRP1", "CU1", emptyMap(), "openai", "m", platformKeyId = "SAK-1").keyFailure, "$status $body")
            assertEquals(expected, client(body, status).retrieveAndGenerate("CU1", "REACT_APP", "hi", "openai", "m", platformKeyId = "SAK-1").keyFailure, "$status $body")
        }
    }

    @Test
    fun `the platform key the run runs on travels by id`() = runTest {
        client("""{"generated_response":"ok","error":null,"usage":{}}""")
            .executeAgentGraph("GRP1", "CU1", emptyMap(), "openai", "m", platformKeyId = "SAK-1")

        assertEquals("SAK-1", sentBody()["platform_key_id"]?.jsonPrimitive?.content)
    }

    @Test
    fun `a run without a platform key sends none`() = runTest {
        client("""{"generated_response":"ok","error":null,"usage":{}}""")
            .executeAgentGraph("GRP1", "CU1", emptyMap(), "openai", "m")

        assertEquals(null, sentBody()["platform_key_id"]?.takeIf { it !is kotlinx.serialization.json.JsonNull })
    }
}
