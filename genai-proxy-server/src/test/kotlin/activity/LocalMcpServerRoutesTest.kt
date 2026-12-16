package com.genflowly.activity

import com.genflowly.DynamoDBConstants.CODING_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.LOCAL_MCP_SERVERS_TABLE
import com.genflowly.activity.coding.registerCodingPreferenceRoutes
import com.genflowly.activity.coding.registerLocalMcpServerRoutes
import com.genflowly.activity.customer.registerConnectorsRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.ShareRole
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.Project
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationAttributes
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.LocalMcpServerRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.service.CodingPreferenceService
import com.genflowly.service.ConnectorsService
import com.genflowly.service.ConversationService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.LocalMcpServerService
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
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
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider
import software.amazon.awssdk.regions.Region
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeDefinition
import software.amazon.awssdk.services.dynamodb.model.BillingMode
import software.amazon.awssdk.services.dynamodb.model.KeySchemaElement
import software.amazon.awssdk.services.dynamodb.model.KeyType
import software.amazon.awssdk.services.dynamodb.model.ResourceNotFoundException
import software.amazon.awssdk.services.dynamodb.model.ScalarAttributeType
import java.net.URI
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Local MCP servers and the servers a coding preference allows, through the routes, the real
 * services and repositories, and DynamoDB Local with the CDK tables' keys. Runs when
 * DYNAMODB_LOCAL_ENDPOINT is set, else skips.
 */
class LocalMcpServerRoutesTest {

    private val endpoint: String? = System.getenv("DYNAMODB_LOCAL_ENDPOINT")
    private lateinit var dynamo: DynamoDbClient
    private val customerTools = mockk<CustomerToolsRepository>(relaxed = true)
    private val github = CustomerTool(
        name = "mcp-github", description = "GitHub, over MCP.", parameters = "", provider = "mcp",
        request = """{"url":"https://api.githubcopilot.com/mcp/","headers":{"Authorization":"Bearer {{credential.token}}"}}""",
        credentialRef = "GITHUB", responseTransform = "", discoveredTools = """[{"name":"search_code"}]""",
        status = "draft", origin = "manual", createdAt = "2026-12-01T00:00:00Z",
    )
    private lateinit var preferences: CodingPreferenceService

    private fun fixture(name: String) = javaClass.getResourceAsStream("/runner-api/$name")!!.bufferedReader().readText()

