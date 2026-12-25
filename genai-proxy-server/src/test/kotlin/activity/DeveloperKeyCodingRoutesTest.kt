package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.config.AppConfig
import com.genflowly.activity.admin.AdminGuard
import com.genflowly.activity.agent.registerAgentSpecRoutes
import com.genflowly.activity.agent.registerCreateGraphAgentRoutes
import com.genflowly.activity.agent.registerForkAgentRoutes
import com.genflowly.activity.agent.registerUpdateAgentRoutes
import com.genflowly.activity.versioning.registerVersioningRoutes
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.VersionedType
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.AgentVersionAdapter
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.VersioningService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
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
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Each route that writes an agent refuses a developer API key's Coding step with
 * AGENT_CODING_STEP_NEEDS_SESSION (UA-705); the token "jwt" is a signed-in session of CU1's,
 * "key" a developer key of CU1's.
 */
class DeveloperKeyCodingRoutesTest {

    private val f = AgentSpecFixture()
    private val profiles = mockk<CustomerProfileService>(relaxed = true).also {
        coEvery { it.getCustomerIdForToken(any(), any()) } returns "CU1"
    }
    private val appConfig = AppConfig(
        awsRegion = "us-east-1", retrievalServerUrl = "", encodingServerUrl = null, kmsKeyId = "",
        attachmentsBucket = "", adminEmails = emptySet(), adminCustomerIds = emptySet(),
        auth0Domain = null, auth0Audience = null, reactAppAuth0ClientIds = emptySet(),
        adminPanelAuth0ClientIds = emptySet(), adminEmailDomain = "", environment = "development",
    )
    private val versioning = VersioningService(f.versionStore.repo, null, listOf(AgentVersionAdapter(f.graphService, f.specService)))

