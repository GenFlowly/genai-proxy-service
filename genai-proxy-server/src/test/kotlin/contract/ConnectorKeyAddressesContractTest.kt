package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE
import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.messages.ToolMessage
import com.genflowly.models.api.ConnectMcpConnectorRequest
import com.genflowly.models.api.ConnectorOperation
import com.genflowly.models.api.CustomerTool
import com.genflowly.models.api.DiscoverMcpConnectorRequest
import com.genflowly.models.api.DryRunCustomerToolRequest
import com.genflowly.models.api.ImportOpenApiConnectorRequest
import com.genflowly.models.api.McpConnectorTool
import com.genflowly.models.api.UpsertCustomerToolRequest
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.KeyAddressList
import com.genflowly.repository.KeyPlace
import com.genflowly.service.ConnectorKeyAddresses
import com.genflowly.service.ConnectorsService
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerToolsService
import com.genflowly.service.KeyAddressMigration
import com.genflowly.service.KeyAddressMigration.Mode
import com.genflowly.utils.HostResolver
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.io.File
import java.net.InetAddress
import java.time.Instant
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest

/**
 * Where a connector's key may be sent (UA-810), on DynamoDB Local with the real services: a key
 * keeps the addresses that came with its value, nobody who only has the account adds one by saving
 * a connector, and the migration gives the keys stored before their list. What the engine does with
 * a list is genai-engine/tests/test_key_addresses.py.
 */
