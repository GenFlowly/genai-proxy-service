package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.di.AppScope
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.KeyMessage
import com.genflowly.models.api.CustomerDevice
import com.genflowly.models.api.GetDeviceKeysResponse
import com.genflowly.models.api.SealedCredential
import com.genflowly.models.api.ToolCredentialStatus
import com.genflowly.providers.EngineKeysClient
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.RewrapKey
import com.genflowly.providers.RewrapResponse
import com.genflowly.providers.SealingKey
import com.genflowly.providers.SealingKeyProvider
import com.genflowly.providers.WrappedKey
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.DeviceRecord
import com.genflowly.repository.KeyAddressList
import com.genflowly.repository.KeyPlace
import com.genflowly.repository.KeySave
import com.genflowly.repository.StoredKeys
import com.genflowly.service.ConnectorKeyAddresses
import com.genflowly.service.ConnectorsService
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.DeviceKeyDeliveryService
import com.genflowly.utils.HostResolver
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.net.InetAddress
import java.time.Duration
import java.time.Instant
import java.util.Base64
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse

/**
 * When a key was saved, on DynamoDB Local with the real services. The Macs take the later of two keys
 * by it, so nothing but the key moves it (UA-878). An app names the stored key by it, and a key that
 * was to replace that one never replaces another (UA-890).
 */
