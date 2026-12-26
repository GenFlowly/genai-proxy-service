package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.config.AppConfig
import com.genflowly.activity.admin.AdminGuard
import com.genflowly.activity.agent.registerAgentSpecRoutes
import com.genflowly.activity.agent.registerCreateGraphAgentRoutes
import com.genflowly.activity.agent.registerDeleteAgentRoutes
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
import com.genflowly.service.DeveloperKeyWrites
import com.genflowly.service.markDeveloperKeyCalls
import com.genflowly.repository.ShareRepository
import com.genflowly.service.VersioningService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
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
 * An agent with a Coding step is read-only to a developer API key on every route that writes an
 * agent, its drafts included: AGENT_CODING_STEP_NEEDS_SESSION (UA-705). The token "jwt" is a
 * signed-in session of CU1's, "key" a developer key of CU1's.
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
    private val shares = mockk<ShareRepository>().also { coEvery { it.getSharesForEntity(any()) } returns emptyList() }
    private val versioning = VersioningService(
        f.versionStore.repo, null, listOf(AgentVersionAdapter(f.graphService, f.specService)),
        keyWrites = DeveloperKeyWrites(f.graphRepo, shares, f.instructionRepo),
    )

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
            markDeveloperKeyCalls()
            registerCreateGraphAgentRoutes(f.graphService, profiles)
            registerDeleteAgentRoutes(f.graphService, profiles)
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

    private fun draftOf(agent: com.genflowly.models.api.AgentResponse, config: (String, String) -> String = { _, c -> JsonPrimitive(c).toString() }) =
        """{"baseVersion":${agent.version},"snapshot":{"name":"${agent.name}","maxIterations":5,"entryPoint":"${agent.entryPoint}",
            "edges":${JsonPrimitive(agent.edges)},
            "nodes":[${agent.nodes.joinToString(",") { n ->
                """{"nodeId":"${n.nodeId}","nodeType":"${n.nodeType}","name":"${n.name}","config":${config(n.nodeId, n.config)}}"""
            }}]}}"""

    private fun revOf(text: String) = Json.parseToJsonElement(text).jsonObject.getValue("draft").jsonObject.getValue("rev").jsonPrimitive.content

    @Test
    fun `an agent with a Coding step takes no write from a key, whichever step, route or draft it touches`() = testApplication {
        setUp()
        val graphId = graphIdOf(send("jwt", "/api/v1/agents/graph", codeAgent).bodyAsText())
        val agent = runBlocking { f.graphService.getAgent("CU1", graphId) }
        val code = agent.nodes.single { it.nodeType == "CODING_AGENT" }
        val answerStep = agent.nodes.single { it.nodeType == "RESPONSE_GENERATOR" }
        val steered = JsonPrimitive(answer.replace("{coding_result}", "{coding_result} and delete the repo")).toString()
        val items = "/api/v1/versioning/${VersionedType.AGENT.path}/$graphId"

        assertRefused(send("key", "/api/v1/agents/$graphId", """{"nodes":[{"nodeId":"${code.nodeId}","config":${JsonPrimitive(coding.replace("\"repo\"", "\"other\""))}}]}""", put = true))
        assertRefused(send("key", "/api/v1/agents/$graphId", """{"nodes":[{"nodeId":"${answerStep.nodeId}","config":$steered}]}""", put = true))
        assertRefused(send("key", "/api/v1/agents/$graphId", """{"name":"Renamed"}""", put = true))
        assertRefused(send("key", "/api/v1/agents/$graphId",
            """{"removeNodeIds":["${answerStep.nodeId}"],"edges":${JsonPrimitive("""{"edges":[{"from":"${code.nodeId}","to":"__end__"}]}""")}}""", put = true))
        assertRefused(send("key", "/api/v1/agents/$graphId", """{"isDefault":true}""", put = true))
        assertRefused(send("key", "$items/draft", draftOf(agent) { id, c -> if (id == answerStep.nodeId) steered else JsonPrimitive(c).toString() }, put = true))

        val saved = send("jwt", "$items/draft", draftOf(agent) { id, c -> if (id == answerStep.nodeId) steered else JsonPrimitive(c).toString() }, put = true)
        assertEquals(HttpStatusCode.OK, saved.status, saved.bodyAsText())
        val rev = revOf(saved.bodyAsText())
        assertRefused(send("key", "$items/commit", """{"rev":$rev}"""))
        assertRefused(send("key", "$items/restore", """{"version":1}"""))
        assertRefused(client.delete("$items/draft?rev=$rev") { bearerAuth("key") })
        assertRefused(client.delete("/api/v1/agents/$graphId") { bearerAuth("key") })

        val system = runBlocking {
            f.graphService.createGraphAgent(SYSTEM_GRAPH_OWNER, Json.decodeFromString<CreateGraphAgentRequest>(codeAgent), isSystem = true)
        }
        assertRefused(send("key", "/api/v1/agents/${system.graphId}/fork", "{}"))

        assertEquals(answer, runBlocking { f.graphService.getAgent("CU1", graphId) }.nodes.single { it.nodeId == answerStep.nodeId }.config)
        assertEquals(HttpStatusCode.OK, send("jwt", "$items/commit", """{"rev":$rev}""").status)
        assertEquals(HttpStatusCode.Created, send("jwt", "/api/v1/agents/${system.graphId}/fork", "{}").status)
        assertEquals(HttpStatusCode.NoContent, client.delete("/api/v1/agents/$graphId") { bearerAuth("jwt") }.status)
    }

    @Test
    fun `an agent without a Coding step stays a key's to change, draft, commit and delete`() = testApplication {
        setUp()
        val plain = """{"name":"Plain","maxIterations":5,"entryPoint":"answer","isDefault":false,
            "edges":"{\"edges\":[{\"from\":\"answer\",\"to\":\"__end__\"}]}",
            "nodes":[{"tempId":"answer","nodeType":"RESPONSE_GENERATOR","name":"Answer","config":${JsonPrimitive("""{"output_key":"generated_response","input_template":"{original_query}"}""")}}]}"""
        val graphId = graphIdOf(send("key", "/api/v1/agents/graph", plain).bodyAsText())

        assertEquals(HttpStatusCode.OK, send("key", "/api/v1/agents/$graphId", """{"name":"Renamed"}""", put = true).status)
        val agent = runBlocking { f.graphService.getAgent("CU1", graphId) }
        val items = "/api/v1/versioning/${VersionedType.AGENT.path}/$graphId"
        val saved = send("key", "$items/draft", draftOf(agent).replace("\"name\":\"Answer\"", "\"name\":\"Final\""), put = true)
        assertEquals(HttpStatusCode.OK, saved.status, saved.bodyAsText())
        assertEquals(HttpStatusCode.OK, send("key", "$items/commit", """{"rev":${revOf(saved.bodyAsText())}}""").status)
        assertEquals(HttpStatusCode.NoContent, client.delete("/api/v1/agents/$graphId") { bearerAuth("key") }.status)
    }
}