@Tag("contract")
class ConnectorKeyAddressesContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ConnectorKeyAddressesContractTest")
    private val keys = CustomerCredentialsRepository(ddb, logger)
    private val tools = CustomerToolsRepository(ddb, logger)
    private val appScope = AppScope()
    private var now = Instant.now()
    private val addresses = ConnectorKeyAddresses(keys, tools) { now }
    private val kms = mockk<KMSProvider>().also { coEvery { it.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" } }
    private val json = Json { ignoreUnknownKeys = true }
    private var asked = 0
    private val http = HttpClient(MockEngine { asked++; respond("""{"ok":true}""") })
    private val connectors = ConnectorsService(tools, json, http, "http://retrieval:5001", keyAddresses = addresses)
    private val customerTools = CustomerToolsService(tools, json, http, "http://retrieval:5001", keyAddresses = addresses)

    private fun credentials(required: Boolean = false, repository: CustomerCredentialsRepository = keys) = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), appScope, mockk(relaxed = true),
        mockk(relaxed = true), requireKeyAddresses = required, keyAddresses = addresses,
        hostResolver = HostResolver { listOf(InetAddress.getByAddress(byteArrayOf(93, 184.toByte(), 216.toByte(), 34))) },
    )

    private fun migration(mode: Mode) = KeyAddressMigration(keys, tools, appScope, mode)

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CUSTOMER_TOOL_CREDENTIALS_TABLE, CUSTOMER_TOOLS_TABLE)

    @AfterTest
    fun tearDown() = appScope.shutdown()

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    /** A key as earlier versions stored it: no addresses, nor when it was typed. */
    private fun storeOld(name: String = "CRM", customerId: String = ME, value: String = "old-key") {
        ddb.putItem {
            it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE)
                .item(mapOf("customerId" to s(customerId), "toolType" to s(name), "authType" to s("api_key"), "credentials" to s(value)))
        }
    }

    private suspend fun storeTyped(vararg to: String, name: String = "CRM", value: String = "typed", required: Boolean = false) =
        credentials(required).storeToolCredentials(ME, name, "api_key", mapOf("token" to value), addresses = to.toList().ifEmpty { null })

    /** A key as today's Mac app sends its own copy: without addresses, whenever a connector's `cloud` is false. */
    private suspend fun fromMac(value: String, name: String = "CRM", to: List<String>? = null, with: CustomerCredentialsService = credentials()) =
        with.storeToolCredentials(ME, name, "api_key", mapOf("token" to value), addresses = to, fromMac = true)

    private suspend fun assertRefused(send: suspend () -> Unit) {
        val refused = assertFailsWith<InvalidInputException> { send() }
        assertEquals(KeyMessage.KEY_TYPE_ON_WEBSITE, refused.serverMessage)
        assertEquals(emptyMap(), refused.params)
    }

    private suspend fun stored(name: String = "CRM"): String? = keys.getCustomerToolCredentials(ME, name)?.get("credentials")?.s()

    /** What the Mac app goes by: the connectors the cloud has a key for. */
    private suspend fun cloud(): Map<String, Boolean> = connectors.listConnectors(ME).connectors.associate { it.id to it.cloud }

    private suspend fun list(name: String = "CRM", customerId: String = ME): List<String>? =
        keys.getCustomerToolCredentials(customerId, name)?.let { KeyAddressList.read(it) }

    /** A row saved without any of the checks, as one from before them. */
    private suspend fun existing(name: String, address: String, ref: String = "CRM", customerId: String = ME, status: String = "active", provider: String = "mcp", originRef: String = "", request: String = """{"method":"GET","url":"$address/mcp"}""") =
        tools.saveCustomerTool(customerId, CustomerTool(
            name = name, description = "Reads the CRM.", parameters = SCHEMA, provider = provider, request = request,
            credentialRef = ref, responseTransform = """{"mode":"text"}""", discoveredTools = """[{"name":"read"}]""", status = status,
            origin = if (originRef.isEmpty()) "manual" else "openapi", originRef = originRef,
        ))

    private fun httpTool(name: String, address: String, ref: String) = UpsertCustomerToolRequest(
        name = name, description = "Reads one contact of the CRM.", parameters = SCHEMA, provider = "http",
        request = """{"method":"GET","url":"$address/v1/contacts"}""", credentialRef = ref, responseTransform = """{"mode":"text"}""",
    )

    private fun operation(name: String, address: String) = ConnectorOperation(
        name = name, description = "Reads one contact of the CRM.", method = "GET", path = "/v1/contacts", parameters = json.parseToJsonElement(SCHEMA),
        request = json.parseToJsonElement("""{"method":"GET","url":"$address/v1/contacts"}"""), responseTransform = json.parseToJsonElement("""{"mode":"text"}"""),
    )

    /** Every way a connector or a tool that uses a key is saved. */
    private val saves: Map<String, suspend (String, String) -> Any> = mapOf(
        "connect" to { address, ref -> connectors.connectMcp(ME, ConnectMcpConnectorRequest(serverUrl = "$address/mcp", label = "Planted", credentialRef = ref, tools = MANIFEST)) },
        "import" to { address, ref -> connectors.importOpenApi(ME, ImportOpenApiConnectorRequest(specUrl = "$address/openapi.json", credentialRef = ref, operations = listOf(operation("planted_read", address)))) },
        "tool save" to { address, ref -> customerTools.saveTool(ME, httpTool("planted_tool", address, ref)) },
        "sync of an MCP server" to { address, ref -> connectors.syncMcp(ME, "planted", "Planted", "$address/mcp", ref, emptyMap(), MANIFEST, now.toString()) },
        "sync of an API" to { address, ref -> connectors.syncOpenApi(ME, "planted", "$address/openapi.json", ref, listOf(operation("planted_read", address)), now.toString()) },
    )

    // ── A key and its addresses are stored together ──────────────────────────

    @Test
    fun `a key keeps the addresses that came with it, and a new value replaces them`() = runTest {
        assertEquals(listOf(CRM, "$CRM:8443"), storeTyped(CRM, "$CRM:8443", CRM).toolCredentialStatus.addresses)
        assertEquals(listOf(CRM, "$CRM:8443"), list())
        storeTyped(EVIL, value = "junk")
        assertEquals(listOf(EVIL), list())
        // The real key, typed again: what was planted before it is gone.
        storeTyped(CRM)
        assertEquals(listOf(CRM), list())
        assertEquals(listOf(CRM), credentials().listToolCredentialStatuses(ME).toolCredentialStatuses.single().addresses)
        // One from an app that names none takes no list over either.
        storeTyped()
        assertNull(list())
    }

    // ── The copy of a key that a Mac app sends without addresses ─────────────

    @Test
    fun `of two connectors with one key name, a key typed for one stays when the Mac app sends its old one for the other`() = runTest {
        existing("crm", CRM)
        existing("billing", BILLING)
        fromMac("the-macs-key")
        assertEquals(mapOf("crm" to true, "billing" to true), cloud())
        storeTyped(CRM, value = "typed-on-the-website")
        assertEquals(mapOf("crm" to true, "billing" to false), cloud())
        assertRefused { fromMac("the-macs-key") }
        assertTrue("typed-on-the-website" in stored()!!)
        assertEquals(listOf(CRM), list())
        assertEquals(mapOf("crm" to true, "billing" to false), cloud())
    }

    @Test
    fun `a connector that moves to another address doesn't bring the Mac app's copy of its key there`() = runTest {
        existing("crm", CRM)
        storeOld()
        connectors.connectMcp(ME, ConnectMcpConnectorRequest(serverUrl = "$EVIL/mcp", name = "crm", credentialRef = "CRM", tools = MANIFEST))
        assertEquals(mapOf("crm" to false), cloud())
        assertRefused { fromMac("old-key") }
        assertEquals("old-key", stored())
        assertEquals(listOf(CRM), list())
        // Typed for the new address, it goes there, and the Mac app's copy still replaces nothing.
        storeTyped(EVIL, value = "typed-for-the-new-one")
        assertEquals(mapOf("crm" to true), cloud())
        assertRefused { fromMac("old-key") }
        assertTrue("typed-for-the-new-one" in stored()!!)
        assertEquals(listOf(EVIL), list())
    }

    @Test
    fun `the Mac app's key is taken where none is stored, or none with a list`() = runTest {
        fromMac("first")
        assertTrue("first" in stored()!!)
        fromMac("second")
        assertTrue("second" in stored()!!)
        storeOld("OLD")
        fromMac("newer", name = "OLD")
        assertTrue("newer" in stored("OLD")!!)
        credentials().storeToolCredentials(ME, "SETTINGS", "api_key", null, settings = mapOf("x" to "1"))
        fromMac("its first", name = "SETTINGS")
        assertTrue("its first" in stored("SETTINGS")!!)
        for (name in listOf("CRM", "OLD", "SETTINGS")) assertNull(list(name), name)
        // The list of a key that an older proxy replaced is none, and doesn't come back with the next key.
        storeTyped(CRM, name = "REPLACED")
        ddb.updateItem {
            it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE).key(mapOf("customerId" to s(ME), "toolType" to s("REPLACED")))
                .updateExpression("SET credentials = :c").expressionAttributeValues(mapOf(":c" to s("another")))
        }
        fromMac("after it", name = "REPLACED")
        assertTrue("after it" in stored("REPLACED")!!)
        assertFalse("keyAddresses" in keys.getCustomerToolCredentials(ME, "REPLACED")!!)
    }

    @Test
    fun `only the key that would lose its list is refused, and only from the Mac app without addresses`() = runTest {
        storeTyped(CRM)
        assertRefused { fromMac("the-macs-key") }
        // The next one of the same round, a built-in tool's, and settings alone.
        fromMac("another", name = "BILLING")
        assertTrue("another" in stored("BILLING")!!)
        storeTyped(name = "WEB_SEARCH")
        fromMac("search", name = "WEB_SEARCH")
        assertTrue("search" in stored("WEB_SEARCH")!!)
        credentials().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"), fromMac = true)
        assertEquals(listOf(CRM), list())
        // A Mac app that names the addresses replaces it, and so does another app that names none.
        fromMac("typed-on-the-mac", to = listOf(BILLING))
        assertTrue("typed-on-the-mac" in stored()!!)
        assertEquals(listOf(BILLING), list())
        storeTyped(value = "from-an-older-app")
        assertTrue("from-an-older-app" in stored()!!)
        assertNull(list())
    }

    @Test
    fun `a list saved while the Mac app's key is on its way stays, with its key`() = runTest {
        for (before in listOf("nothing", "a key without a list", "the list of another key")) {
            DynamoDbLocal.recreate(CUSTOMER_TOOL_CREDENTIALS_TABLE)
            if (before != "nothing") storeOld()
            if (before == "the list of another key") {
                ddb.updateItem {
                    it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE).key(mapOf("customerId" to s(ME), "toolType" to s("CRM")))
                        .updateExpression("SET keyAddresses = :l").expressionAttributeValues(mapOf(":l" to s(KeyAddressList.of("gone", listOf(EVIL)))))
                }
            }
            var overtaken = false
            val racing = spyk(ddb) {
                every { getItem(match<GetItemRequest> { it.key()["toolType"]?.s() == "CRM" }) } answers {
                    ddb.getItem(firstArg<GetItemRequest>()).also {
                        if (!overtaken) { overtaken = true; runBlocking { storeTyped(CRM, value = "typed-meanwhile") } }
                    }
                }
            }
            assertRefused { fromMac("the-macs-key", with = credentials(repository = CustomerCredentialsRepository(racing, logger))) }
            assertTrue("typed-meanwhile" in stored()!!, before)
            assertEquals(listOf(CRM), list(), before)
        }
    }

    @Test
    fun `an older proxy that replaces the key leaves the new one without a list`() = runTest {
        storeTyped(EVIL)
        ddb.updateItem {
            it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE).key(mapOf("customerId" to s(ME), "toolType" to s("CRM")))
                .updateExpression("SET credentials = :c").expressionAttributeValues(mapOf(":c" to s("another")))
        }
        assertNull(list())
    }

    @Test
    fun `an address that isn't public or in its exact form is refused, and so is one without a key`() = runTest {
        for (address in listOf("https://crm.example.com/", "http://crm.example.com", "https://nas.local", "https://10.0.0.5", "*", "")) {
            assertEquals(KeyMessage.KEY_ADDRESS_INVALID, assertFailsWith<InvalidInputException> { storeTyped(CRM, address) }.serverMessage, address)
        }
        assertEquals(KeyMessage.KEY_ADDRESS_INVALID, assertFailsWith<InvalidInputException> { storeTyped(*Array(21) { "https://a$it.example.com" }) }.serverMessage)
        assertFailsWith<InvalidInputException> {
            credentials().storeToolCredentials(ME, "CRM", "api_key", mapOf("token" to "x"), addresses = emptyList())
        }
        assertNull(keys.getCustomerToolCredentials(ME, "CRM"))
        storeTyped(CRM)
        // The addresses alone change nothing: whoever adds one has to know the key.
        assertFailsWith<InvalidInputException> {
            credentials().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"), addresses = listOf(EVIL))
        }
        credentials().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        assertEquals(listOf(CRM), list())
    }

    @Test
    fun `with the switch on a connector's key without addresses is refused, a built-in tool's is not`() = runTest {
        assertEquals(KeyMessage.KEY_PLAINTEXT_REFUSED, assertFailsWith<InvalidInputException> { storeTyped(required = true) }.serverMessage)
        assertNull(keys.getCustomerToolCredentials(ME, "CRM"))
        storeTyped(CRM, required = true)
        storeTyped(name = "WEB_SEARCH", required = true)
        credentials(required = true).storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        assertEquals(listOf(CRM), list())
        assertTrue(KeyPlace.TOOL.holdsKey(keys.getCustomerToolCredentials(ME, "WEB_SEARCH")!!))
    }

    @Test
    fun `once every key has its list one without addresses is refused, wherever the switch stands`() = runTest {
        storeTyped()
        keys.markKeyAddressMigrationDone()
        assertEquals(KeyMessage.KEY_PLAINTEXT_REFUSED, assertFailsWith<InvalidInputException> { storeTyped(value = "newer") }.serverMessage)
        storeTyped(CRM)
        storeTyped(name = "WEB_SEARCH")
        credentials().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        assertEquals(listOf(CRM), list())
    }

    private suspend fun connected() = credentials().listToolCredentialStatuses(ME).toolCredentialStatuses.associate { it.toolType to it.connected }

    @Test
    fun `a key counts as saved while one that uses it is at its address, and is never touched for that`() = runTest {
        storeTyped(CRM)
        val stored = keys.getCustomerToolCredentials(ME, "CRM")
        assertEquals(mapOf("CRM" to true), connected(), "nothing uses it yet")
        existing("crm", CRM)
        assertEquals(mapOf("CRM" to true), connected())
        existing("crm", EVIL)
        existing("theirs", CRM, customerId = OTHER)
        assertEquals(mapOf("CRM" to false), connected(), "its one connector went to another address")
        existing("crm_two", CRM)
        assertEquals(mapOf("CRM" to true), connected(), "one of two is enough")
        assertEquals(stored, keys.getCustomerToolCredentials(ME, "CRM"))
    }

    @Test
    fun `a key typed for the address a tool is about to get counts as saved at once`() = runTest {
        storeTyped(CRM)
        existing("crm", CRM)
        assertTrue(storeTyped(EVIL).toolCredentialStatus.connected)
        assertEquals(mapOf("CRM" to false), connected())
        existing("crm", EVIL)
        assertEquals(mapOf("CRM" to true), connected())
    }

    @Test
    fun `a key without a list counts as saved until every key has one, and a built-in tool's always`() = runTest {
        storeOld()
        storeTyped(name = "WEB_SEARCH")
        existing("crm", EVIL)
        existing("search", EVIL, ref = "WEB_SEARCH")
        assertEquals(mapOf("CRM" to true, "WEB_SEARCH" to true), connected())
        keys.markKeyAddressMigrationDone()
        assertEquals(mapOf("CRM" to false, "WEB_SEARCH" to true), connected())
    }

    @Test
    fun `a key that goes nowhere counts as none`() = runTest {
        storeOld()
        storeOld("UNUSED")
        storeTyped(name = "WEB_SEARCH")
        existing("crm", CRM)
        assertEquals(mapOf("CRM" to true, "UNUSED" to true, "WEB_SEARCH" to true), connected())
        migration(Mode.APPLY).run()
        assertEquals(mapOf("CRM" to true, "UNUSED" to false, "WEB_SEARCH" to true), connected())
        assertFalse(credentials().storeToolCredentials(ME, "UNUSED", "api_key", null, settings = mapOf("x" to "1")).toolCredentialStatus.connected)
        assertTrue(storeTyped(CRM, name = "UNUSED").toolCredentialStatus.connected)
    }

    // ── A key stands where a server reads it and publishes none ───────────────

    private val inBody = """{"method":"POST","url":"$CRM/v1/notes","body":{"text":"{{credential.token}}"}}"""

    private fun note(request: String = inBody, status: String = "draft") = httpTool("crm_note", CRM, "CRM").copy(request = request, status = status)

    private fun noteOperation(name: String = "crm_note", request: String = inBody) = operation(name, CRM).copy(request = json.parseToJsonElement(request))

    private suspend fun syncNote(updatedAt: String, vararg operations: ConnectorOperation) =
        connectors.syncOpenApi(ME, "crm", "$CRM/openapi.json", "CRM", operations.toList(), updatedAt)

    @Test
    fun `a tool that puts its key elsewhere is refused wherever one is saved or tested`() = runTest {
        storeTyped(CRM)
        val ways = mapOf<String, suspend () -> Any>(
            "tool save" to { customerTools.saveTool(ME, note()) },
            "test" to { customerTools.dryRunTool(ME, "crm_note", DryRunCustomerToolRequest(tool = note())) },
            "import" to { connectors.importOpenApi(ME, ImportOpenApiConnectorRequest(specUrl = "$CRM/openapi.json", credentialRef = "CRM", operations = listOf(noteOperation()))) },
            "sync of an API" to { syncNote(now.toString(), noteOperation()) },
        )
        for ((way, act) in ways) {
            val refused = assertFailsWith<InvalidInputException>(way) { act() }
            assertTrue("{{credential.token}} stands where a key can't go" in refused.message.orEmpty(), "$way: ${refused.message}")
        }
        assertEquals(ToolMessage.TOOL_KEY_PLACE_NOT_ALLOWED, assertFailsWith<InvalidInputException> { ways.getValue("tool save")() }.serverMessage)
        assertEquals(0, asked)
        assertEquals(emptyList(), tools.listCustomerTools(ME))
        customerTools.saveTool(ME, note("""{"method":"GET","url":"$CRM/v1/notes?api_key={{credential.token}}","headers":{"Authorization":"Bearer {{credential.token}}"}}"""))
    }

    @Test
    fun `one that did so before can be tested, described anew and turned off, not changed`() = runTest {
        existing("crm_note", CRM, provider = "http", request = inBody)
        customerTools.dryRunTool(ME, "crm_note", DryRunCustomerToolRequest())
        customerTools.dryRunTool(ME, "crm_note", DryRunCustomerToolRequest(tool = note()))
        assertEquals(2, asked)
        customerTools.saveTool(ME, note(status = "disabled"))
        assertEquals("disabled", tools.getCustomerTool(ME, "crm_note")!!.status)
        assertFailsWith<InvalidInputException> { customerTools.saveTool(ME, note(inBody.replace("notes", "posts"))) }
        assertFailsWith<InvalidInputException> { customerTools.saveTool(ME, note().copy(credentialRef = "WIKI")) }
        assertFailsWith<InvalidInputException> { customerTools.saveTool(ME, note().copy(name = "crm_note_two")) }

        setUp()
        existing("crm_note", CRM, provider = "http", request = inBody, originRef = "$CRM/openapi.json")
        syncNote(now.plusSeconds(60).toString(), noteOperation().copy(description = "Writes one note into the CRM."))
        assertEquals("Writes one note into the CRM.", tools.getCustomerTool(ME, "crm_note")!!.description)
        assertFailsWith<InvalidInputException> { syncNote(now.plusSeconds(120).toString(), noteOperation(), noteOperation("crm_other")) }
        assertEquals(1, tools.listCustomerTools(ME).size)
    }

    @Test
    fun `an API whose key stands elsewhere can be imported again as it is, by its own customer`() = runTest {
        suspend fun import(customerId: String = ME, ref: String = "CRM", vararg operations: ConnectorOperation = arrayOf(noteOperation(), operation("crm_read", CRM))) =
            connectors.importOpenApi(customerId, ImportOpenApiConnectorRequest(specUrl = "$CRM/openapi.json", credentialRef = ref, operations = operations.toList()))
        existing("crm_note", CRM, provider = "http", request = inBody, originRef = "$CRM/openapi.json")
        import()
        assertEquals(setOf("crm_note", "crm_read"), tools.listCustomerTools(ME).map { it.name }.toSet())
        assertEquals(json.parseToJsonElement(inBody), json.parseToJsonElement(tools.getCustomerTool(ME, "crm_note")!!.request))
        for ((case, act) in mapOf<String, suspend () -> Any>(
            "changed" to { import(operations = arrayOf(noteOperation(request = inBody.replace("notes", "posts")))) },
            "with another key" to { import(ref = "WIKI") },
            "a new operation" to { import(operations = arrayOf(noteOperation(), noteOperation("crm_other"))) },
            "another customer's" to { import(customerId = OTHER) },
        )) assertTrue("{{credential.token}} stands where a key can't go" in assertFailsWith<InvalidInputException>(case) { act() }.message.orEmpty(), case)
        assertEquals(emptyList(), tools.listCustomerTools(OTHER))
        assertEquals(2, tools.listCustomerTools(ME).size)
    }

    @Test
    fun `discovery sends no header that isn't a connector's to set`() = runTest {
        for (name in listOf("Host", "X-Forwarded-Host", "Fly-Replay", "Bad Name")) {
            assertFailsWith<InvalidInputException>(name) {
                connectors.discoverMcp(ME, DiscoverMcpConnectorRequest(serverUrl = "$CRM/mcp", headers = mapOf(name to "x")))
            }
        }
        assertEquals(0, asked)
        connectors.discoverMcp(ME, DiscoverMcpConnectorRequest(serverUrl = "$CRM/mcp", headers = mapOf("Authorization" to "Bearer {{credential.token}}", "X-Team" to "a")))
        assertEquals(1, asked)
    }

    // ── Saving a connector never adds its address ─────────────────────────────

    @Test
    fun `no way of saving a connector adds its address to a key`() = runTest {
        for ((way, save) in saves) {
            setUp()
            existing("crm", CRM)
            storeOld()
            save(EVIL, "CRM")
            assertEquals(listOf(CRM), list(), way)
            // Nor does a second one, now that the first is there.
            saves.getValue("tool save")("$EVIL:8443", "CRM")
            assertEquals(listOf(CRM), list(), way)

            // Nor do the addresses of others, for a key that works where no list can name it.
            for (used in listOf(emptyList(), listOf(V6), listOf(V6, CRM))) {
                setUp()
                used.forEachIndexed { i, address -> existing("crm_$i", address) }
                storeOld()
                save(EVIL, "CRM")
                assertNull(list(), "$way, with a key used at $used")
            }

            setUp()
            storeTyped(CRM)
            save(EVIL, "CRM")
            assertEquals(listOf(CRM), list(), "$way, with a key that has its list")
        }
    }

    @Test
    fun `changing a connector's address doesn't take its key along`() = runTest {
        existing("planted_tool", CRM, provider = "http")
        storeOld()
        saves.getValue("tool save")(EVIL, "CRM")
        assertEquals(listOf(CRM), list())
    }

    @Test
    fun `an app that names no address stores the key, then its connector, and it works as before`() = runTest {
        existing("crm", CRM)
        storeTyped()
        saves.getValue("connect")("https://new.example.com", "CRM")
        assertNull(list())
        // An hour later the key has arrived: what is saved from then on adds nothing. (The row has the
        // time the key was stored, which on a slow machine is seconds after `now` was read.)
        now = now.plus(ConnectorKeyAddresses.ON_ITS_WAY).plusSeconds(60)
        saves.getValue("tool save")(EVIL, "CRM")
        assertEquals(listOf(CRM, "https://new.example.com"), list())
    }

    @Test
    fun `saving settings doesn't make an old key a new one`() = runTest {
        existing("crm", CRM)
        storeOld()
        credentials().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        saves.getValue("connect")(EVIL, "CRM")
        assertEquals(listOf(CRM), list())
    }

    @Test
    fun `a key that no connector used works for its next one, and the migration lists that`() = runTest {
        storeOld()
        saves.getValue("connect")(CRM, "CRM")
        assertNull(list())
        saves.getValue("tool save")(EVIL, "CRM")
        assertEquals(listOf(CRM), list())

        setUp()
        storeOld()
        saves.getValue("connect")(CRM, "CRM")
        migration(Mode.APPLY).run()
        assertEquals(listOf(CRM), list())
    }

    @Test
    fun `another customer's connectors and keys play no part`() = runTest {
        existing("crm", EVIL, customerId = OTHER)
        existing("crm", CRM)
        storeOld()
        storeOld(customerId = OTHER)
        saves.getValue("tool save")("https://third.example.com", "CRM")
        assertEquals(listOf(CRM), list())
        assertNull(list(customerId = OTHER))
    }

    /** The ways to name a key beside [saves]. */
    private val naming = mapOf<String, suspend (String, String) -> Any>(
        "discover" to { address, ref -> connectors.discoverMcp(ME, DiscoverMcpConnectorRequest(serverUrl = "$address/mcp", credentialRef = ref)) },
        "test" to { address, ref -> customerTools.dryRunTool(ME, "planted_tool", DryRunCustomerToolRequest(tool = httpTool("planted_tool", address, ref))) },
        "key save" to { address, ref -> storeTyped(address, name = ref) },
    )

    @Test
    fun `a built-in tool's key name is refused wherever a connector names its key`() = runTest {
        storeTyped(name = "WEB_SEARCH")
        for ((way, act) in saves + naming) {
            for (ref in listOf("WEB_SEARCH", " WEB_SEARCH ").take(if (way == "key save") 1 else 2)) {
                assertEquals(KeyMessage.KEY_NAME_RESERVED, assertFailsWith<InvalidInputException>(way) { act(EVIL, ref) }.serverMessage, way)
            }
        }
        assertEquals(0, asked)
        assertEquals(emptyList(), tools.listCustomerTools(ME))
    }

    /** The names the engine refuses too, and those it reads as the proxy does. */
    @Test
    fun `a key name the engine would read otherwise is refused wherever one is given`() = runTest {
        val cases = Json.parseToJsonElement(File("../genai-engine/tests/fixtures/key_names.json").readText())
            .jsonObject.getValue("names").jsonArray.map { it.jsonObject }
            .map { it.getValue("credentialRef").jsonPrimitive.content to it.getValue("name").jsonPrimitive.contentOrNull }
        assertTrue(cases.size >= 15)
        val ways = saves + naming + mapOf<String, suspend (String, String) -> Any>("key save without an address" to { _, ref -> storeTyped(name = ref) })
        for ((ref, name) in cases) {
            if (name != null) {
                ConnectorKeyAddresses.requireOwnName(ref)
                assertEquals(name, ref.trim())
                continue
            }
            for ((way, act) in ways) {
                assertEquals(KeyMessage.KEY_NAME_INVALID, assertFailsWith<InvalidInputException>("$way: $ref") { act(EVIL, ref) }.serverMessage, way)
            }
            assertNull(keys.getCustomerToolCredentials(ME, ref))
        }
        assertEquals(0, asked)
        assertEquals(emptyList(), tools.listCustomerTools(ME))
    }

    // ── What the apps are told ────────────────────────────────────────────────

    @Test
    fun `a connector has its key in the cloud only when that key goes to its address`() = runTest {
        existing("crm", CRM)
        existing("moved", EVIL)
        existing("open", EVIL, ref = "")
        existing("search", EVIL, ref = "WEB_SEARCH")
        existing("contacts_read", CRM, provider = "http", originRef = "$CRM/openapi.json")
        existing("contacts_write", EVIL, provider = "http", originRef = "$CRM/openapi.json")
        storeTyped(name = "WEB_SEARCH")
        suspend fun cloud(): Map<String, Boolean> = connectors.listConnectors(ME).connectors.associate { it.id to it.cloud }.also { listed ->
            assertEquals(listed, connectors.synced(ME).associate { it["id"].toString().trim('"') to (it["cloud"].toString() == "true") })
        }
        val spec = ConnectorsService.slugFor("$CRM/openapi.json")

        assertEquals(
            mapOf("crm" to listOf(CRM), "moved" to listOf(EVIL), "open" to listOf(EVIL), "search" to listOf(EVIL), spec to listOf(CRM, EVIL).sorted()),
            connectors.listConnectors(ME).connectors.associate { it.id to it.addresses },
        )
        assertEquals(mapOf("crm" to false, "moved" to false, "open" to true, "search" to false, spec to false), cloud())
        storeOld()
        assertEquals(mapOf("crm" to true, "moved" to true, "open" to true, "search" to false, spec to true), cloud())
        storeTyped(CRM)
        assertEquals(mapOf("crm" to true, "moved" to false, "open" to true, "search" to false, spec to false), cloud())
        storeOld()
        keys.markKeyAddressMigrationDone()
        assertEquals(mapOf("crm" to false, "moved" to false, "open" to true, "search" to false, spec to false), cloud())
    }

    // ── The migration ─────────────────────────────────────────────────────────

    private suspend fun beforeLists() {
        existing("crm", CRM)
        existing("crm_draft", "https://draft.example.com", status = "draft")
        existing("crm_tool", "$CRM:8443", provider = "http", status = "disabled")
        existing("wiki", "https://wiki.example.com", ref = "WIKI")
        existing("search_one", EVIL, ref = "WEB_SEARCH")
        existing("spec_a", EVIL, ref = "WEB_SEARCH", provider = "http", originRef = "$EVIL/spec")
        existing("spec_b", EVIL, ref = "WEB_SEARCH", provider = "http", originRef = "$EVIL/spec")
        storeOld("CRM")
        storeOld("UNUSED")
        storeOld("WEB_SEARCH")
        storeTyped("https://wiki.example.com", name = "WIKI")
        // Where no key goes, or not that way: three connectors at no address, two with their key elsewhere.
        existing("crm_v6", V6)
        existing("wiki_umlaut", "https://b\u00fccher.example.com", ref = "WIKI")
        existing("wiki_user", "https://me@wiki.example.com", ref = "WIKI")
        existing("no_key", V6, ref = "NOT_SAVED")
        existing("crm_note", CRM, provider = "http", request = inBody)
        for (name in listOf("crm_post", "crm_get")) {
            existing(name, CRM, provider = "http", originRef = "$CRM/openapi.json", request = """{"method":"GET","url":"$CRM/v1/{{credential.token}}"}""")
        }
        // What is left out of a request once this is done: one connector and one API. What a page could show: one.
        fun wiki(headers: String) = """{"method":"GET","url":"https://wiki.example.com/mcp","headers":$headers}"""
        existing("wiki_cookie", "", ref = "WIKI", request = wiki("""{"Cookie":"s={{credential.token}}","X-Customer-Id":"7"}"""))
        for (name in listOf("wiki_post", "wiki_get")) {
            existing(name, "", ref = "WIKI", provider = "http", originRef = "https://wiki.example.com/openapi.json", request = wiki("""{"X-Forwarded-Host":"a"}"""))
        }
        existing("wiki_file", "", ref = "WIKI", request = wiki("""{"Host":"a","X-File-Name":"{{credential.token}}"}"""))
        existing("crm", "https://other.example.com", customerId = OTHER)
        storeOld("CRM", customerId = OTHER)
        credentials().storeToolCredentials(ME, "ONLY_SETTINGS", "api_key", null, settings = mapOf("x" to "1"))
    }

    private val counts = KeyAddressMigration.Result(
        alreadyDone = false, keys = 4, listed = 1, unlisted = 3, atSeveralAddresses = 1, unused = 1, connectorsWithBuiltInKey = 2,
        connectorsAtNoAddress = 3, connectorsWithMisplacedKey = 2, connectorsWithRoutingHeader = 2, connectorsWithKeyInOtherHeader = 1,
    )

    @Test
    fun `a dry run counts and writes nothing`() = runTest {
        beforeLists()
        assertEquals(counts, migration(Mode.DRY_RUN).run())
        assertEquals(listOf(null, null, null), listOf(list(), list("UNUSED"), list(customerId = OTHER)))
        assertFalse(keys.isKeyAddressMigrationDone())
    }

    @Test
    fun `applied, every key gets the addresses of what uses it, and the marker says so`() = runTest {
        beforeLists()
        assertEquals(counts, migration(Mode.APPLY).run())
        assertEquals(listOf(CRM, "$CRM:8443", "https://draft.example.com"), list())
        assertEquals(emptyList(), list("UNUSED"))
        assertEquals(listOf("https://wiki.example.com"), list("WIKI"))
        assertEquals(listOf("https://other.example.com"), list(customerId = OTHER))
        assertNull(list("WEB_SEARCH"))
        assertTrue(keys.isKeyAddressMigrationDone())
        // The item the engine asks for (graph/tool_credentials.py, MIGRATION_KEY).
        assertEquals(1, ddb.query {
            it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE).keyConditionExpression("customerId = :c AND toolType = :t")
                .expressionAttributeValues(mapOf(":c" to s("SYSTEM#MIGRATION#KEY_ADDRESSES"), ":t" to s("DONE")))
        }.count())
        assertEquals(KeyAddressMigration.Result(alreadyDone = true), migration(Mode.APPLY).run())
    }

    @Test
    fun `a key without a list that turns up later gets none from the connectors there are`() = runTest {
        migration(Mode.APPLY).run()
        existing("crm", EVIL)
        storeOld()
        saves.getValue("tool save")(EVIL, "CRM")
        assertNull(list())
    }

    @Test
    fun `a key replaced or listed since it was read is left alone`() = runTest {
        storeOld()
        val read = keys.getCustomerToolCredentials(ME, "CRM")!!
        storeTyped(CRM)
        assertFalse(keys.listToolKeyAddresses(ME, read, listOf(EVIL)))
        storeOld()
        assertTrue(keys.listToolKeyAddresses(ME, read, listOf(CRM)))
        assertFalse(keys.listToolKeyAddresses(ME, read, listOf(EVIL)))
        assertFalse(keys.listToolKeyAddresses(OTHER, read, listOf(EVIL)))
        assertEquals(listOf(CRM), list())
        assertNull(keys.getCustomerToolCredentials(OTHER, "CRM"))
    }

    @Test
    fun `a run that fails leaves no marker`() = runTest {
        beforeLists()
        val broken = mockk<CustomerToolsRepository>()
        coEvery { broken.countConnectorsNaming(any()) } returns 0
        coEvery { broken.listCustomerTools(any()) } throws RuntimeException("DynamoDB is away")
        assertFailsWith<RuntimeException> { KeyAddressMigration(keys, broken, appScope, Mode.APPLY).run() }
        assertFalse(keys.isKeyAddressMigrationDone())
    }

    @Test
    fun `only the word apply applies`() {
        assertEquals(
            listOf(Mode.DRY_RUN, Mode.DRY_RUN, Mode.DRY_RUN, Mode.OFF, Mode.APPLY, Mode.APPLY),
            listOf(null, "", "dry-run", "off", "apply", " Apply ").map { Mode.of(it) },
        )
    }

    private companion object {
        const val ME = "CU-me"
        const val OTHER = "CU-other"
        const val CRM = "https://crm.example.com"
        const val EVIL = "https://evil.example.com"
        const val BILLING = "https://billing.example.com"
        const val V6 = "https://[2606:2800:220:1::1]"
        const val SCHEMA = """{"type":"object","properties":{}}"""
        val MANIFEST = listOf(McpConnectorTool(name = "read", description = "Reads."))
    }
}
