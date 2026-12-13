package com.genflowly.activity

import com.genflowly.activity.coding.registerCodingPreferenceRoutes
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.ConversationMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.CodingPreference
import com.genflowly.models.api.McpServerRef
import com.genflowly.service.CodingPreferenceService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.put
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The coding preference routes over a mocked service. Bodies match the runner API contract
 * fixtures (src/test/resources/runner-api), which the Mac app's fake server serves too.
 */
class CodingPreferenceRoutesTest {

    private val service = mockk<CodingPreferenceService>()
    private val servers = listOf(McpServerRef("connector", "mcp-github"), McpServerRef("local", "lms_3f2a9c"))
    private val saved = CodingPreference("chat", "C1", "edit", "CU-A", "2026-12-12T10:00:00Z", name = "Fix the build", mcpServers = servers)

    private fun fixture(name: String) = javaClass.getResourceAsStream("/runner-api/$name")!!.bufferedReader().readText()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerCodingPreferenceRoutes(service, mockk<CustomerProfileService>(relaxed = true)) }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject

    @Test
    fun `every route needs a sign-in`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/coding-preferences").status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/coding-preferences/chat/C1").status)
        assertEquals(HttpStatusCode.Unauthorized, client.put("/api/v1/coding-preferences/chat/C1").status)
        assertEquals(HttpStatusCode.Unauthorized, client.delete("/api/v1/coding-preferences/chat/C1").status)
    }

    @Test
    fun `save takes the contract's body and answers the contract's preference`() = testApplication {
        setUp()
        coEvery { service.save("CU-A", "chat", "C1", "edit", servers) } returns saved
        val response = client.put("/api/v1/coding-preferences/chat/C1") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("preference.save.request.json"))
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(Json.parseToJsonElement(fixture("preference.response.json")), response.json())
    }

    @Test
    fun `list answers the contract's list`() = testApplication {
        setUp()
        coEvery { service.list("CU-A") } returns listOf(
            saved,
            CodingPreference("project", "P1", "read", "CU-A", "2026-12-11T09:00:00Z", name = "Website"),
        )
        val response = client.get("/api/v1/coding-preferences") { bearerAuth("CU-A") }
        assertEquals(Json.parseToJsonElement(fixture("preferences.response.json")), response.json())
    }

    @Test
    fun `another account's chat is not found, and an unsaved preference is not found`() = testApplication {
        setUp()
        coEvery { service.save("CU-B", "chat", "C1", "edit") } throws NotFoundException(ConversationMessage.CONVERSATION_NOT_FOUND)
        coEvery { service.get("CU-B", "chat", "C1") } throws
            NotFoundException(CodingMessage.CODING_PREFERENCE_NOT_FOUND, mapOf("scope" to "chat"))
        coEvery { service.clear("CU-B", "chat", "C1") } throws
            NotFoundException(CodingMessage.CODING_PREFERENCE_NOT_FOUND, mapOf("scope" to "chat"))
        val save = client.put("/api/v1/coding-preferences/chat/C1") {
            bearerAuth("CU-B")
            contentType(ContentType.Application.Json)
            setBody("""{"level":"edit"}""")
        }
        assertEquals(HttpStatusCode.NotFound, save.status)
        assertEquals("CONVERSATION_NOT_FOUND", save.json()["code"]!!.jsonPrimitive.content)
        val read = client.get("/api/v1/coding-preferences/chat/C1") { bearerAuth("CU-B") }
        assertEquals(HttpStatusCode.NotFound, read.status)
        assertEquals("CODING_PREFERENCE_NOT_FOUND", read.json()["code"]!!.jsonPrimitive.content)
        assertEquals(HttpStatusCode.NotFound, client.delete("/api/v1/coding-preferences/chat/C1") { bearerAuth("CU-B") }.status)
    }

    @Test
    fun `a bad level or scope is a 400 with its code, and clearing is a 204`() = testApplication {
        setUp()
        coEvery { service.save("CU-A", "chat", "C1", "admin") } throws
            InvalidInputException(CodingMessage.CODING_PREFERENCE_LEVEL_INVALID, mapOf("level" to "admin"))
        coEvery { service.clear("CU-A", "chat", "C1") } returns Unit
        val bad = client.put("/api/v1/coding-preferences/chat/C1") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody("""{"level":"admin"}""")
        }
        assertEquals(HttpStatusCode.BadRequest, bad.status)
        assertEquals("CODING_PREFERENCE_LEVEL_INVALID", bad.json()["code"]!!.jsonPrimitive.content)
        assertEquals(HttpStatusCode.NoContent, client.delete("/api/v1/coding-preferences/chat/C1") { bearerAuth("CU-A") }.status)
    }
}