    @BeforeEach
    fun setUp() {
        assumeTrue(!endpoint.isNullOrBlank(), "DYNAMODB_LOCAL_ENDPOINT is not set")
        dynamo = DynamoDbClient.builder()
            .endpointOverride(URI(endpoint!!))
            .region(Region.US_EAST_1)
            .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create("local", "local")))
            .build()
        table(LOCAL_MCP_SERVERS_TABLE, "serverId")
        table(CODING_PREFERENCES_TABLE, "scope")
        coEvery { customerTools.listCustomerTools("CU-A") } returns listOf(github)
        coEvery { customerTools.listCustomerTools("CU-B") } returns emptyList()
    }

    private fun table(name: String, sortKey: String) {
        try {
            dynamo.deleteTable { it.tableName(name) }
        } catch (_: ResourceNotFoundException) {
        }
        dynamo.createTable { table ->
            table.tableName(name)
                .billingMode(BillingMode.PAY_PER_REQUEST)
                .attributeDefinitions(
                    AttributeDefinition.builder().attributeName("customerId").attributeType(ScalarAttributeType.S).build(),
                    AttributeDefinition.builder().attributeName(sortKey).attributeType(ScalarAttributeType.S).build(),
                )
                .keySchema(
                    KeySchemaElement.builder().attributeName("customerId").keyType(KeyType.HASH).build(),
                    KeySchemaElement.builder().attributeName(sortKey).keyType(KeyType.RANGE).build(),
                )
        }
    }

    private fun ApplicationTestBuilder.setUp() {
        val logger = KotlinLogging.logger {}
        val serverRepo = LocalMcpServerRepository(dynamo, logger)
        val preferenceRepo = CodingPreferenceRepository(dynamo, logger)
        val localServers = LocalMcpServerService(serverRepo, preferenceRepo, clock = { Instant.parse("2026-12-12T10:00:00Z") })
        val connectors = ConnectorsService(
            customerTools, Json { ignoreUnknownKeys = true }, HttpClient(MockEngine { respond("{}") }), "http://retrieval:8000",
            localServers = localServers, codingPreferences = preferenceRepo,
        )
        val conversationService = mockk<ConversationService>()
        coEvery { conversationService.getConversationRole(any(), any()) } returns null
        coEvery { conversationService.getConversationRole(any(), "CU-A") } returns ShareRole.OWNER
        val conversations = mockk<ConversationRepository>()
        coEvery { conversations.getConversationAttributes(any(), any()) } returns ConversationAttributes(title = "A chat")
        coEvery { conversations.getConversationAttributes("C1", "CU-A") } returns ConversationAttributes(title = "Fix the build", projectId = "P1")
        val projects = mockk<ProjectRepository>()
        coEvery { projects.getProject(any(), any()) } returns null
        coEvery { projects.getProject("CU-A", "P1") } returns Project("P1", "Website", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
        preferences = CodingPreferenceService(
            preferenceRepo, conversationService, conversations, projects, mockk<GraphRepository>(relaxed = true),
            connectors = connectors, localServers = serverRepo,
        )
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        val profiles = mockk<CustomerProfileService>(relaxed = true)
        routing {
            registerLocalMcpServerRoutes(localServers, profiles)
            registerConnectorsRoutes(connectors, profiles)
            registerCodingPreferenceRoutes(preferences, profiles)
        }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private fun JsonElement?.text() = this?.jsonPrimitive?.content
    private fun JsonObject.code() = this["code"].text()

    private suspend fun ApplicationTestBuilder.addServer(customer: String, body: String): HttpResponse =
        client.post("/api/v1/local-mcp-servers") {
            bearerAuth(customer)
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private fun serverBody(name: String, command: String = "npx", secretNames: String = "[]") =
        """{"name":"$name","command":"$command","args":["@playwright/mcp@latest"],"secretNames":$secretNames}"""

    private suspend fun ApplicationTestBuilder.savePreference(scope: String, id: String, body: String): HttpResponse =
        client.put("/api/v1/coding-preferences/$scope/$id") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private suspend fun ApplicationTestBuilder.serversOf(scope: String, id: String): List<String> =
        client.get("/api/v1/coding-preferences/$scope/$id") { bearerAuth("CU-A") }.json()["mcpServers"]?.jsonArray.orEmpty()
            .map { "${it.jsonObject["kind"].text()}:${it.jsonObject["id"].text()}" }

    @Test
    fun `add, change, list and remove a local server, with names unique in the account`() = testApplication {
        setUp()
        val added = addServer("CU-A", fixture("local-mcp-server.request.json"))
        assertEquals(HttpStatusCode.Created, added.status)
        val server = added.json()
        val id = server["id"].text()!!
        assertTrue(id.startsWith("lms_"))
        assertEquals(listOf("BROWSER_PROFILE_TOKEN"), server["secretNames"]!!.jsonArray.map { it.text() })

        val duplicate = addServer("CU-A", serverBody("browser"))
        assertEquals(HttpStatusCode.Conflict, duplicate.status)
        assertEquals("LOCAL_MCP_SERVER_NAME_TAKEN", duplicate.json().code())

        val changed = client.put("/api/v1/local-mcp-servers/$id") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(serverBody("Browser (headless)"))
        }
        assertEquals(HttpStatusCode.OK, changed.status)
        val listed = client.get("/api/v1/local-mcp-servers") { bearerAuth("CU-A") }.json()["servers"]!!.jsonArray
        assertEquals(listOf("Browser (headless)"), listed.map { it.jsonObject["name"].text() })

        assertEquals(HttpStatusCode.NoContent, client.delete("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.status)
        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.status)
    }

    @Test
    fun `another account gets 404 for every route, and doesn't see the server`() = testApplication {
        setUp()
        val id = addServer("CU-A", fixture("local-mcp-server.request.json")).json()["id"].text()!!
        val get = client.get("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-B") }
        assertEquals(HttpStatusCode.NotFound, get.status)
        assertEquals("LOCAL_MCP_SERVER_NOT_FOUND", get.json().code())
        val put = client.put("/api/v1/local-mcp-servers/$id") {
            bearerAuth("CU-B")
            contentType(ContentType.Application.Json)
            setBody(serverBody("Mine now"))
        }
        assertEquals(HttpStatusCode.NotFound, put.status)
        val tools = client.put("/api/v1/local-mcp-servers/$id/tools") {
            bearerAuth("CU-B")
            contentType(ContentType.Application.Json)
            setBody(fixture("local-mcp-tools.request.json"))
        }
        assertEquals(HttpStatusCode.NotFound, tools.status)
        assertEquals(HttpStatusCode.NotFound, client.delete("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-B") }.status)
        assertEquals(0, client.get("/api/v1/local-mcp-servers") { bearerAuth("CU-B") }.json()["servers"]!!.jsonArray.size)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.status)
    }

    @Test
    fun `a local server is listed among the connectors as its own kind`() = testApplication {
        setUp()
        val id = addServer("CU-A", fixture("local-mcp-server.request.json")).json()["id"].text()!!
        val connectors = client.get("/api/v1/connectors") { bearerAuth("CU-A") }.json()["connectors"]!!.jsonArray.map { it.jsonObject }
        assertEquals(setOf("mcp", "local"), connectors.map { it["kind"].text() }.toSet())
        val local = connectors.single { it["kind"].text() == "local" }
        assertEquals(id, local["id"].text())
        assertEquals("Browser", local["label"].text())
        assertEquals("npx @playwright/mcp@latest", local["ref"].text())
        assertEquals("npx", local["local"]!!.jsonObject["command"].text())
    }

    @Test
    fun `a remote connector is listed, and carried on a job, by the name it was connected with`() = testApplication {
        coEvery { customerTools.listCustomerTools("CU-A") } returns listOf(github.copy(label = "Work GitHub"))
        setUp()
        val connectors = client.get("/api/v1/connectors") { bearerAuth("CU-A") }.json()["connectors"]!!.jsonArray.map { it.jsonObject }
        assertEquals("Work GitHub", connectors.single { it["kind"].text() == "mcp" }["label"].text())

        savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"connector","id":"mcp-github"}]}""")
        val resolved = runBlocking { preferences.resolve("CU-A", "C1", null, testRun = false) }
        assertEquals("Work GitHub", resolved.mcpServers.single()["name"].text())
    }

    @Test
    fun `a runner's tools report is saved and returned, and a changed command clears it`() = testApplication {
        setUp()
        val id = addServer("CU-A", fixture("local-mcp-server.request.json")).json()["id"].text()!!
        val reported = client.put("/api/v1/local-mcp-servers/$id/tools") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("local-mcp-tools.request.json"))
        }
        assertEquals(HttpStatusCode.OK, reported.status)
        val read = client.get("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.json()
        assertEquals(listOf("browser_navigate"), read["tools"]!!.jsonArray.map { it.jsonObject["name"].text() })
        assertEquals("2026-12-12T10:00:00Z", read["toolsReportedAt"].text())
        val connector = client.get("/api/v1/connectors") { bearerAuth("CU-A") }.json()["connectors"]!!.jsonArray
            .map { it.jsonObject }.single { it["id"].text() == id }
        assertEquals("1", connector["toolCount"].text())

        client.put("/api/v1/local-mcp-servers/$id") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(serverBody("Browser", command = "uvx"))
        }
        val after = client.get("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.json()
        assertEquals(0, after["tools"]!!.jsonArray.size)
    }

    @Test
    fun `a preference saves its servers, and the job carries a connector by id and name and a local server in full`() = testApplication {
        setUp()
        val id = addServer("CU-A", fixture("local-mcp-server.request.json")).json()["id"].text()!!
        val saved = savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"connector","id":"mcp-github"},{"kind":"local","id":"$id"}]}""")
        assertEquals(HttpStatusCode.OK, saved.status)
        assertEquals(listOf("connector:mcp-github", "local:$id"), serversOf("chat", "C1"))

        val levelOnly = savePreference("chat", "C1", """{"level":"read"}""")
        assertEquals(HttpStatusCode.OK, levelOnly.status)
        assertEquals(listOf("connector:mcp-github", "local:$id"), serversOf("chat", "C1"))

        val resolved = runBlocking { preferences.resolve("CU-A", "C1", null, testRun = false) }
        assertEquals("read", resolved.level)
        val (connector, local) = resolved.mcpServers
        assertEquals(setOf("kind", "id", "name"), connector.keys)
        assertEquals(listOf("connector", "mcp-github"), listOf(connector["kind"].text(), connector["id"].text()))
        assertFalse("https://api.githubcopilot.com/mcp/" in connector.toString())
        assertFalse("GITHUB" in connector.toString() || "credential" in connector.toString())
        assertEquals(setOf("kind", "id", "name", "command", "args", "secretNames"), local.keys)
        assertEquals("npx", local["command"].text())
        assertEquals(JsonArray(listOf(Json.parseToJsonElement("\"@playwright/mcp@latest\""))), local["args"])
        assertEquals(listOf("BROWSER_PROFILE_TOKEN"), local["secretNames"]!!.jsonArray.map { it.text() })

        val none = runBlocking { preferences.resolve("CU-A", "C9", null, testRun = false) }
        assertEquals(emptyList(), none.mcpServers)
    }

    @Test
    fun `a preference refuses an unknown kind, and a server that isn't the account's`() = testApplication {
        setUp()
        val kind = savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"remote","id":"x"}]}""")
        assertEquals(HttpStatusCode.BadRequest, kind.status)
        assertEquals("CODING_MCP_SERVER_KIND_INVALID", kind.json().code())
        val theirs = addServer("CU-B", serverBody("Theirs")).json()["id"].text()!!
        val missing = savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"local","id":"$theirs"}]}""")
        assertEquals(HttpStatusCode.NotFound, missing.status)
        assertEquals("CODING_MCP_SERVER_NOT_FOUND", missing.json().code())
        val notConnected = savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"connector","id":"mcp-slack"}]}""")
        assertEquals(HttpStatusCode.NotFound, notConnected.status)
    }

    @Test
    fun `removing a local server or a connector takes it out of every preference that lists it`() = testApplication {
        setUp()
        val id = addServer("CU-A", fixture("local-mcp-server.request.json")).json()["id"].text()!!
        val both = """{"level":"edit","mcpServers":[{"kind":"connector","id":"mcp-github"},{"kind":"local","id":"$id"}]}"""
        savePreference("chat", "C1", both)
        savePreference("project", "P1", both)

        assertEquals(HttpStatusCode.NoContent, client.delete("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.status)
        assertEquals(listOf("connector:mcp-github"), serversOf("chat", "C1"))
        assertEquals(listOf("connector:mcp-github"), serversOf("project", "P1"))

        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/connectors/mcp-github") { bearerAuth("CU-A") }.status)
        assertEquals(emptyList(), serversOf("chat", "C1"))
        assertEquals(emptyList(), serversOf("project", "P1"))
        assertEquals("edit", client.get("/api/v1/coding-preferences/chat/C1") { bearerAuth("CU-A") }.json()["level"].text())
    }

    @Test
    fun `a local server removed through Settings → Connectors is gone, and out of preferences`() = testApplication {
        setUp()
        val id = addServer("CU-A", fixture("local-mcp-server.request.json")).json()["id"].text()!!
        savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"local","id":"$id"}]}""")
        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/connectors/$id") { bearerAuth("CU-A") }.status)
        assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/local-mcp-servers/$id") { bearerAuth("CU-A") }.status)
        assertEquals(emptyList(), serversOf("chat", "C1"))
    }

    @Test
    fun `no secret value is stored or returned anywhere`() = testApplication {
        setUp()
        val planted = "ghp_PLANTED_9f8e7d6c5b4a"
        val attempts = listOf(
            """{"name":"GitHub","command":"npx","args":[],"secretNames":["GITHUB_TOKEN"],"env":{"GITHUB_TOKEN":"$planted"}}""",
            """{"name":"GitHub","command":"npx","args":[],"secretNames":["GITHUB_TOKEN"],"secrets":{"GITHUB_TOKEN":"$planted"}}""",
            """{"name":"GitHub","command":"npx","args":[],"secretNames":["GITHUB_TOKEN=$planted"]}""",
            """{"name":"GitHub","command":"npx","args":[],"secretNames":["$planted"]}""",
        )
        for (body in attempts) {
            val response = addServer("CU-A", body)
            assertEquals(HttpStatusCode.BadRequest, response.status, body)
            assertFalse(planted in response.bodyAsText(), body)
        }
        val ok = addServer("CU-A", """{"name":"GitHub","command":"npx","args":["-y","@modelcontextprotocol/server-github"],"secretNames":["GITHUB_TOKEN"]}""")
        assertEquals(HttpStatusCode.Created, ok.status)
        val id = ok.json()["id"].text()!!
        val withValue = savePreference("chat", "C1", """{"level":"edit","mcpServers":[{"kind":"local","id":"$id","secret":"$planted"}]}""")
        assertEquals(HttpStatusCode.BadRequest, withValue.status)

        for (table in listOf(LOCAL_MCP_SERVERS_TABLE, CODING_PREFERENCES_TABLE)) {
            val stored = dynamo.scan { it.tableName(table) }.items().toString()
            assertFalse(planted in stored, "$table holds the planted value")
        }
        for (path in listOf("/api/v1/local-mcp-servers", "/api/v1/connectors", "/api/v1/coding-preferences")) {
            assertFalse(planted in client.get(path) { bearerAuth("CU-A") }.bodyAsText(), path)
        }
    }
}
