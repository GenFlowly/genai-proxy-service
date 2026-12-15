package com.genflowly.activity

import com.genflowly.service.FakeVersionStore
import com.genflowly.activity.agent.registerCreateGraphAgentRoutes
import com.genflowly.activity.agent.registerNodePresetRoutes
import com.genflowly.activity.agent.registerUpdateAgentRoutes
import com.genflowly.config.AppConfig
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.NodePreset
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.NodePresetRepository
import com.genflowly.repository.RequestAgentMapRepository
import com.genflowly.service.CacheVersionService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.GraphService
import com.genflowly.service.NodePresetService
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
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Every write path that stores a node type (create graph, add nodes on
 * update, admin presets) answers 400 for a type outside the shared list,
 * names the allowed types, and writes nothing. Real services over mocked
 * repositories.
 */
class AgentNodeTypeRoutesTest {

    private val graphRepo = mockk<GraphRepository>(relaxed = true)
    private val presetRepo = mockk<NodePresetRepository>(relaxed = true)
    private val graphs = linkedMapOf<String, Map<String, AttributeValue>>()
    private val nodes = mutableMapOf<String, MutableList<Map<String, AttributeValue>>>()
    private val store = FakeVersionStore(graphs, nodes).also { it.backReadsOf(graphRepo) }
    private val graphService = GraphService(
        graphRepo,
        mockk<InstructionRepository>(relaxed = true),
        mockk<RequestAgentMapRepository>(relaxed = true),
        mockk<CacheVersionService>(relaxed = true),
        versions = store.repo,
    )

    /** Each stored step of CU-1's, by name: its id and config. */
    private fun storedSteps(): Map<String, Pair<String, String>> = nodes["CU-1"].orEmpty().associate {
        it.getValue("name").s() to (it.getValue("nodeId").s() to it.getValue("config").s())
    }
    private val presetService = NodePresetService(presetRepo, mockk(relaxed = true))
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val appConfig = AppConfig(
        awsRegion = "us-east-1", retrievalServerUrl = "", encodingServerUrl = null, kmsKeyId = "",
        attachmentsBucket = "", adminEmails = emptySet(), adminCustomerIds = setOf("cu-1"),
        auth0Domain = null, auth0Audience = null, reactAppAuth0ClientIds = emptySet(),
        adminPanelAuth0ClientIds = emptySet(), adminEmailDomain = "", environment = "development",
    )

    private val allowedLine = "Allowed types: GENERATION, QUERY_ANALYZER, QUERY_REWRITER, RESULT_RANKER, " +
        "RESPONSE_GENERATOR, MEMORY, TOOL_EXECUTOR, HUMAN_INPUT, APPROVAL, PARALLEL, FOR_EACH, LOOP, ROUTE, CODING_AGENT."

