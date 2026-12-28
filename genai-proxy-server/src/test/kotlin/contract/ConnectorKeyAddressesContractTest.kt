package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE
import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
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
import io.mockk.mockk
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
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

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

    private fun credentials(required: Boolean = false) = CustomerCredentialsService(
        kms, keys, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), appScope, mockk(relaxed = true),
        mockk(relaxed = true), requireKeyAddresses = required,
        hostResolver = HostResolver { listOf(InetAddress.getByAddress(byteArrayOf(93, 184.toByte(), 216.toByte(), 34))) },
    )

    private fun migration(mode: Mode) = KeyAddressMigration(keys, tools, addresses, appScope, mode)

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

    private suspend fun list(name: String = "CRM", customerId: String = ME): List<String>? =
        keys.getCustomerToolCredentials(customerId, name)?.let { KeyAddressList.read(it) }

    /** A row saved without any of the checks, as one from before them. */
    private suspend fun existing(name: String, address: String, ref: String = "CRM", customerId: String = ME, status: String = "active", provider: String = "mcp", originRef: String = "") =
        tools.saveCustomerTool(customerId, CustomerTool(
            name = name, description = "Reads the CRM.", parameters = SCHEMA, provider = provider, request = """{"method":"GET","url":"$address/mcp"}""",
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
        assertTrue(ConnectorKeyAddresses.holdsKey(keys.getCustomerToolCredentials(ME, "WEB_SEARCH")!!))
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

            setUp()
            storeOld()
            save(EVIL, "CRM")
            assertEquals(emptyList(), list(), "$way, with a key nothing used")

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
        // An hour later the key has arrived: what is saved from then on adds nothing.
        now = now.plus(ConnectorKeyAddresses.ON_ITS_WAY).plusSeconds(1)
        saves.getValue("tool save")(EVIL, "CRM")
        assertEquals(listOf(CRM, "https://new.example.com"), list())
    }

    @Test
    fun `saving settings doesn't make an old key a new one`() = runTest {
        storeOld()
        credentials().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        saves.getValue("connect")(EVIL, "CRM")
        assertEquals(emptyList(), list())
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

    @Test
    fun `a built-in tool's key name is refused wherever a connector names its key`() = runTest {
        storeTyped(name = "WEB_SEARCH")
        val names = saves + mapOf<String, suspend (String, String) -> Any>(
            "discover" to { address, ref -> connectors.discoverMcp(ME, DiscoverMcpConnectorRequest(serverUrl = "$address/mcp", credentialRef = ref)) },
            "test" to { address, ref -> customerTools.dryRunTool(ME, "planted_tool", DryRunCustomerToolRequest(tool = httpTool("planted_tool", address, ref))) },
            "key save" to { address, ref -> storeTyped(address, name = ref) },
        )
        for ((way, act) in names) {
            for (ref in listOf("WEB_SEARCH", " WEB_SEARCH ").take(if (way == "key save") 1 else 2)) {
                assertEquals(KeyMessage.KEY_NAME_RESERVED, assertFailsWith<InvalidInputException>(way) { act(EVIL, ref) }.serverMessage, way)
            }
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
        existing("crm", "https://other.example.com", customerId = OTHER)
        storeOld("CRM", customerId = OTHER)
        credentials().storeToolCredentials(ME, "ONLY_SETTINGS", "api_key", null, settings = mapOf("x" to "1"))
    }

    private val counts = KeyAddressMigration.Result(
        alreadyDone = false, keys = 4, listed = 1, unlisted = 3, atSeveralAddresses = 1, unused = 1, connectorsWithBuiltInKey = 2,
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
        assertFailsWith<RuntimeException> { KeyAddressMigration(keys, broken, ConnectorKeyAddresses(keys, broken), appScope, Mode.APPLY).run() }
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
        const val SCHEMA = """{"type":"object","properties":{}}"""
        val MANIFEST = listOf(McpConnectorTool(name = "read", description = "Reads."))
    }
}
