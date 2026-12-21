package com.genflowly.config

import com.genflowly.Routes
import com.genflowly.activity.generation.registerGenerateTextRoutes
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.respondError
import com.genflowly.messages.respondInternalError
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.service.GenerationOrchestrator
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.confirmVerified
import io.mockk.mockk
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/**
 * A request body the server can't read is the caller's mistake: every route answers it 400
 * INVALID_REQUEST_FORMAT, and nothing of the parser's message (server class names, the body
 * itself) goes out.
 */
class RequestErrorsTest {

    @Serializable
    private data class Sample(val items: List<String>)

    private val orchestrator = mockk<GenerationOrchestrator>(relaxed = true)

    private fun ApplicationTestBuilder.setUp(withPlugin: Boolean = true) {
        install(ContentNegotiation) { json() }
        if (withPlugin) application { configureRequestErrors() }
        install(Authentication) {
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
            bearer("auth0") { authenticate { null } }
        }
        routing {
            registerGenerateTextRoutes(orchestrator, mockk(relaxed = true), mockk(relaxed = true))
            post("/plain") {
                val sample = call.receive<Sample>()
                call.respond(HttpStatusCode.OK, sample.items.size.toString())
            }
            post("/caught") {
                try {
                    call.respond(call.receive<Sample>().items.size.toString())
                } catch (e: IllegalArgumentException) {
                    call.respondError(HttpStatusCode.BadRequest, e, GeneralMessage.INVALID_REQUEST)
                } catch (e: Exception) {
                    call.respondInternalError(e)
                }
            }
            post("/broken") {
                call.receive<Sample>()
                error("a server fault")
            }
        }
    }

    private suspend fun ApplicationTestBuilder.post(path: String, body: String, type: ContentType = ContentType.Application.Json) =
        client.post(path) {
            bearerAuth("gfy_test")
            contentType(type)
            setBody(body)
        }

    private suspend fun HttpResponse.assertCodedBadRequest() {
        val text = bodyAsText()
        assertEquals(HttpStatusCode.BadRequest, status, text)
        assertEquals("INVALID_REQUEST_FORMAT", Json.parseToJsonElement(text).jsonObject["code"]?.jsonPrimitive?.content, text)
        assertEquals("Invalid request format", Json.parseToJsonElement(text).jsonObject["error"]?.jsonPrimitive?.content, text)
        listOf("com.genflowly", "class ", "kotlin", "io.ktor", "Failed to convert", "JSON input").forEach {
            assertFalse(it in text, "\"$it\" in $text")
        }
    }

    private val objectWhereListExpected = """
        {"aiConfig":{"aiVendor":"OPENAI","model":"gpt-5"},
         "prompt":{"instructionId":"","instructionVersion":"","prompt":"Hello"},
         "selectedResponseId":null,"conversationId":null,"client":"web"}
    """.trimIndent()

    @Test
    fun `generate-text with aiConfig as an object is a coded 400`() = testApplication {
        setUp()
        post(Routes.GENERATE_TEXT, objectWhereListExpected).assertCodedBadRequest()
        post(Routes.GENERATE_TEXT, """{"aiConfig":[""").assertCodedBadRequest()
        confirmVerified(orchestrator)
    }

    @Test
    fun `generate-text answers the same without the plugin, through its own error handling`() = testApplication {
        setUp(withPlugin = false)
        post(Routes.GENERATE_TEXT, objectWhereListExpected).assertCodedBadRequest()
    }

    @Test
    fun `a route without its own error handling answers an unreadable body with the code`() = testApplication {
        setUp()
        post("/plain", """{"items":{"a":1}}""").assertCodedBadRequest()
        post("/plain", "not json").assertCodedBadRequest()
        post("/plain", """{}""").assertCodedBadRequest()
        val plainText = post("/plain", "items=a", ContentType.Text.Plain)
        assertEquals(HttpStatusCode.UnsupportedMediaType, plainText.status)
        assertFalse("com.genflowly" in plainText.bodyAsText())
    }

    @Test
    fun `a route that answers IllegalArgumentException or any failure answers it with the code`() = testApplication {
        setUp()
        post("/caught", """{"items":"a"}""").assertCodedBadRequest()
    }

    @Test
    fun `without the plugin, respondInternalError still answers an unreadable body 400`() = testApplication {
        setUp(withPlugin = false)
        post("/caught", """{"items":"a"}""").assertCodedBadRequest()
    }

    @Test
    fun `a readable body and a server fault are untouched`() = testApplication {
        setUp()
        val ok = post("/plain", """{"items":["a","b"]}""")
        assertEquals(HttpStatusCode.OK to "2", ok.status to ok.bodyAsText())
        assertEquals(HttpStatusCode.InternalServerError, post("/broken", """{"items":[]}""").status)
    }
}