    private fun ApplicationTestBuilder.setUpRoutes() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal("CU-1") } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing {
            registerCreateGraphAgentRoutes(graphService, profiles)
            registerUpdateAgentRoutes(graphService, profiles, appConfig)
            registerNodePresetRoutes(presetService, profiles, appConfig)
        }
    }

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private suspend fun ApplicationTestBuilder.send(path: String, body: String, method: String = "POST"): HttpResponse {
        val block: io.ktor.client.request.HttpRequestBuilder.() -> Unit = {
            bearerAuth("t")
            contentType(ContentType.Application.Json)
            setBody(body)
        }
        return if (method == "PUT") client.put(path, block) else client.post(path, block)
    }

    private fun errorOf(text: String) =
        Json.parseToJsonElement(text).jsonObject.getValue("error").jsonPrimitive.content

    private fun graphBody(secondType: String) = """
        {"name":"Gate","maxIterations":10,"entryPoint":"m","isDefault":false,
         "edges":"{\"edges\":[{\"from\":\"m\",\"to\":\"h\"},{\"from\":\"h\",\"to\":\"w\"},{\"from\":\"w\",\"to\":\"__end__\"}]}",
         "nodes":[{"tempId":"m","nodeType":"MEMORY","name":"Memory","config":"{}"},
                  {"tempId":"h","nodeType":"$secondType","name":"Second","config":"{}"},
                  {"tempId":"w","nodeType":"RESPONSE_GENERATOR","name":"Writer","config":"{\"output_key\":\"generated_response\"}"}]}
    """.trimIndent()

    @Test
    fun `creating a graph with a removed type is a 400 that writes nothing`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/agents/graph", graphBody("RETRIEVAL"))

        assertEquals(HttpStatusCode.BadRequest, response.status)
        val error = errorOf(response.bodyAsText())
        assertTrue(error.startsWith("Node 'h' has unknown node type 'RETRIEVAL'"), error)
        assertTrue(error.endsWith(allowedLine), error)
        assertEquals(emptyList(), store.versions)
    }

    @Test
    fun `creating a graph with a Human check is accepted`() = testApplication {
        setUpRoutes()
        val response = send("/api/v1/agents/graph", graphBody("HUMAN_INPUT"))

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        val second = nodes.getValue("CU-1").single { it.getValue("name").s() == "Second" }
        assertEquals("HUMAN_INPUT" to "{}", second.getValue("nodeType").s() to second.getValue("config").s())
    }

    @Test
    fun `adding a node with an unknown type on update is a 400 that writes nothing`() = testApplication {
        setUpRoutes()
        graphs["GR1"] = mapOf(
            "graphId" to s("GR1"), "customerId" to s("CU-1"), "name" to s("Mine"),
            "nodeIds" to AttributeValue.builder().l(s("NODa")).build(),
            "entryPoint" to s("NODa"),
            "edges" to s("""{"edges":[{"from":"NODa","to":"__end__"}]}"""),
        )
        nodes["CU-1"] = mutableListOf(
            mapOf("nodeId" to s("NODa"), "customerId" to s("CU-1"), "nodeType" to s("MEMORY"), "name" to s("Memory"), "config" to s("{}")),
        )

        val response = send(
            "/api/v1/agents/GR1",
            """{"addNodes":[{"tempId":"w","nodeType":"WEB_SEARCH","name":"Web","config":"{}"}],
                "edges":"{\"edges\":[{\"from\":\"NODa\",\"to\":\"w\"},{\"from\":\"w\",\"to\":\"__end__\"}]}"}""",
            method = "PUT",
        )

        assertEquals(HttpStatusCode.BadRequest, response.status)
        val error = errorOf(response.bodyAsText())
        assertTrue(error.startsWith("Node 'w' has unknown node type 'WEB_SEARCH'"), error)
        assertTrue(error.endsWith(allowedLine), error)
        assertEquals(emptyList(), store.versions)
    }

    @Test
    fun `an agent that still holds a removed type can be renamed`() = testApplication {
        setUpRoutes()
        val stored = mapOf(
            "graphId" to s("GR1"), "customerId" to s("CU-1"), "name" to s("Mine"),
            "nodeIds" to AttributeValue.builder().l(s("NODa"), s("NODr")).build(),
            "entryPoint" to s("NODa"),
            "edges" to s("""{"edges":[{"from":"NODa","to":"NODr"},{"from":"NODr","to":"__end__"}]}"""),
        )
        graphs["GR1"] = stored
        nodes["CU-1"] = mutableListOf(
            mapOf("nodeId" to s("NODa"), "customerId" to s("CU-1"), "nodeType" to s("MEMORY"), "name" to s("Memory"), "config" to s("{}")),
            mapOf("nodeId" to s("NODr"), "customerId" to s("CU-1"), "nodeType" to s("RETRIEVAL"), "name" to s("Retrieval"), "config" to s("{}")),
        )

        val response = send("/api/v1/agents/GR1", """{"name":"Renamed"}""", method = "PUT")

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
    }

    @Test
    fun `presets outside the list are refused on create and update`() = testApplication {
        setUpRoutes()
        coEvery { presetRepo.getPreset("PRE1") } returns NodePreset(presetId = "PRE1", name = "Old", nodeType = "GENERATION")
        val bad = """{"name":"Reflect","nodeType":"RESPONSE_GENERATOR_WITH_REFLECTION","config":"{}"}"""

        val created = send("/api/v1/admin/node-presets", bad)
        val updated = send("/api/v1/admin/node-presets/PRE1", bad, method = "PUT")

        for (response in listOf(created, updated)) {
            assertEquals(HttpStatusCode.BadRequest, response.status)
            val error = errorOf(response.bodyAsText())
            assertTrue(error.startsWith("Preset 'Reflect' has unknown node type 'RESPONSE_GENERATOR_WITH_REFLECTION'."), error)
            assertTrue(error.endsWith(allowedLine), error)
        }
        coVerify(exactly = 0) { presetRepo.putPreset(any()) }
    }

    @Test
    fun `a preset with an allowed type is saved`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/admin/node-presets", """{"name":"Ask a person","nodeType":"HUMAN_INPUT","config":"{}"}""")

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        coVerify { presetRepo.putPreset(match { it.nodeType == "HUMAN_INPUT" }) }
    }

    @Test
    fun `a Parallel step is saved with its branches naming the real step ids`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/agents/graph", """
            {"name":"Fan out","maxIterations":5,"entryPoint":"p","isDefault":false,
             "edges":"{\"edges\":[{\"from\":\"p\",\"to\":\"w\"},{\"from\":\"w\",\"to\":\"__end__\"}]}",
             "nodes":[{"tempId":"p","nodeType":"PARALLEL","name":"Both","config":"{\"branches\":[[\"f\"],[\"t\"]],\"join\":[\"facts\",\"tips\"]}"},
                      {"tempId":"f","nodeType":"QUERY_ANALYZER","name":"Facts","config":"{}"},
                      {"tempId":"t","nodeType":"MEMORY","name":"Tips","config":"{}"},
                      {"tempId":"w","nodeType":"RESPONSE_GENERATOR","name":"Writer","config":"{\"output_key\":\"generated_response\"}"}]}
        """.trimIndent())

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        val stored = storedSteps()
        val branches = Json.parseToJsonElement(stored.getValue("Both").second).jsonObject.getValue("branches")
        assertEquals("""[["${stored.getValue("Facts").first}"],["${stored.getValue("Tips").first}"]]""", branches.toString())
    }

    @Test
    fun `a For each step is saved with its steps naming the real step ids`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/agents/graph", """
            {"name":"Per vendor","maxIterations":5,"entryPoint":"f","isDefault":false,
             "edges":"{\"edges\":[{\"from\":\"f\",\"to\":\"w\"},{\"from\":\"w\",\"to\":\"__end__\"}]}",
             "nodes":[{"tempId":"f","nodeType":"FOR_EACH","name":"For each vendor","config":"{\"items\":[{\"vendor\":\"xai\",\"model\":\"grok-4.3\"}],\"steps\":[\"a\"],\"saves\":\"answers\"}"},
                      {"tempId":"a","nodeType":"QUERY_ANALYZER","name":"Answer","config":"{\"output_key\":\"answer\",\"vendor\":\"{item.vendor}\",\"model_override\":\"{item.model}\"}"},
                      {"tempId":"w","nodeType":"RESPONSE_GENERATOR","name":"Writer","config":"{\"output_key\":\"generated_response\"}"}]}
        """.trimIndent())

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        val stored = storedSteps()
        val steps = Json.parseToJsonElement(stored.getValue("For each vendor").second).jsonObject.getValue("steps")
        assertEquals("""["${stored.getValue("Answer").first}"]""", steps.toString())
    }

    @Test
    fun `a Loop step is saved with its steps naming the real step ids`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/agents/graph", """
            {"name":"Review","maxIterations":5,"entryPoint":"l","isDefault":false,
             "edges":"{\"edges\":[{\"from\":\"l\",\"to\":\"w\"},{\"from\":\"w\",\"to\":\"__end__\"}]}",
             "nodes":[{"tempId":"l","nodeType":"LOOP","name":"Review loop","config":"{\"steps\":[\"c\"],\"exit\":{\"key\":\"verdict\",\"value\":\"approved\"},\"maxPasses\":3}"},
                      {"tempId":"c","nodeType":"QUERY_ANALYZER","name":"Critique","config":"{\"output_key\":\"verdict\"}"},
                      {"tempId":"w","nodeType":"RESPONSE_GENERATOR","name":"Writer","config":"{\"output_key\":\"generated_response\"}"}]}
        """.trimIndent())

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        val stored = storedSteps()
        val steps = Json.parseToJsonElement(stored.getValue("Review loop").second).jsonObject.getValue("steps")
        assertEquals("""["${stored.getValue("Critique").first}"]""", steps.toString())
    }

    @Test
    fun `an Approval step is saved naming the real ids of the steps it shows and sends back to`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/agents/graph", """
            {"name":"Email draft","maxIterations":5,"entryPoint":"d","isDefault":false,
             "edges":"{\"edges\":[{\"from\":\"d\",\"to\":\"a\"}],\"conditional_edges\":[{\"from\":\"a\",\"condition_type\":\"approval\",\"routes\":{\"approved\":\"__end__\",\"changes\":\"d\",\"not_approved\":\"__end__\"}}]}",
             "nodes":[{"tempId":"d","nodeType":"RESPONSE_GENERATOR","name":"Draft","config":"{\"output_key\":\"generated_response\"}"},
                      {"tempId":"a","nodeType":"APPROVAL","name":"Approval","config":"{\"show\":\"d\",\"question\":\"Send this email?\",\"send_back\":\"d\",\"max_rounds\":3}"}]}
        """.trimIndent())

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        val stored = storedSteps()
        val draft = stored.getValue("Draft").first
        val config = Json.parseToJsonElement(stored.getValue("Approval").second).jsonObject
        assertEquals(draft, config.getValue("show").toString().trim('"'))
        assertEquals(draft, config.getValue("send_back").toString().trim('"'))
    }

    @Test
    fun `saving an agent with three problems is a 400 listing all three, and writes nothing`() = testApplication {
        setUpRoutes()

        val response = send("/api/v1/agents/graph", """
            {"name":"Broken","maxIterations":5,"entryPoint":"a","isDefault":false,
             "edges":"{\"edges\":[{\"from\":\"a\",\"to\":\"b\"},{\"from\":\"b\",\"to\":\"__end__\"}]}",
             "nodes":[{"tempId":"a","nodeType":"QUERY_ANALYZER","name":"Notes","config":"{\"output_key\":\"notes\",\"temperature\":3}"},
                      {"tempId":"b","nodeType":"QUERY_ANALYZER","name":"Report","config":"{\"output_key\":\"summary\",\"input_template\":\"{verdicts}\"}"}]}
        """.trimIndent())

        assertEquals(HttpStatusCode.BadRequest, response.status)
        val body = Json.parseToJsonElement(response.bodyAsText()).jsonObject
        val issues = body.getValue("issues").jsonArray.map { it.jsonObject.getValue("message").toString() }
        assertEquals(3, issues.size, issues.toString())
        assertTrue(body.getValue("error").toString().contains("temperature"))
        assertEquals(emptyList(), store.versions)
    }
}