    private val coding = """{"agent":"claude-code","workspace":"repo","input_template":"{original_query}"}"""
    private val answer = """{"output_key":"generated_response","input_template":"{coding_result}"}"""
    private val codeAgent = """{"name":"Coder","maxIterations":5,"entryPoint":"code","isDefault":false,
        "edges":"{\"edges\":[{\"from\":\"code\",\"to\":\"answer\"},{\"from\":\"answer\",\"to\":\"__end__\"}]}",
        "nodes":[{"tempId":"code","nodeType":"CODING_AGENT","name":"Code","config":${JsonPrimitive(coding)}},
                 {"tempId":"answer","nodeType":"RESPONSE_GENERATOR","name":"Answer","config":${JsonPrimitive(answer)}}]}"""
    private val codeSpec = """
        specVersion: 1
        name: Coder
        steps:
          - id: code
            type: CODING_AGENT
            name: Code
            config:
              agent: claude-code
              workspace: repo
              input_template: "{original_query}"
              output_key: coding_result
          - id: answer
            type: RESPONSE_GENERATOR
            name: Answer
            config:
              instruction_id: plain
              output_key: generated_response
              input_template: "{coding_result}"
        routes:
          - { from: START, to: code }
          - { from: code, to: answer }
          - { from: answer, to: END }
        instructions:
          - id: plain
            name: Plain answers
            text: Answer plainly.
    """.trimIndent()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate { if (it.token == "jwt") JWTPrincipal(JWT.decode(JWT.create().withClaim("sub", "u").sign(Algorithm.none()))) else null }
            }
            bearer("apiKey") { authenticate { if (it.token == "key") ApiKeyPrincipal("CU1") else null } }
        }
        routing {
            registerCreateGraphAgentRoutes(f.graphService, profiles)
            registerUpdateAgentRoutes(f.graphService, profiles, AdminGuard(profiles, appConfig))
            registerForkAgentRoutes(f.graphService, profiles)
            registerAgentSpecRoutes(f.specService, profiles)
            registerVersioningRoutes(versioning, profiles)
        }
    }

    private suspend fun ApplicationTestBuilder.send(token: String, path: String, body: String, put: Boolean = false): HttpResponse {
        val block: io.ktor.client.request.HttpRequestBuilder.() -> Unit = {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody(body)
        }
        return if (put) client.put(path, block) else client.post(path, block)
    }

    private suspend fun assertRefused(response: HttpResponse) {
        val text = response.bodyAsText()
        assertEquals(HttpStatusCode.BadRequest, response.status, text)
        assertEquals("AGENT_CODING_STEP_NEEDS_SESSION", Json.parseToJsonElement(text).jsonObject["code"]?.jsonPrimitive?.content, text)
    }

    private fun graphIdOf(text: String) = Json.parseToJsonElement(text).jsonObject.getValue("graphId").jsonPrimitive.content

    @Test
    fun `a key can't create or import an agent with a Coding step, a session can`() = testApplication {
        setUp()
        val spec = JsonObject(mapOf("spec" to JsonPrimitive(codeSpec), "format" to JsonPrimitive("yaml"))).toString()

        assertRefused(send("key", "/api/v1/agents/graph", codeAgent))
        assertRefused(send("key", "/api/v1/agents/import", spec))
        assertEquals(0, f.writes)

        assertEquals(HttpStatusCode.OK, send("jwt", "/api/v1/agents/graph", codeAgent).status)
        assertEquals(HttpStatusCode.OK, send("jwt", "/api/v1/agents/import", spec).status)
    }

    @Test
    fun `a key can't change a Coding step, fork its agent, make it the default or commit a draft that changes it`() = testApplication {
        setUp()
        val created = send("jwt", "/api/v1/agents/graph", codeAgent)
        val graphId = graphIdOf(created.bodyAsText())
        val code = runBlocking { f.graphService.getAgent("CU1", graphId) }.nodes.single { it.nodeType == "CODING_AGENT" }
        val changed = JsonPrimitive(coding.replace("\"repo\"", "\"other\"")).toString()

        assertRefused(send("key", "/api/v1/agents/$graphId", """{"nodes":[{"nodeId":"${code.nodeId}","config":$changed}]}""", put = true))
        assertRefused(send("key", "/api/v1/agents/$graphId", """{"isDefault":true}""", put = true))
        val system = runBlocking {
            f.graphService.createGraphAgent(SYSTEM_GRAPH_OWNER, Json.decodeFromString<CreateGraphAgentRequest>(codeAgent), isSystem = true)
        }
        assertRefused(send("key", "/api/v1/agents/${system.graphId}/fork", "{}"))
        assertEquals(HttpStatusCode.Created, send("jwt", "/api/v1/agents/${system.graphId}/fork", "{}").status)

        val draft = runBlocking { f.graphService.getAgent("CU1", graphId) }.let { agent ->
            """{"baseVersion":1,"snapshot":{"name":"Coder","maxIterations":5,"entryPoint":"${agent.entryPoint}",
                "edges":${JsonPrimitive(agent.edges)},
                "nodes":[${agent.nodes.joinToString(",") { n ->
                    val config = if (n.nodeId == code.nodeId) changed else JsonPrimitive(n.config).toString()
                    """{"nodeId":"${n.nodeId}","nodeType":"${n.nodeType}","name":"${n.name}","config":$config}"""
                }}]}}"""
        }
        val saved = send("key", "/api/v1/versioning/${VersionedType.AGENT.path}/$graphId/draft", draft, put = true)
        assertEquals(HttpStatusCode.OK, saved.status, saved.bodyAsText())
        val rev = Json.parseToJsonElement(saved.bodyAsText()).jsonObject.getValue("draft").jsonObject.getValue("rev").jsonPrimitive.content
        assertRefused(send("key", "/api/v1/versioning/${VersionedType.AGENT.path}/$graphId/commit", """{"rev":$rev}"""))

        assertEquals(HttpStatusCode.OK, send("jwt", "/api/v1/versioning/${VersionedType.AGENT.path}/$graphId/commit", """{"rev":$rev}""").status)
    }
}
