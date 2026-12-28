package com.genflowly.activity

import com.genflowly.activity.agent.registerAgentSpecRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.AgentSpecRenderRequest
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.NewAgentNode
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionAccess
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Agent specs over HTTP: the real routes and services over in-memory stores.
 * The bearer token names the calling account.
 */
class AgentSpecRoutesTest {

    private val f = AgentSpecFixture()

    private val spec = """
        specVersion: 1
        name: Simple
        steps:
          - id: agent
            type: RESPONSE_GENERATOR
            name: Agent
            config:
              output_key: generated_response
              input_template: "{original_query}"
              tools: [web_search]
        routes:
          - { from: START, to: agent }
          - { from: agent, to: END }
    """.trimIndent()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerAgentSpecRoutes(f.specService, mockk<CustomerProfileService>(relaxed = true)) }
    }

    private fun body(text: String, format: String? = null) =
        JsonObject(mapOf("spec" to JsonPrimitive(text)) + (format?.let { mapOf("format" to JsonPrimitive(it)) } ?: emptyMap())).toString()

    @Test
    fun `validate checks without writing, import creates the agent, export gives it back`() = testApplication {
        setUp()
        val check = client.post("/api/v1/agents/validate") { bearerAuth("A"); contentType(ContentType.Application.Json); setBody(body(spec)) }
        assertEquals(HttpStatusCode.OK, check.status)
        val checked = Json.parseToJsonElement(check.bodyAsText()).jsonObject
        assertEquals("true", checked["valid"]!!.jsonPrimitive.content)
        assertTrue(checked["readableKeys"]!!.jsonObject.containsKey("agent"), checked.toString())
        assertEquals(0, f.writes)

        val imported = client.post("/api/v1/agents/import") { bearerAuth("A"); contentType(ContentType.Application.Json); setBody(body(spec, "yaml")) }
        assertEquals(HttpStatusCode.OK, imported.status, imported.bodyAsText())
        val graphId = Json.parseToJsonElement(imported.bodyAsText()).jsonObject["agent"]!!.jsonObject["graphId"]!!.jsonPrimitive.content

        val yaml = client.get("/api/v1/agents/$graphId/export") { bearerAuth("A") }
        assertEquals(HttpStatusCode.OK, yaml.status)
        assertEquals(ContentType("application", "yaml"), yaml.contentType()?.withoutParameters())
        assertTrue(yaml.headers[HttpHeaders.ContentDisposition]!!.contains("simple.agent.yaml"))
        assertTrue(yaml.bodyAsText().startsWith("specVersion: 1\nname: Simple\n"), yaml.bodyAsText())

        val json = client.get("/api/v1/agents/$graphId/export?format=json") { bearerAuth("A") }
        assertEquals(ContentType.Application.Json, json.contentType()?.withoutParameters())
        val steps = Json.parseToJsonElement(json.bodyAsText()).jsonObject["steps"]!!.jsonArray
        assertEquals("web_search", steps.single().jsonObject["config"]!!.jsonObject["tools"]!!.jsonArray.single().jsonPrimitive.content)

        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/agents/$graphId/export") { bearerAuth("B") }.status)
        val xml = client.get("/api/v1/agents/$graphId/export?format=xml") { bearerAuth("A") }
        assertEquals(HttpStatusCode.BadRequest, xml.status)
        val refused = Json.parseToJsonElement(xml.bodyAsText()).jsonObject
        assertEquals("AGENT_SPEC_FORMAT_INVALID", refused["code"]?.jsonPrimitive?.content, refused.toString())
        assertEquals("format is yaml or json.", refused["error"]?.jsonPrimitive?.content)
    }

    @Test
    fun `neither a session nor a developer key gets another account's instruction out of a draft or an agent`() {
        for (provider in listOf("auth0", "apiKey")) testApplication {
            val shared = mutableSetOf("INS-theirs")
            val f = AgentSpecFixture(instructionAccess = InstructionAccess { _, id, _ -> id in shared })
            f.addInstruction("B", "INS-theirs", "Their plan", "their private text")
            install(ContentNegotiation) { json() }
            install(Authentication) {
                for (name in listOf("auth0", "apiKey")) bearer(name) { authenticate { token -> ApiKeyPrincipal(token.token).takeIf { name == provider } } }
            }
            routing { registerAgentSpecRoutes(f.specService, mockk<CustomerProfileService>(relaxed = true)) }
            fun config(id: String) = """{"instruction_id":"$id","output_key":"generated_response"}"""
            val saved = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
                name = "Saved", maxIterations = 5, entryPoint = "a", edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
                nodes = listOf(NewAgentNode("a", "GENERATION", "Answer", config("INS-theirs"))),
            ))
            shared.clear()

            suspend fun render(id: String) = client.post("/api/v1/agents/spec") {
                bearerAuth("A"); contentType(ContentType.Application.Json)
                setBody(Json.encodeToString(AgentSpecRenderRequest.serializer(), AgentSpecRenderRequest(EditorGraph(
                    name = "Draft", maxIterations = 5, entryPoint = "a", edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
                    nodes = listOf(EditorGraphNode("a", "GENERATION", "Answer", config(id))),
                ), "json")))
            }
            val theirs = render("INS-theirs")
            assertEquals(HttpStatusCode.OK, theirs.status, theirs.bodyAsText())
            assertEquals(render("INS-nowhere").bodyAsText().replace("INS-nowhere", "ID"), theirs.bodyAsText().replace("INS-theirs", "ID"), provider)
            val export = client.get("/api/v1/agents/${saved.graphId}/export?format=json") { bearerAuth("A") }
            assertEquals(HttpStatusCode.OK, export.status)
            for (text in listOf(theirs.bodyAsText(), export.bodyAsText())) {
                assertFalse("their private text" in text || "Their plan" in text, text)
            }
        }
    }

    @Test
    fun `an invalid import answers 400 with every issue and its line, and writes nothing`() = testApplication {
        setUp()
        val broken = spec.replace("to: END", "to: ENDD").replace("tools: [web_search]", "tools: [web_search]\n      helperIds: [ghost]")
        val res = client.post("/api/v1/agents/import") { bearerAuth("A"); contentType(ContentType.Application.Json); setBody(body(broken)) }
        assertEquals(HttpStatusCode.BadRequest, res.status)
        val body = Json.parseToJsonElement(res.bodyAsText()).jsonObject
        val issues = body["issues"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf(11, 14), issues.mapNotNull { it["line"]?.jsonPrimitive?.content?.toIntOrNull() }.sorted(), issues.toString())
        assertEquals(listOf("AGENT_SPEC_STEP_HELPER_UNKNOWN", "AGENT_SPEC_ROUTE_TARGET_UNKNOWN"), issues.map { it["code"]?.jsonPrimitive?.content })
        // The body's error is the first issue, with its code and params.
        assertEquals("AGENT_SPEC_STEP_HELPER_UNKNOWN", body["code"]?.jsonPrimitive?.content, body.toString())
        assertEquals("ghost", body["params"]!!.jsonObject["helperId"]?.jsonPrimitive?.content)
        assertEquals(issues.first()["message"], body["error"])
        assertEquals(0, f.writes)
    }
}
