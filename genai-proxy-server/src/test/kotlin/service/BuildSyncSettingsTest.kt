package com.genflowly.service

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CODING_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.DynamoDBConstants.LOCAL_MCP_SERVERS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.ShareRole
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.MacRef
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.LocalMcpServerRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.SequenceClock
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Connectors, Mac-run servers, coding preferences and which Macs hold keys, in the Build sync
 * (UA-572): a push applies them last-writer-wins by updatedAt through their own routes' checks,
 * renames an mcp connector whose id another server or tool has, names an openapi one by its spec
 * url, and replaces a Mac's macKeys; a pull answers them as one snapshot whenever its hash is not
 * the Mac's. Tools, servers, preferences, projects and the sequence run on DynamoDB Local.
 */
@Tag("contract")
class BuildSyncSettingsTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger {}
    private val cid = "CU-ada"

    private val sequence = BuildSyncSequenceRepository(ddb, logger, now = SequenceClock())
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val tools = CustomerToolsRepository(ddb, logger)
    private val serverRepo = LocalMcpServerRepository(ddb, logger)
    private val preferenceRepo = CodingPreferenceRepository(ddb, logger)
    private val keys = mutableMapOf<String, Boolean>()
    private val savedKeys = mutableMapOf<String, String>()
    private val credentials = mockk<CustomerCredentialsService>(relaxed = true).also {
        coEvery { it.removeToolCredentials(any(), any()) } answers { keys.remove(secondArg<String>()) }
    }
    private val keyAddresses = mockk<ConnectorKeyAddresses>(relaxed = true).also {
        coEvery { it.goesTo(any()) } answers { { ref, _ -> keys[ref] == true } }
        coEvery { it.savedKeys(cid) } answers { savedKeys.toMap() }
    }
    private val localServers = LocalMcpServerService(serverRepo, preferenceRepo)
    private val connectors = ConnectorsService(
        tools, Json { ignoreUnknownKeys = true }, HttpClient(MockEngine { respond("{}") }), "http://retrieval:5001",
        localServers = localServers, codingPreferences = preferenceRepo, credentials = credentials,
        keyAddresses = keyAddresses,
    )
    private val conversationService = mockk<ConversationService>().also {
        coEvery { it.getConversationRole(any(), any()) } returns null
        coEvery { it.getConversationRole(chat, cid) } returns ShareRole.OWNER
    }
    private val graphRepo = mockk<com.genflowly.repository.GraphRepository>(relaxed = true).also {
        it.answersSync { emptyList() }
    }
    private val preferences = CodingPreferenceService(
        preferenceRepo, conversationService, conversations, projects, graphRepo, connectors = connectors, localServers = serverRepo,
    )
    private val sync = BuildSyncService(
        conversations, projects, mockk(relaxed = true), mockk(relaxed = true), graphRepo, mockk(relaxed = true), mockk(relaxed = true), sequence,
        connectors = connectors, localServers = localServers, codingPreferences = preferences,
    )

    private val base: Instant = Instant.now().minusSeconds(3600)
    private fun at(seconds: Long): String = base.plusSeconds(seconds).toString()
    private val server1 = "lms_0123456789abcdef0123456789abcdef"
    private val server2 = "lms_fedcba9876543210fedcba9876543210"
    private val macA = "8a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
    private val macB = "8a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a02"

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
            CUSTOMER_TOOLS_TABLE, LOCAL_MCP_SERVERS_TABLE, CODING_PREFERENCES_TABLE,
        )
    }

    private fun push(vararg tables: Pair<String, List<String>>) = runBlocking {
        sync.push(cid, Json.parseToJsonElement("{" + tables.joinToString(",") { (table, list) -> "\"$table\":[${list.joinToString(",")}]" } + "}").jsonObject)
    }

    private fun pull(hash: String? = null): JsonObject = runBlocking { sync.pull(cid, null, 50, settingsHash = hash) }

    private fun mcp(id: String, url: String, updatedAt: String, tools: String = """[{"name":"search"}]""", headers: String = "{}", credentialRef: String = "NOTION") =
        """{"id":"$id","kind":"mcp","label":"Notion","ref":"$url","credentialRef":"$credentialRef","headers":$headers,"tools":$tools,"updatedAt":"$updatedAt"}"""

    private fun openapi(id: String, url: String, updatedAt: String, vararg names: String) =
        """{"id":"$id","kind":"openapi","label":"Pets","ref":"$url","credentialRef":"PETS","updatedAt":"$updatedAt","operations":[${names.joinToString(",") { operation(it) }}]}"""

    private fun operation(name: String) =
        """{"name":"$name","description":"Lists the pets in the store.","method":"GET","path":"/pets",""" +
            """"parameters":{"type":"object","properties":{},"required":[]},"request":{"method":"GET","url":"https://pets.example.com/pets"},""" +
            """"responseTransform":{"mode":"json","maxChars":8000}}"""

    private fun local(id: String, name: String, updatedAt: String, args: String = """["-y","@modelcontextprotocol/server-github"]""", secretNames: String = """["GITHUB_TOKEN"]""") =
        """{"id":"$id","name":"$name","command":"npx","args":$args,"secretNames":$secretNames,"tools":[{"name":"search_code"}],"toolsReportedAt":"$updatedAt","updatedAt":"$updatedAt"}"""

    private fun macKeys(device: String, name: String, vararg servers: String) =
        """{"deviceId":"$device","deviceName":"$name","localMcpServers":[${servers.joinToString(",") { "\"$it\"" }}]}"""

    private fun preference(scope: String, id: String, level: String, updatedAt: String, servers: String = "[]") =
        """{"scope":"$scope","id":"$id","level":"$level","mcpServers":$servers,"updatedAt":"$updatedAt"}"""

    private fun tombstone(table: String, id: String) = """{"table":"$table","id":"$id","deletedAt":"${at(100)}"}"""

    private fun BuildSyncService.PushResult.codes() = rejected.map { "${it.table}:${it.id}:${it.code.name}" }

    private fun tool(name: String) = runBlocking { tools.getCustomerTool(cid, name) }

    private fun macsOf(id: String) = runBlocking { serverRepo.get(cid, id)!!.macs }

    // ─── Connectors ──────────────────────────────────────────────────────────

    @Test
    fun `an mcp connector is created under the Mac's id, last writer wins, and the same push again changes nothing`() {
        val first = push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(10))))
        assertEquals(emptyList(), first.codes())
        assertEquals(emptyMap(), first.connectorIds)
        val made = tool("notion")!!
        assertEquals("mcp", made.provider)
        assertEquals(at(10), made.updatedAt)
        assertEquals("NOTION", made.credentialRef)

        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(10))))
        assertEquals(made.version, tool("notion")!!.version)

        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(5), tools = """[{"name":"old"}]""")))
        assertTrue("search" in tool("notion")!!.discoveredTools)

        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(20), tools = """[{"name":"search"},{"name":"fetch"}]""")))
        assertTrue("fetch" in tool("notion")!!.discoveredTools)
        assertEquals(at(20), tool("notion")!!.updatedAt)
    }

    @Test
    fun `a pushed name longer than one can be is cut, and one stored before the limit is still answered whole`() = runBlocking {
        val long = "Home NAS " + "x".repeat(20_000)
        val row = mcp("nas", "https://nas.example/mcp", at(10)).replace("\"label\":\"Notion\"", "\"label\":\"$long\"")
        assertEquals(emptyList(), push("connectors" to listOf(row)).codes())
        assertEquals(long.take(ConnectorsService.MAX_LABEL_LENGTH), tool("nas")!!.label)
        assertTrue(tool("nas")!!.description.length < 200)

        tools.saveCustomerTool(cid, tool("nas")!!.copy(label = long), updatedAt = at(20))
        val pulled = pull()["settings"]!!.jsonObject["connectors"]!!.jsonArray.single().jsonObject
        assertEquals(long, pulled["label"]!!.jsonPrimitive.content)
        // Refused outright, as on the page: a server's name has always had its limit.
        assertEquals(listOf("localMcpServers:lms_${"a".repeat(32)}:LOCAL_MCP_SERVER_NAME_INVALID"), push("localMcpServers" to listOf(local("lms_${"a".repeat(32)}", long, at(10)))).codes())
    }

    @Test
    fun `a pushed change to a connector that's on keeps it on, with its dry run, birth date and a new version`() = runBlocking {
        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(10))))
        val made = tool("notion")!!
        val tested = made.copy(status = "active", lastDryRunAt = at(11), dryRunFingerprint = made.definitionFingerprint(), version = 3)
        tools.saveCustomerTool(cid, tested, updatedAt = at(11))

        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(20), tools = """[{"name":"search"},{"name":"fetch"}]""")))

        val changed = tool("notion")!!
        assertTrue("fetch" in changed.discoveredTools)
        assertEquals("active", changed.status)
        assertEquals(at(11), changed.lastDryRunAt)
        assertEquals(tested.dryRunFingerprint, changed.dryRunFingerprint)
        assertEquals(made.createdAt, changed.createdAt)
        assertEquals(4, changed.version)
        assertEquals(at(20), changed.updatedAt)
    }

    @Test
    fun `a pushed connector that's already what the server has is not written again`() = runBlocking {
        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(10))))
        val made = tool("notion")!!
        tools.saveCustomerTool(cid, made.copy(status = "active", lastDryRunAt = at(11), dryRunFingerprint = made.definitionFingerprint()), updatedAt = at(11))

        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(30))))

        val kept = tool("notion")!!
        assertEquals("active", kept.status)
        assertEquals(made.version, kept.version)
        assertEquals(at(11), kept.updatedAt)
    }

    @Test
    fun `an openapi operation that exists keeps its status and dry run, and a new one starts as a draft`() = runBlocking {
        val url = "https://pets.example.com/openapi.json"
        push("connectors" to listOf(openapi("pets", url, at(10), "list_pets")))
        val made = tool("list_pets")!!
        tools.saveCustomerTool(cid, made.copy(status = "active", lastDryRunAt = at(11), dryRunFingerprint = made.definitionFingerprint()), updatedAt = at(11))

        push("connectors" to listOf(openapi("pets", url, at(20), "list_pets", "add_pet")))
        val kept = tool("list_pets")!!
        assertEquals("active", kept.status)
        assertEquals(at(11), kept.lastDryRunAt)
        assertEquals(made.version, kept.version)
        assertEquals(at(11), kept.updatedAt)
        assertEquals("draft", tool("add_pet")!!.status)

        val redefined = openapi("pets", url, at(30), "list_pets", "add_pet").replace("https://pets.example.com/pets", "https://pets.example.com/v2/pets")
        push("connectors" to listOf(redefined))
        val changed = tool("list_pets")!!
        assertTrue("/v2/pets" in changed.request)
        assertEquals("active", changed.status)
        assertEquals(at(11), changed.lastDryRunAt)
        assertEquals(made.version + 1, changed.version)
        assertEquals(made.createdAt, changed.createdAt)
    }

    @Test
    fun `a connector changed ahead of the server's clock is clamped to now`() {
        val result = push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", Instant.now().plusSeconds(3600).toString())))

        assertEquals(listOf("connectors:notion"), result.clamped.map { "${it.table}:${it.id}" })
        assertTrue(Instant.parse(tool("notion")!!.updatedAt) <= Instant.now())
    }

    @Test
    fun `an mcp id another server has is renamed, in connectorIds, and a push again finds the same row`() = runBlocking {
        tools.saveCustomerTool(cid, CustomerTool(
            name = "notion", description = "The Notion tools, from the MCP server at a.example (1 approved tool).", parameters = "",
            provider = "mcp", request = """{"url":"https://a.example/mcp"}""", responseTransform = "",
            discoveredTools = """[{"name":"search"}]""", originRef = "https://a.example/mcp",
        ))

        val first = push("connectors" to listOf(mcp("notion", "https://b.example/mcp", at(10))))
        val again = push("connectors" to listOf(mcp("notion", "https://b.example/mcp", at(10))))

        assertEquals(mapOf("notion" to "notion_2"), first.connectorIds)
        assertEquals(first.connectorIds, again.connectorIds)
        assertEquals("""{"notion":"notion_2"}""", first.toJson()["connectorIds"].toString())
        assertEquals("https://a.example/mcp", tool("notion")!!.originRef)
        assertEquals("https://b.example/mcp", tool("notion_2")!!.originRef)
        assertEquals(listOf("notion", "notion_2"), tools.listCustomerTools(cid).map { it.name }.sorted())
    }

    @Test
    fun `a header that spells a key out, or a connector of the wrong shape, is refused and nothing is stored`() {
        val result = push("connectors" to listOf(
            mcp("notion", "https://mcp.notion.com/mcp", at(10), headers = """{"Authorization":"Bearer abcdefghijklmnop"}"""),
            mcp("linear", "https://mcp.linear.app/mcp", at(10), tools = "[]"),
            """{"id":"bad","kind":"grpc","ref":"x","updatedAt":"${at(10)}"}""",
            """{"id":"nodate","kind":"mcp","ref":"x","tools":[{"name":"a"}]}""",
            """{"id":"hdr","kind":"mcp","ref":"x","headers":{"X-Id":1},"tools":[{"name":"a"}],"updatedAt":"${at(10)}"}""",
        ))

        assertEquals(
            listOf(
                "connectors:notion:CONNECTOR_HEADER_PLAIN_TEXT_KEY", "connectors:linear:CONNECTOR_MCP_NO_TOOLS_APPROVED",
                "connectors:bad:SYNC_BAD_ROW", "connectors:nodate:SYNC_BAD_ROW", "connectors:hdr:SYNC_BAD_ROW",
            ),
            result.codes(),
        )
        assertEquals(listOf("kind", "updatedAt", "headers"), result.rejected.drop(2).map { it.params["field"] })
        assertEquals(emptyList(), runBlocking { tools.listCustomerTools(cid) })
    }

    @Test
    fun `an openapi connector is named by its spec url, and a later push replaces its operations`() {
        val url = "https://pets.example.com/openapi.json"
        val slug = ConnectorsService.slugFor(url)

        val first = push("connectors" to listOf(openapi("mac-pets", url, at(10), "list_pets", "get_pet")))
        assertEquals(mapOf("mac-pets" to slug), first.connectorIds)
        assertEquals(listOf("get_pet", "list_pets"), runBlocking { tools.listCustomerTools(cid) }.map { it.name }.sorted())

        push("connectors" to listOf(openapi(slug, url, at(5), "add_pet")))
        assertNull(tool("add_pet"))

        val later = push("connectors" to listOf(openapi(slug, url, at(20), "list_pets", "add_pet")))
        assertEquals(emptyMap(), later.connectorIds)
        assertEquals(listOf("add_pet", "list_pets"), runBlocking { tools.listCustomerTools(cid) }.map { it.name }.sorted())
    }

    @Test
    fun `an openapi operation named like another tool refuses the connector`() {
        push("connectors" to listOf(mcp("list_pets", "https://mcp.example.com/mcp", at(10))))

        val result = push("connectors" to listOf(openapi("pets", "https://pets.example.com/openapi.json", at(10), "list_pets")))

        assertEquals(listOf("connectors:pets:SYNC_TOOL_NAME_TAKEN"), result.codes())
        assertEquals(mapOf("id" to "pets", "name" to "list_pets"), result.rejected.single().params)
        assertEquals("mcp", tool("list_pets")!!.provider)
    }

    @Test
    fun `a connector's tombstone removes it, and its key unless another tool uses that key`() {
        keys["NOTION"] = true
        keys["SHARED"] = true
        push("connectors" to listOf(
            mcp("notion", "https://mcp.notion.com/mcp", at(10)),
            mcp("wiki", "https://wiki.example/mcp", at(10), credentialRef = "SHARED"),
            mcp("docs", "https://docs.example/mcp", at(10), credentialRef = "SHARED"),
        ))

        val result = push("tombstones" to listOf(tombstone("connectors", "notion"), tombstone("connectors", "wiki"), tombstone("connectors", "gone")))

        assertEquals(emptyList(), result.codes())
        assertNull(tool("notion"))
        assertNull(tool("wiki"))
        coVerify(exactly = 1) { credentials.removeToolCredentials(cid, "NOTION") }
        coVerify(exactly = 0) { credentials.removeToolCredentials(cid, "SHARED") }
        assertEquals(setOf("SHARED"), keys.keys)
    }

    @Test
    fun `removing a connector that names the web search key leaves that key, whether by route or by tombstone`() = runBlocking {
        val webSearch = com.genflowly.DynamoDBConstants.WEB_SEARCH_TOOL_TYPE
        keys[webSearch] = true
        push("connectors" to listOf(
            mcp("search", "https://search.example/mcp", at(10), credentialRef = ""),
            mcp("lookup", "https://lookup.example/mcp", at(10), credentialRef = ""),
        ))
        // As saved before connectors were kept from naming it.
        tools.listCustomerTools(cid).forEach { tools.saveCustomerTool(cid, it.copy(credentialRef = webSearch)) }

        connectors.deleteConnector(cid, "search")
        push("tombstones" to listOf(tombstone("connectors", "lookup")))

        assertEquals(emptyList(), tools.listCustomerTools(cid))
        coVerify(exactly = 0) { credentials.removeToolCredentials(any(), webSearch) }
        assertEquals(setOf(webSearch), keys.keys)
    }

    @Test
    fun `the connector list says where each one works`() = runBlocking {
        keys["NOTION"] = true
        push(
            "connectors" to listOf(
                mcp("notion", "https://mcp.notion.com/mcp", at(10)),
                mcp("linear", "https://mcp.linear.app/mcp", at(10), credentialRef = "LINEAR"),
                mcp("deepwiki", "https://mcp.deepwiki.com/mcp", at(10), credentialRef = ""),
            ),
            "localMcpServers" to listOf(local(server1, "GitHub", at(10))),
            "macKeys" to listOf(macKeys(macA, "Ada's MacBook", server1)),
        )

        val listed = connectors.listConnectors(cid).connectors.associateBy { it.id }

        assertEquals(mapOf("notion" to true, "linear" to false, "deepwiki" to true, server1 to false), listed.mapValues { it.value.cloud })
        assertEquals(listOf(MacRef(macA, "Ada's MacBook")), listed.getValue(server1).macs)
        assertEquals(emptyList(), listed.getValue("notion").macs)
    }

    // ─── Mac-run servers and macKeys ─────────────────────────────────────────

    @Test
    fun `a Mac-run server is created under its lms id, last writer wins, and its tombstone removes it`() {
        val first = push("localMcpServers" to listOf(local(server1, "GitHub", at(10))))
        assertEquals(emptyList(), first.codes())
        val made = runBlocking { serverRepo.get(cid, server1)!! }
        assertEquals(listOf("GITHUB_TOKEN"), made.secretNames)
        assertEquals(at(10), made.updatedAt)

        push("localMcpServers" to listOf(local(server1, "Old name", at(5))))
        assertEquals("GitHub", runBlocking { serverRepo.get(cid, server1)!!.name })
        push("localMcpServers" to listOf(local(server1, "GitHub work", at(20))))
        assertEquals("GitHub work", runBlocking { serverRepo.get(cid, server1)!!.name })

        push("tombstones" to listOf(tombstone("localMcpServers", server1)))
        assertNull(runBlocking { serverRepo.get(cid, server1) })
    }

    @Test
    fun `a Mac-run server is held to the routes' checks, an argument that looks like a key among them`() {
        val token = "ghp_" + ('a'..'z').joinToString("") + "0123456789"
        push("localMcpServers" to listOf(local(server1, "GitHub", at(10))))

        val result = push("localMcpServers" to listOf(
            local(server2, "GitHub", at(10)),
            local("lms_" + "f".repeat(32), "Keyed", at(10), args = """["--api-key=$token"]"""),
            local("lms_" + "e".repeat(32), "Named", at(10), secretNames = """["github token"]"""),
            local("not-an-lms-id", "Bad", at(10)),
        ))

        assertEquals(
            listOf(
                "localMcpServers:$server2:LOCAL_MCP_SERVER_NAME_TAKEN", "localMcpServers:lms_${"f".repeat(32)}:LOCAL_MCP_SERVER_ARG_SECRET",
                "localMcpServers:lms_${"e".repeat(32)}:LOCAL_MCP_SERVER_SECRET_NAME_INVALID", "localMcpServers:not-an-lms-id:SYNC_BAD_ROW",
            ),
            result.codes(),
        )
        assertFalse(token in ddb.scan { it.tableName(LOCAL_MCP_SERVERS_TABLE) }.items().toString())
        assertFalse(token in result.toJson().toString())
    }

    @Test
    fun `macKeys replaces what one Mac holds, leaves other Macs as they are, and survives a change to the server`() {
        push("localMcpServers" to listOf(local(server1, "GitHub", at(10)), local(server2, "Browser", at(10), secretNames = "[]")))

        push("macKeys" to listOf(macKeys(macA, "Ada's MacBook", server1, server2), macKeys(macB, "Studio", server1)))
        assertEquals(listOf(MacRef(macA, "Ada's MacBook"), MacRef(macB, "Studio")), macsOf(server1))
        assertEquals(listOf(MacRef(macA, "Ada's MacBook")), macsOf(server2))
        val recorded = ddb.scan { it.tableName(LOCAL_MCP_SERVERS_TABLE) }.items().toString()

        push("macKeys" to listOf(macKeys(macA, "Ada's MacBook", server1, server2)))
        assertEquals(recorded, ddb.scan { it.tableName(LOCAL_MCP_SERVERS_TABLE) }.items().toString())

        push("macKeys" to listOf(macKeys(macA, "Ada's Mac", server2)))
        assertEquals(listOf(MacRef(macB, "Studio")), macsOf(server1))
        assertEquals(listOf(MacRef(macA, "Ada's Mac")), macsOf(server2))

        push("localMcpServers" to listOf(local(server1, "GitHub work", at(20))))
        assertEquals(listOf(MacRef(macB, "Studio")), macsOf(server1))

        val bad = push("macKeys" to listOf(macKeys("not-a-runner", "X", server1), """{"deviceId":"$macA","localMcpServers":[]}"""))
        assertEquals(listOf("macKeys:not-a-runner:SYNC_BAD_ROW", "macKeys:$macA:SYNC_BAD_ROW"), bad.codes())
    }

    // ─── Coding preferences ──────────────────────────────────────────────────

    @Test
    fun `a coding preference may name what the same push made, a renamed connector by its new id, and last writer wins`() = runBlocking {
        tools.saveCustomerTool(cid, CustomerTool(
            name = "notion", description = "The Notion tools, from the MCP server at a.example (1 approved tool).", parameters = "",
            provider = "mcp", request = """{"url":"https://a.example/mcp"}""", responseTransform = "",
            discoveredTools = """[{"name":"search"}]""", originRef = "https://a.example/mcp",
        ))
        val project = "9b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01"
        val servers = """[{"kind":"connector","id":"notion"},{"kind":"local","id":"$server1"}]"""

        val result = push(
            "projects" to listOf("""{"id":"$project","name":"Website","updatedAt":"${at(1)}"}"""),
            "connectors" to listOf(mcp("notion", "https://b.example/mcp", at(1))),
            "localMcpServers" to listOf(local(server1, "GitHub", at(1))),
            "codingPreferences" to listOf(preference("project", project, "edit", at(10), servers), preference("chat", chat, "read", at(10))),
        )

        assertEquals(emptyList(), result.codes())
        val saved = preferenceRepo.get(cid, com.genflowly.models.api.CodingScope.PROJECT, project)!!
        assertEquals("edit", saved.level)
        assertEquals(listOf("connector:notion_2", "local:$server1"), saved.mcpServers.map { "${it.kind}:${it.id}" })
        assertEquals(at(10), saved.updatedAt)

        push("codingPreferences" to listOf(preference("project", project, "read", at(5))))
        assertEquals("edit", preferenceRepo.get(cid, com.genflowly.models.api.CodingScope.PROJECT, project)!!.level)
        push("codingPreferences" to listOf(preference("project", project, "edit_and_run", at(20))))
        assertEquals("edit_and_run", preferenceRepo.get(cid, com.genflowly.models.api.CodingScope.PROJECT, project)!!.level)

        push("tombstones" to listOf(tombstone("codingPreferences", "chat#$chat")))
        assertNull(preferenceRepo.get(cid, com.genflowly.models.api.CodingScope.CHAT, chat))
    }

    @Test
    fun `a coding preference is held to the routes' checks`() {
        val result = push("codingPreferences" to listOf(
            preference("chat", chat, "admin", at(10)),
            preference("chat", "9c0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c09", "edit", at(10)),
            preference("room", chat, "edit", at(10)),
            preference("chat", chat, "edit", at(10), """[{"kind":"local","id":"$server2"}]"""),
        ))

        assertEquals(
            listOf(
                "codingPreferences:chat#$chat:CODING_PREFERENCE_LEVEL_INVALID", "codingPreferences:chat#9c0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c09:CONVERSATION_NOT_FOUND",
                "codingPreferences:room#$chat:CODING_PREFERENCE_SCOPE_INVALID", "codingPreferences:chat#$chat:CODING_MCP_SERVER_NOT_FOUND",
            ),
            result.codes(),
        )
    }

    // ─── Pull: the settings snapshot ─────────────────────────────────────────

    @Test
    fun `a pull answers the settings snapshot when its hash isn't the Mac's, and a removed row is missing from it`() {
        keys["NOTION"] = true
        push(
            "connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(10)), openapi("pets", "https://pets.example.com/openapi.json", at(10), "list_pets")),
            "localMcpServers" to listOf(local(server1, "GitHub", at(10))),
            "macKeys" to listOf(macKeys(macA, "Ada's MacBook", server1)),
            "codingPreferences" to listOf(preference("chat", chat, "edit", at(10), """[{"kind":"local","id":"$server1"}]""")),
        )

        val settings = pull()["settings"]!!.jsonObject
        val hash = settings["hash"]!!.jsonPrimitive.content
        assertEquals(64, hash.length)
        val connectorRows = settings["connectors"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("notion", ConnectorsService.slugFor("https://pets.example.com/openapi.json")), connectorRows.map { it["id"]!!.jsonPrimitive.content })
        val notion = connectorRows[0]
        assertEquals("mcp", notion["kind"]!!.jsonPrimitive.content)
        assertEquals("https://mcp.notion.com/mcp", notion["ref"]!!.jsonPrimitive.content)
        assertEquals("NOTION", notion["credentialRef"]!!.jsonPrimitive.content)
        assertEquals("search", notion["tools"]!!.jsonArray[0].jsonObject["name"]!!.jsonPrimitive.content)
        assertEquals(at(10), notion["updatedAt"]!!.jsonPrimitive.content)
        assertEquals("true", notion["cloud"]!!.jsonPrimitive.content)
        val pets = connectorRows[1]
        assertEquals("false", pets["cloud"]!!.jsonPrimitive.content)
        assertEquals("list_pets", pets["operations"]!!.jsonArray[0].jsonObject["name"]!!.jsonPrimitive.content)
        assertEquals("json", pets["operations"]!!.jsonArray[0].jsonObject["responseTransform"]!!.jsonObject["mode"]!!.jsonPrimitive.content)
        val server = settings["localMcpServers"]!!.jsonArray.single().jsonObject
        assertEquals(server1, server["id"]!!.jsonPrimitive.content)
        assertEquals("""[{"id":"$macA","name":"Ada's MacBook"}]""", server["macs"].toString())
        val pref = settings["codingPreferences"]!!.jsonArray.single().jsonObject
        assertEquals(listOf("chat", chat, "edit", at(10)), listOf("scope", "id", "level", "updatedAt").map { pref[it]!!.jsonPrimitive.content })

        assertNull(pull(hash)["settings"])
        assertEquals(hash, pull("stale")["settings"]!!.jsonObject["hash"]!!.jsonPrimitive.content)

        push("tombstones" to listOf(tombstone("localMcpServers", server1)))
        val after = pull(hash)["settings"]!!.jsonObject
        assertNotEquals(hash, after["hash"]!!.jsonPrimitive.content)
        assertEquals(JsonArray(emptyList()), after["localMcpServers"])
        assertEquals(emptyList(), after["codingPreferences"]!!.jsonArray.single().jsonObject["mcpServers"]!!.jsonArray)
    }

    @Test
    fun `the snapshot names every connector key the cloud has and when it was saved, and a key that replaces one changes it (UA-890)`() {
        fun named(settings: JsonObject) = settings["connectorKeys"]!!.jsonArray.map { key -> key.jsonObject.mapValues { it.value.jsonPrimitive.content } }
        val none = pull()["settings"]!!.jsonObject
        assertEquals(emptyList(), named(none))

        savedKeys["NOTION"] = at(2)
        savedKeys["CRM"] = at(1)
        val two = pull(none["hash"]!!.jsonPrimitive.content)["settings"]!!.jsonObject
        assertEquals(listOf(mapOf("credentialRef" to "CRM", "savedAt" to at(1)), mapOf("credentialRef" to "NOTION", "savedAt" to at(2))), named(two))
        assertNull(pull(two["hash"]!!.jsonPrimitive.content)["settings"])

        savedKeys["CRM"] = at(3)
        assertEquals(at(3), named(pull(two["hash"]!!.jsonPrimitive.content)["settings"]!!.jsonObject).first()["savedAt"])
    }

    @Test
    fun `a key stored in the cloud changes the snapshot's hash`() {
        push("connectors" to listOf(mcp("notion", "https://mcp.notion.com/mcp", at(10))))
        val before = pull()["settings"]!!.jsonObject["hash"]!!.jsonPrimitive.content

        keys["NOTION"] = true

        assertNotEquals(before, pull(before)["settings"]!!.jsonObject["hash"]!!.jsonPrimitive.content)
    }

    private companion object {
        const val chat = "9c0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c01"
    }
}
