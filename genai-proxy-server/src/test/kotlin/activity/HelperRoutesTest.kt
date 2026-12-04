package com.genflowly.activity

import com.genflowly.activity.helper.registerHelperRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.GetHelpersResponse
import com.genflowly.models.api.Helper
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.HelperService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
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
import io.ktor.server.auth.principal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The helper library over HTTP: the real routes and HelperService over an
 * in-memory CustomerHelpers table and a mocked agent store. The bearer token
 * names the calling account ("A" or "B").
 */
class HelperRoutesTest {

    private val table = mutableMapOf<Pair<String, String>, Helper>()
    private val helperRepo = mockk<HelperRepository>().also { repo ->
        coEvery { repo.listHelpers(any()) } answers { table.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.getHelper(any(), any()) } answers { table[firstArg<String>() to secondArg<String>()] }
        coEvery { repo.putHelper(any(), any()) } answers { table[firstArg<String>() to secondArg<Helper>().id] = secondArg() }
        coEvery { repo.deleteHelper(any(), any()) } answers { table.remove(firstArg<String>() to secondArg<String>()) }
    }

    /** Agents per account: graphId → (name, helperIds its answering step lists). */
    private val agents = mutableMapOf<String, MutableMap<String, Pair<String, List<String>>>>()
    private var graphReadsFail = false
    private val graphRepo = mockk<GraphRepository>().also { repo ->
        coEvery { repo.listCustomerGraphsOrThrow(any()) } coAnswers {
            if (graphReadsFail) throw RuntimeException("DynamoDB throttled the read")
            repo.listCustomerGraphs(firstArg())
        }
        coEvery { repo.listCustomerGraphNodesOrThrow(any()) } coAnswers {
            if (graphReadsFail) throw RuntimeException("DynamoDB throttled the read")
            repo.listCustomerGraphNodes(firstArg())
        }
        coEvery { repo.listCustomerGraphs(any()) } answers {
            agents[firstArg()].orEmpty().map { (id, agent) ->
                mapOf("graphId" to s(id), "name" to s(agent.first), "nodeIds" to AttributeValue.builder().l(s("N-$id")).build())
            }
        }
        coEvery { repo.listCustomerGraphNodes(any()) } answers {
            agents[firstArg()].orEmpty().map { (id, agent) ->
                mapOf("nodeId" to s("N-$id"), "config" to s(
                    """{"output_key":"generated_response","helperIds":[${agent.second.joinToString(",") { "\"$it\"" }}]}"""
                ))
            }
        }
    }
    private val service = HelperService(helperRepo, graphRepo, mockk(relaxed = true))

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        val profiles = mockk<CustomerProfileService>(relaxed = true)
        routing { registerHelperRoutes(service, profiles) }
    }

    private suspend fun ApplicationTestBuilder.send(account: String, method: String, path: String, body: String? = null): HttpResponse {
        val block: io.ktor.client.request.HttpRequestBuilder.() -> Unit = {
            bearerAuth(account)
            if (body != null) {
                contentType(ContentType.Application.Json)
                setBody(body)
            }
        }
        return when (method) {
            "GET" -> client.get(path, block)
            "POST" -> client.post(path, block)
            "PUT" -> client.put(path, block)
            else -> client.delete(path, block)
        }
    }

    private val parse = Json { ignoreUnknownKeys = true }
    private fun helperOf(r: HttpResponse) = suspend { parse.decodeFromString<Helper>(r.bodyAsText()) }

    private val checker = """{"name":"checker","description":"Checks one claim.","vendor":"xai","model":"grok-4.3",
        "tools":["web_search"],"maxRounds":4}"""

    @Test
    fun `create, list, get, update and delete a helper`() = testApplication {
        setUp()
        val created = send("A", "POST", "/api/v1/helpers", checker)
        assertEquals(HttpStatusCode.OK, created.status, created.bodyAsText())
        val helper = helperOf(created)()
        assertTrue(helper.id.startsWith("HLP"))
        assertEquals("xai", helper.vendor)

        val list = parse.decodeFromString<GetHelpersResponse>(send("A", "GET", "/api/v1/helpers").bodyAsText())
        assertEquals(listOf("general", "Reviewer", "checker"), list.helpers.map { it.name })
        assertEquals(listOf(true, true, false), list.helpers.map { it.builtIn })

        assertEquals("checker", helperOf(send("A", "GET", "/api/v1/helpers/${helper.id}"))().name)

        val updated = send("A", "PUT", "/api/v1/helpers/${helper.id}", checker.replace("Checks one claim.", "Checks two claims."))
        assertEquals(HttpStatusCode.OK, updated.status)
        assertEquals("Checks two claims.", helperOf(updated)().description)

        assertEquals(HttpStatusCode.NoContent, send("A", "DELETE", "/api/v1/helpers/${helper.id}").status)
        assertEquals(HttpStatusCode.NotFound, send("A", "GET", "/api/v1/helpers/${helper.id}").status)
    }

    @Test
    fun `built-ins appear for every account and can't be changed`() = testApplication {
        setUp()
        for (account in listOf("A", "B")) {
            val names = parse.decodeFromString<GetHelpersResponse>(send(account, "GET", "/api/v1/helpers").bodyAsText())
                .helpers.map { it.name }
            assertEquals(listOf("general", "Reviewer"), names)
        }
        assertEquals(HttpStatusCode.OK, send("A", "GET", "/api/v1/helpers/HLP_REVIEWER").status)
        assertEquals(HttpStatusCode.Forbidden, send("A", "PUT", "/api/v1/helpers/HLP_REVIEWER", checker).status)
        assertEquals(HttpStatusCode.Forbidden, send("A", "DELETE", "/api/v1/helpers/HLP_GENERAL").status)
    }

    @Test
    fun `one account can't read, change or delete another's helper`() = testApplication {
        setUp()
        val id = helperOf(send("A", "POST", "/api/v1/helpers", checker))().id

        assertEquals(HttpStatusCode.NotFound, send("B", "GET", "/api/v1/helpers/$id").status)
        assertEquals(HttpStatusCode.NotFound, send("B", "PUT", "/api/v1/helpers/$id", checker).status)
        assertEquals(HttpStatusCode.NotFound, send("B", "DELETE", "/api/v1/helpers/$id").status)
        val bList = parse.decodeFromString<GetHelpersResponse>(send("B", "GET", "/api/v1/helpers").bodyAsText())
        assertTrue(bList.helpers.none { it.id == id })
        assertEquals("checker", table["A" to id]?.name)
    }

    @Test
    fun `usedBy follows the agents and a helper in use can't be deleted`() = testApplication {
        setUp()
        val id = helperOf(send("A", "POST", "/api/v1/helpers", checker))().id
        agents["A"] = mutableMapOf("GR1" to ("Simple" to listOf(id)), "GR2" to ("Reviewed" to listOf(id, "HLP_REVIEWER")))

        val usedBy = helperOf(send("A", "GET", "/api/v1/helpers/$id"))().usedBy
        assertEquals(listOf("Simple", "Reviewed"), usedBy.map { it.name })
        val reviewer = parse.decodeFromString<GetHelpersResponse>(send("A", "GET", "/api/v1/helpers").bodyAsText())
            .helpers.single { it.id == "HLP_REVIEWER" }
        assertEquals(listOf("GR2"), reviewer.usedBy.map { it.agentId })

        val refused = send("A", "DELETE", "/api/v1/helpers/$id")
        assertEquals(HttpStatusCode.Conflict, refused.status)
        val body = Json.parseToJsonElement(refused.bodyAsText()).jsonObject
        assertEquals(listOf("GR1", "GR2"), body.getValue("usedBy").jsonArray.map { it.jsonObject.getValue("agentId").jsonPrimitive.content })
        assertTrue(table.containsKey("A" to id))

        agents.getValue("A").remove("GR1")
        assertEquals(listOf("Reviewed"), helperOf(send("A", "GET", "/api/v1/helpers/$id"))().usedBy.map { it.name })
        agents.getValue("A").remove("GR2")
        assertEquals(HttpStatusCode.NoContent, send("A", "DELETE", "/api/v1/helpers/$id").status)
    }

    @Test
    fun `a delete whose usage read fails keeps the helper`() = testApplication {
        setUp()
        val id = helperOf(send("A", "POST", "/api/v1/helpers", checker))().id
        graphReadsFail = true

        val response = send("A", "DELETE", "/api/v1/helpers/$id")

        assertTrue(response.status.value >= 500, response.status.toString())
        assertTrue(table.containsKey("A" to id))
    }

    @Test
    fun `invalid helpers are refused with what to fix`() = testApplication {
        setUp()
        helperOf(send("A", "POST", "/api/v1/helpers", checker))()
        val cases = mapOf(
            """{"name":"","description":"x"}""" to "A helper needs a name.",
            """{"name":"x","description":""}""" to "Say when to use the helper",
            """{"name":"CHECKER","description":"x"}""" to "There is already a helper named 'CHECKER'.",
            """{"name":"reviewer","description":"x"}""" to "There is already a helper named 'reviewer'.",
            """{"name":"x","description":"x","tools":["spawn_agent","search_memories"]}""" to "A helper can't use spawn_agent, search_memories.",
            """{"name":"x","description":"x","vendor":"xai"}""" to "A helper on its own vendor needs a model.",
            """{"name":"x","description":"x","maxRounds":0}""" to "maxRounds must be between 1 and 100 (got 0).",
            """{"name":"bad/name","description":"x"}""" to "A helper's name uses only letters",
        )
        for ((body, message) in cases) {
            val response = send("A", "POST", "/api/v1/helpers", body)
            assertEquals(HttpStatusCode.BadRequest, response.status, body)
            assertTrue(response.bodyAsText().contains(message), "${response.bodyAsText()} should contain $message")
        }
    }
}