@Tag("contract")
class KeySavedAtContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("KeySavedAtContractTest")
    private val keys = CustomerCredentialsRepository(ddb, logger)
    private val tools = CustomerToolsRepository(ddb, logger)
    private val appScope = AppScope()
    private val addresses = ConnectorKeyAddresses(keys, tools)
    private val kms = mockk<KMSProvider>().also { coEvery { it.encrypt(any(), any()) } answers { "enc-${firstArg<String>()}" } }
    private val sealingKeys = mockk<SealingKeyProvider>().also { coEvery { it.current() } returns SealingKey("key-1", "RSAES_OAEP_SHA_256", "TUlJ") }
    private val connectors = ConnectorsService(tools, Json, mockk(), "http://retrieval:5001", keyAddresses = addresses)
    private val engine = mockk<EngineKeysClient>().also {
        coEvery { it.rewrap(any(), any(), any(), any()) } answers {
            RewrapResponse(arg<List<RewrapKey>>(3).map { key -> WrappedKey(key.kind, key.vendor, JsonObject(mapOf("v" to JsonPrimitive(1)))) })
        }
    }
    private val delivery = DeviceKeyDeliveryService(keys, mockk(relaxed = true), engine, logger)
    private val mac = DeviceRecord(CustomerDevice("7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", "Studio", "0.4.0", OLD, OLD, null), "public-key", "P-256")

    private fun service(repository: CustomerCredentialsRepository = keys) = CustomerCredentialsService(
        kms, repository, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), appScope, mockk(relaxed = true),
        mockk(relaxed = true), sealingKeys = sealingKeys, keyAddresses = addresses,
        hostResolver = HostResolver { listOf(InetAddress.getByAddress(byteArrayOf(93, 184.toByte(), 216.toByte(), 34))) },
    )

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CUSTOMER_API_KEY_TABLE, CUSTOMER_TOOL_CREDENTIALS_TABLE, CUSTOMER_TOOLS_TABLE, CUSTOMER_VECTOR_DB_CONFIG_TABLE)

    @AfterTest
    fun tearDown() = appScope.shutdown()

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun put(table: String, vararg attributes: Pair<String, String>) {
        ddb.putItem { it.tableName(table).item((mapOf("customerId" to ME, "createdAt" to OLD) + attributes).mapValues { (_, value) -> s(value) }) }
    }

    /** What the Macs are handed: each key by its name, with the time they compare by. */
    private suspend fun delivered(since: Instant? = null): Map<String, String> =
        delivery.deliver(ME, mac, since).keys.associate { "${it.kind}/${it.vendor}" to it.updatedAt }

    // ── The key's own time (UA-878) ──────────────────────────────────────────

    @Test
    fun `a change of the model, the priority or the thinking level leaves the key's time, and a new key moves it`() = runBlocking {
        for (vendor in listOf("OPENAI", "VOYAGE")) {
            keys.saveCustomerApiKey(ME, vendor, "enc-1")
            val saved = delivered()
            // A Mac that asked a minute later than this has the key for certain.
            val after = Instant.now().plus(DeviceKeyDeliveryService.SAVE_VISIBLE_WITHIN)
            keys.updateCustomerVendorConfig(ME, vendor, "a-model", 2, "high")
            keys.updateCustomerVendorConfig(ME, vendor, "another-model", 1)
            val row = keys.getCustomerVendorItems(ME).single { it["aiVendor"]?.s() == vendor }
            assertEquals(listOf("another-model", "1"), listOf(row["selectedModel"]?.s(), row["priority"]?.n()), "the change itself is saved")
            assertEquals(saved, delivered(), vendor)
            assertEquals(emptyMap(), delivered(since = after), "a Mac that has the key isn't handed it again")

            keys.saveCustomerApiKey(ME, vendor, "enc-2")
            assertEquals(1, delivered(since = after).size, vendor)
            keys.deleteCustomerApiKey(ME, vendor)
        }
    }

    @Test
    fun `a key from before this keeps its old time whatever changes beside it`() = runBlocking {
        put(CUSTOMER_API_KEY_TABLE, "aiVendor" to "OPENAI", "apiKey" to "enc-openai", "updatedAt" to LATER)
        put(CUSTOMER_API_KEY_TABLE, "aiVendor" to "VOYAGE", "apiKey" to "enc-voyage")
        put(CUSTOMER_TOOL_CREDENTIALS_TABLE, "toolType" to "WEB_SEARCH", "credentials" to "enc-search", "updatedAt" to LATER)
        put(CUSTOMER_VECTOR_DB_CONFIG_TABLE, "vendor" to "Zilliz", "endpoint" to "enc-endpoint", "token" to "enc-token", "updatedAt" to LATER)
        val before = mapOf("llm/OPENAI" to LATER, "embedding/VOYAGE" to OLD, "search/WEB_SEARCH" to LATER, "vectordb/Zilliz" to LATER)
        assertEquals(before, delivered())

        keys.updateCustomerVendorConfig(ME, "OPENAI", "a-model", 1)
        keys.updateCustomerVendorConfig(ME, "VOYAGE", "a-model", 1, "low")
        service().storeToolCredentials(ME, "WEB_SEARCH", "api_key", null, settings = mapOf("max_searches_per_turn" to "7"))
        ddb.updateItem {
            it.tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE).key(mapOf("customerId" to s(ME)))
                .updateExpression("SET platformClusterId = :c").expressionAttributeValues(mapOf(":c" to s("cluster-1")))
        }

        assertEquals(before, delivered())
        assertEquals(emptyMap(), delivered(since = Instant.parse(LATER).plus(DeviceKeyDeliveryService.SAVE_VISIBLE_WITHIN)))
    }

    @Test
    fun `the search key's settings leave its time, and settings alone have none`() = runBlocking {
        val none = service().storeToolCredentials(ME, "WEB_SEARCH", "api_key", null, settings = mapOf("max_searches_per_turn" to "3")).toolCredentialStatus
        assertNull(none.savedAt)
        assertFalse(none.connected)
        assertEquals(emptyMap(), delivered())

        val saved = service().storeToolCredentials(ME, "WEB_SEARCH", "api_key", mapOf("api_key" to "k")).toolCredentialStatus
        assertEquals(mapOf("search/WEB_SEARCH" to saved.savedAt), delivered())
        val changed = service().storeToolCredentials(ME, "WEB_SEARCH", "api_key", null, settings = mapOf("max_searches_per_turn" to "9")).toolCredentialStatus
        assertEquals(mapOf("max_searches_per_turn" to "9"), changed.settings)
        assertEquals(saved.savedAt, changed.savedAt)
        assertEquals(mapOf("search/WEB_SEARCH" to saved.savedAt), delivered())
    }

    // ── A key that was to replace another one than the stored (UA-890) ───────

    private fun sealed(value: String) = SealedCredential(
        1, "key-1", encoded(value.padEnd(SealedCredential.WRAPPED_KEY_BYTES)), encoded("iv".padEnd(SealedCredential.IV_BYTES)), encoded(value.padEnd(32)),
    )

    private fun encoded(text: String) = Base64.getEncoder().encodeToString(text.toByteArray())

    private suspend fun store(
        value: String, known: String? = null, name: String = "CRM", to: List<String>? = listOf(CRM), fromMac: Boolean = true,
        customerId: String = ME, settings: Map<String, String>? = null, with: CustomerCredentialsService = service(),
    ): ToolCredentialStatus = with.storeToolCredentials(
        customerId, name, "api_key", null, settings, sealed(value), to, fromMac = fromMac, knownSavedAt = known,
    ).toolCredentialStatus

    private fun row(name: String = "CRM", customerId: String = ME): Map<String, AttributeValue> = ddb.getItem {
        it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE).key(mapOf("customerId" to s(customerId), "toolType" to s(name))).consistentRead(true)
    }.item()

    private fun stored(name: String = "CRM", customerId: String = ME): SealedCredential =
        Json.decodeFromString(String(Base64.getDecoder().decode(row(name, customerId).getValue("credentials").s().removePrefix(SealedCredential.STORED_PREFIX))))

    /** Refused with the code of its own, and the row is as it was. */
    private suspend fun assertAnotherKey(why: String, send: suspend () -> Unit) {
        val before = row()
        val refused = assertFailsWith<ConflictException>(why) { send() }
        assertEquals(KeyMessage.KEY_CHANGED_MEANWHILE, refused.serverMessage, why)
        assertEquals(mapOf("name" to "CRM"), refused.params, "the name the sender gave, and nothing about the stored key")
        assertEquals(before, row(), why)
    }

    @Test
    fun `a key typed when none was stored is saved while that is so, and never over one`() = runBlocking {
        val first = store("typed on the Mac", known = NONE)
        assertEquals(sealed("typed on the Mac"), stored())
        assertEquals(first.savedAt, row().getValue("updatedAt").s())

        assertAnotherKey("another Mac that knew of none") { store("typed on another Mac", known = NONE) }
        assertAnotherKey("a time that no key has") { store("typed on another Mac", known = OLD) }
    }

    @Test
    fun `a key replaces the one its sender knew, and none that came after it`() = runBlocking {
        val first = store("first").savedAt!!
        val second = store("second", known = first, to = listOf(BILLING))
        assertEquals(sealed("second"), stored())
        assertEquals(listOf(BILLING), second.addresses)
        assertNotEquals(first, second.savedAt)

        // From the website, without the field, while a Mac was offline.
        val website = store("typed on the website", fromMac = false).savedAt!!
        assertAnotherKey("the key the Mac knew is gone") { store("the Mac's", known = second.savedAt, to = listOf(BILLING), settings = mapOf("x" to "1")) }
        store("the Mac's, typed after it", known = website)
        assertEquals(sealed("the Mac's, typed after it"), stored())
    }

    @Test
    fun `a key stored before this has a name too, and what changes beside a key doesn't rename it`() = runBlocking {
        put(CUSTOMER_TOOL_CREDENTIALS_TABLE, "toolType" to "CRM", "credentials" to "enc-old", "updatedAt" to OLD)
        assertEquals(OLD, service().listToolCredentialStatuses(ME).toolCredentialStatuses.single().savedAt)
        assertAnotherKey("knew of none") { store("the Mac's", known = NONE) }

        service().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        assertTrue(keys.listToolKeyAddresses(ME, row(), listOf(CRM)))
        assertEquals(OLD, service().listToolCredentialStatuses(ME).toolCredentialStatuses.single().savedAt)

        store("the Mac's", known = OLD)
        assertEquals(sealed("the Mac's"), stored())
    }

    @Test
    fun `a key that is gone holds nobody up`() = runBlocking {
        val known = store("first").savedAt
        service().removeToolCredentials(ME, "CRM")
        store("typed later", known = known)
        assertEquals(sealed("typed later"), stored())

        // All keys removed, and the settings kept: the row is there and no key in it.
        service().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"))
        keys.removeAllToolCredentials(ME)
        assertNull(service().listToolCredentialStatuses(ME).toolCredentialStatuses.single().savedAt)
        assertEquals(emptyList(), connectors.syncedKeys(ME))
        store("typed last", known = NONE)
        assertEquals(sealed("typed last"), stored())
    }

    @Test
    fun `the same sealed key sent again is taken and keeps its time, and one sealed anew is another key`() = runBlocking {
        val first = store("the Mac's", known = NONE)
        val synced = connectors.syncedKeys(ME)
        // Its answer was lost; its connector has another address now; the Mac knows its time; an app without the field.
        for ((known, to) in listOf(NONE to CRM, NONE to BILLING, first.savedAt to CRM, null to BILLING)) {
            val again = store("the Mac's", known = known, to = listOf(to), settings = mapOf("to" to to))
            assertEquals(first.copy(addresses = listOf(to), settings = mapOf("to" to to)), again, "$known, $to")
            assertEquals(sealed("the Mac's"), stored())
            assertEquals(synced, connectors.syncedKeys(ME), "the Macs' snapshot stays, else each would send its key again after every sync")
        }
        assertAnotherKey("sealed anew") { store("the Mac's, sealed anew", known = NONE) }
        assertNotEquals(first.savedAt, store("the Mac's, sealed anew").savedAt)
    }

    @Test
    fun `the same sealed key sent again while another one replaces it is another key`() = runBlocking {
        for (known in listOf(NONE, null)) {
            val first = store("the Mac's")
            var overtaken = false
            val racing = spyk(ddb) {
                every { getItem(any<GetItemRequest>()) } answers {
                    ddb.getItem(firstArg<GetItemRequest>()).also { if (!overtaken) { overtaken = true; runBlocking { store("typed meanwhile") } } }
                }
            }
            val send = suspend { store("the Mac's", known = known, with = service(CustomerCredentialsRepository(racing, logger))) }
            if (known != null) {
                assertEquals(KeyMessage.KEY_CHANGED_MEANWHILE, assertFailsWith<ConflictException> { send() }.serverMessage)
                assertEquals(sealed("typed meanwhile"), stored())
            } else {
                assertNotEquals(first.savedAt, send().savedAt)
                assertEquals(sealed("the Mac's"), stored())
            }
        }
    }

    @Test
    fun `a write the database did unseen, and does again, is that sender's own key`() = runBlocking {
        val twice = spyk(ddb) {
            every { updateItem(any<UpdateItemRequest>()) } answers {
                ddb.updateItem(firstArg<UpdateItemRequest>())
                ddb.updateItem(firstArg<UpdateItemRequest>())
            }
        }
        val answer = store("the Mac's", known = NONE, with = service(CustomerCredentialsRepository(twice, logger)))
        assertEquals(answer.savedAt, row().getValue("updatedAt").s())
        assertEquals(sealed("the Mac's"), stored())
    }

    /** Stores a key as a server whose clock says [at] does, with [meanwhile] done between its read and its write. */
    private suspend fun KeyPlace.save(value: String, at: Instant, known: String? = null, meanwhile: suspend () -> Unit = {}): KeySave {
        var read = false
        val server = object : DynamoDbClient by ddb {
            override fun getItem(request: GetItemRequest): GetItemResponse = ddb.getItem(request)
            override fun updateItem(request: UpdateItemRequest): UpdateItemResponse {
                if (!read) runBlocking { meanwhile() }
                read = true
                return ddb.updateItem(request)
            }
        }
        return StoredKeys(server) { at }.save(this, ME, if (sortKey == null) null else NAMES.getValue(this), key.map { "$value-$it" }, known, "website")
    }

    private fun KeyPlace.row(): Map<String, AttributeValue> = ddb.getItem {
        it.tableName(table).key(mapOf("customerId" to s(ME)) + listOfNotNull(sortKey?.let { name -> name to s(NAMES.getValue(this)) })).consistentRead(true)
    }.item()

    private fun KeyPlace.version(save: KeySave): Instant = Instant.parse(savedAt((save as KeySave.Saved).row))

    @Test
    fun `a key's version never goes back, whatever the servers' clocks say and whichever write is last`() = runBlocking {
        val noon = Instant.parse("2026-12-28T12:00:00Z")
        for (place in KeyPlace.entries) for (start in listOf("no key", "a key")) {
            setUp()
            if (start == "a key") place.save("before", noon)
            lateinit var first: KeySave
            val second = place.save("second", noon.plusSeconds(1)) { first = place.save("first", noon.plusSeconds(2)) }
            assertTrue(place.version(second) > place.version(first), "$place, $start")
            assertEquals("second-${place.key.first()}", place.row().getValue(place.key.first()).s())
            assertEquals(place.version(second).toString(), place.savedAt(place.row()))

            // A server from before this moves the time of the key that is there.
            val third = place.save("third", noon.plusSeconds(3)) {
                ddb.updateItem {
                    it.tableName(place.table).key(place.row().filterKeys { name -> name == "customerId" || name == place.sortKey })
                        .updateExpression("SET updatedAt = :at").expressionAttributeValues(mapOf(":at" to s(noon.plusSeconds(60).toString())))
                }
            }
            assertTrue(place.version(third) > noon.plusSeconds(60), "$place, $start")
        }
    }

    @Test
    fun `of keys sent at once without the field each is saved, and the last one written is the latest`() = runBlocking {
        for (place in KeyPlace.entries) {
            val saved = coroutineScope {
                (1..8).map { sender -> async(Dispatchers.IO) { "sender $sender" to place.version(place.save("sender $sender", Instant.now().minusSeconds(sender.toLong()))) } }
                    .awaitAll()
            }
            assertEquals(8, saved.map { it.second }.toSet().size, "$place")
            val last = saved.maxBy { it.second }
            assertEquals("${last.first}-${place.key.first()}" to last.second.toString(), place.row().getValue(place.key.first()).s() to place.savedAt(place.row()), "$place")
        }
    }

    @Test
    fun `a key that wasn't there yet when a Mac asked comes with its next ask, and not for ever`() = runBlocking {
        for (place in KeyPlace.entries) for (behind in listOf(0L, 20L)) {
            setUp()
            lateinit var asked: GetDeviceKeysResponse
            val saved = place.version(place.save("typed", Instant.now().minusSeconds(behind)) { asked = delivery.deliver(ME, mac, null) })
            assertEquals(emptyList(), asked.keys, "$place")
            val now = Instant.parse(asked.now)
            assertTrue(saved <= now, "$place")
            assertEquals(listOf(saved.toString()), delivery.deliver(ME, mac, now).keys.map { it.updatedAt }, "$place, $behind")
            assertEquals(emptyList(), delivery.deliver(ME, mac, saved.plusSeconds(60)).keys, "$place, $behind")
        }
    }

    @Test
    fun `no write of a key takes longer than a Mac's ask goes back`() = runBlocking {
        val limits = mutableListOf<Duration?>()
        fun note(request: DynamoDbRequest) { limits += request.overrideConfiguration().flatMap { it.apiCallTimeout() }.orElse(null) }
        val server = object : DynamoDbClient by ddb {
            override fun getItem(request: GetItemRequest): GetItemResponse = ddb.getItem(request)
            override fun updateItem(request: UpdateItemRequest): UpdateItemResponse = ddb.updateItem(request.also(::note))
            override fun transactWriteItems(request: TransactWriteItemsRequest) = ddb.transactWriteItems(request.also(::note))
        }
        for (place in KeyPlace.entries) StoredKeys(server).save(place, ME, NAMES[place], place.key.map { "key" }, null, "website")
        keys.saveStagedApiKey(ME, "VOYAGE", "enc-new")
        assertTrue(CustomerCredentialsRepository(server, logger).promoteStagedApiKey(ME, "VOYAGE", "enc-new") is KeySave.Saved)
        assertEquals(KeyPlace.entries.size + 1, limits.size)
        assertTrue(limits.all { it != null && it < DeviceKeyDeliveryService.SAVE_VISIBLE_WITHIN }, "$limits")
    }

    @Test
    fun `keys are read with every write before them, for a Mac, a list and whatever follows a save`() = runBlocking {
        val reads = mutableListOf<Pair<String, Boolean?>>()
        val watched = spyk(ddb) {
            every { getItem(any<GetItemRequest>()) } answers { firstArg<GetItemRequest>().let { reads += it.tableName() to it.consistentRead(); ddb.getItem(it) } }
            every { query(any<QueryRequest>()) } answers { firstArg<QueryRequest>().let { reads += it.tableName() to it.consistentRead(); ddb.query(it) } }
        }
        DeviceKeyDeliveryService(CustomerCredentialsRepository(watched, logger), mockk(relaxed = true), engine, logger).deliver(ME, mac, null)
        assertEquals(KeyPlace.entries.map { it.table to true }.toSet(), reads.toSet<Pair<String, Boolean?>>())

        val asks = mapOf<String, suspend CustomerCredentialsRepository.() -> Any?>(
            "the provider key" to { getCustomerApiKey("CLAUDE", ME) },
            "its version" to { savedAtOfApiKey(ME, "CLAUDE", "enc") },
            "the provider rows" to { getCustomerVendorItems(ME) },
            "the list of provider keys" to { getCustomerApiKeys(ME) },
            "any provider key" to { hasStoredVendorKey(ME) },
            "the vector database's row" to { getCustomerVectorDBConfigItem(ME) },
            "the vector database's state" to { getCustomerVectorDBConfigStatusList(ME) },
            "a vector database" to { hasVectorDBConfig(ME) },
            "a tool's key" to { getCustomerToolCredentials(ME, "WEB_SEARCH") },
            "the list of tool keys" to { listCustomerToolCredentials(ME) },
            "any key of a tool" to { hasToolCredentials(ME, "WEB_SEARCH") },
        )
        for ((what, ask) in asks) {
            reads.clear()
            CustomerCredentialsRepository(watched, logger).ask()
            assertTrue(reads.isNotEmpty() && reads.all { it.second == true }, "$what: $reads")
        }
    }

    @Test
    fun `an app without the field is treated as before`() = runBlocking {
        store("first", to = null)
        store("second", to = null)
        assertEquals(sealed("second"), stored())
        store("from the website", fromMac = false)
        // An old Mac app names no addresses, and the stored key has a list.
        val before = row()
        val refused = assertFailsWith<InvalidInputException> { store("the old Mac app's", to = null) }
        assertEquals(KeyMessage.KEY_TYPE_ON_WEBSITE, refused.serverMessage)
        assertEquals(before, row())
        store("a new Mac app's")
        assertEquals(sealed("a new Mac app's"), stored())
    }

    @Test
    fun `the field doesn't open what the addresses close`() = runBlocking {
        val listed = store("first").savedAt
        val before = row()
        val refused = assertFailsWith<InvalidInputException> { store("without addresses", known = listed, to = null) }
        assertEquals(KeyMessage.KEY_TYPE_ON_WEBSITE, refused.serverMessage)
        assertEquals(before, row())
        assertAnotherKey("both hold: another key is what the person has to know") { store("without addresses", known = NONE, to = null) }

        // A key whose list was written for another one has none, so the condition on the list is in the write as well.
        ddb.updateItem {
            it.tableName(CUSTOMER_TOOL_CREDENTIALS_TABLE).key(mapOf("customerId" to s(ME), "toolType" to s("CRM")))
                .updateExpression("SET keyAddresses = :l").expressionAttributeValues(mapOf(":l" to s(KeyAddressList.of("gone", listOf(CRM)))))
        }
        assertAnotherKey("found out by the write itself") { store("without addresses", known = NONE, to = null) }
        store("without addresses", known = listed, to = null)
        assertEquals(sealed("without addresses"), stored())
    }

    @Test
    fun `settings alone name no key`() = runBlocking {
        val refused = assertFailsWith<InvalidInputException> {
            service().storeToolCredentials(ME, "CRM", "api_key", null, settings = mapOf("x" to "1"), knownSavedAt = NONE)
        }
        assertEquals(KeyMessage.KEY_TOOL_CREDENTIALS_EMPTY, refused.serverMessage)
        assertTrue(row().isEmpty())
    }

    @Test
    fun `of keys sent at once over the same one exactly one is saved, and its sender alone is told so`() = runBlocking {
        for (start in listOf("no key", "a key")) {
            repeat(5) { round ->
                val name = "ROUND_${start.last()}$round"
                val known = if (start == "no key") NONE else store("first", name = name).savedAt!!
                val saved = coroutineScope {
                    (1..8).map { sender ->
                        async(Dispatchers.IO) {
                            try {
                                "sender $sender" to store("sender $sender", known = known, name = name)
                            } catch (e: ConflictException) {
                                assertEquals(KeyMessage.KEY_CHANGED_MEANWHILE, e.serverMessage)
                                null
                            }
                        }
                    }.awaitAll().filterNotNull()
                }
                assertEquals(1, saved.size, "$start, round $round")
                assertEquals(sealed(saved.single().first), stored(name))
                assertEquals(saved.single().second.savedAt, row(name).getValue("updatedAt").s())
            }
        }
    }

    @Test
    fun `the answer to a save names the key that was saved, not one that came right after it`() = runBlocking {
        val overtaken = mockk<CustomerCredentialsRepository>()
        coEvery { overtaken.saveCustomerToolCredentials(ME, "CRM", "api_key", any(), addresses = listOf(CRM), knownSavedAt = NONE) } coAnswers {
            keys.saveCustomerToolCredentials(ME, "CRM", "api_key", arg(3), addresses = listOf(CRM), knownSavedAt = NONE)
                .also { store("typed right after it") }
        }
        coEvery { overtaken.getCustomerToolCredentials(ME, "CRM") } answers { row() }
        val answer = store("the Mac's", known = NONE, with = service(overtaken))
        assertEquals(sealed("typed right after it"), stored())
        assertNotEquals(row().getValue("updatedAt").s(), answer.savedAt)
        assertAnotherKey("the Mac still knows its own") { store("the Mac's next", known = answer.savedAt) }
    }

    @Test
    fun `another account's key of the same name neither stops one nor is touched or named`() = runBlocking {
        val theirs = store("theirs", customerId = OTHER)
        val before = row(customerId = OTHER)
        assertEquals(emptyList(), service().listToolCredentialStatuses(ME).toolCredentialStatuses)
        assertEquals(emptyList(), connectors.syncedKeys(ME))

        val mine = store("mine", known = NONE)
        assertAnotherKey("their key's time isn't mine") { store("mine again", known = theirs.savedAt) }
        store("mine again", known = mine.savedAt)

        assertEquals(before, row(customerId = OTHER))
        assertEquals(sealed("theirs"), stored(customerId = OTHER))
        assertEquals(theirs.savedAt, service().listToolCredentialStatuses(OTHER).toolCredentialStatuses.single().savedAt)
    }

    @Test
    fun `the list, the answer to a save and the sync name a key alike, and none of them shows it`() = runBlocking {
        val crm = store("crm-secret")
        val billing = store("billing-secret", name = "BILLING")
        store("search-secret", name = "WEB_SEARCH", to = null)

        val listed = service().listToolCredentialStatuses(ME).toolCredentialStatuses
        assertEquals(mapOf("CRM" to crm.savedAt, "BILLING" to billing.savedAt), listed.filter { it.toolType != "WEB_SEARCH" }.associate { it.toolType to it.savedAt })
        assertEquals(delivered()["search/WEB_SEARCH"], listed.single { it.toolType == "WEB_SEARCH" }.savedAt)
        val synced = connectors.syncedKeys(ME)
        assertEquals("""[{"credentialRef":"BILLING","savedAt":"${billing.savedAt}"},{"credentialRef":"CRM","savedAt":"${crm.savedAt}"}]""", synced.toString().replace(" ", ""))

        val answers = Json.encodeToString(crm) + Json.encodeToString(listed) + synced
        for (name in listOf("CRM", "BILLING", "WEB_SEARCH")) {
            val credentials = row(name).getValue("credentials").s()
            val hash = Json.decodeFromString<KeyAddressList>(KeyAddressList.of(credentials, emptyList())).key
            for (secret in listOf(credentials, hash, stored(name).ciphertext, stored(name).wrappedKey)) assertFalse(secret in answers, name)
        }
    }

    private companion object {
        const val ME = "CU-me"
        const val OTHER = "CU-other"
        const val NONE = "none"
        const val CRM = "https://crm.example.com"
        const val BILLING = "https://billing.example.com"
        /** One of the keys a Mac is given, in each place that names them. */
        val NAMES = mapOf(KeyPlace.VENDOR to "CLAUDE", KeyPlace.TOOL to "WEB_SEARCH")
        const val OLD = "2026-01-05T10:00:00Z"
        const val LATER = "2026-03-05T10:00:00Z"
    }
}
