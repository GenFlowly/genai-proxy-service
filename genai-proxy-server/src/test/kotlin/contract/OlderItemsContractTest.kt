package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOL_CREDENTIALS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.EmbeddingConstants
import com.genflowly.config.IndexedWrites
import com.genflowly.di.AppScope
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ServerMessage
import com.genflowly.models.AccountClass
import com.genflowly.models.CustomerAccount
import com.genflowly.models.CustomerEntitlements
import com.genflowly.models.EmbeddingVendor
import com.genflowly.models.IndexEvent
import com.genflowly.providers.IndexEventQueue
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.service.AccountEmbeddingModelService
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerIndexAdminService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.IndexEvents
import com.genflowly.service.IndexSaves
import com.genflowly.service.OlderItems
import com.genflowly.service.PurgeJobRunner
import com.genflowly.service.PurgeJobWorker
import com.genflowly.service.entitlementServiceWith
import io.mockk.coEvery
import io.mockk.mockk
import io.mockk.spyk
import java.io.File
import java.time.Duration
import java.time.Instant
import java.util.Collections
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag

/** A model of another family makes older items cost money again, so nothing embeds them but the customer's own request. */
@Tag("contract")
class OlderItemsContractTest {
    private val logger = KotlinLogging.logger("OlderItemsContractTest")
    private val ada = "CU-ada"
    private val ben = "CU-ben"

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(CUSTOMER_API_KEY_TABLE, CUSTOMER_TOOL_CREDENTIALS_TABLE, CUSTOMER_PREFERENCES_TABLE, CUSTOMER_VECTOR_DB_CONFIG_TABLE, PURGE_JOBS_TABLE)

    private inner class Server(hasIndex: Boolean = true, can: CustomerEntitlements = CustomerEntitlements(true, true, true)) {
        val sent: MutableList<String> = Collections.synchronizedList(mutableListOf())
        var away = false
        private var now = Instant.parse("2026-12-29T10:00:00Z")
        private val saves = IndexSaves(on = hasIndex)
        private val told = Collections.synchronizedList(mutableListOf<IndexEvent>())
        private val ddb = DynamoDbLocal.clientWith { it.addExecutionInterceptor(IndexedWrites(told::add)) }
        private val queue = mockk<IndexEventQueue> {
            coEvery { send(any()) } answers {
                val events = firstArg<List<IndexEvent>>()
                if (away) events else emptyList<IndexEvent>().also { events.forEach { sent += "${it.type.wire} ${it.customerId} ${it.group}" } }
            }
        }
        private val profiles = CustomerProfileRepository(ddb, logger)
        private val credentials = CustomerCredentialsRepository(ddb, logger)
        private val jobs = PurgeJobRepository(ddb)
        private val events: IndexEvents = IndexEvents(saves, queue.takeIf { hasIndex }, jobs, AppScope(), undecided = { older.undecided(it) }) { now }
        val older: OlderItems = OlderItems(profiles, AccountEmbeddingModelService(credentials, profiles), entitlementServiceWith(can), events)
        private val worker = PurgeJobWorker(jobs, PurgeJobRunner(jobs) { now }, mapOf(PurgeJobType.INDEX_EVENT to events), AppScope()) { now }
        private val keys = CustomerCredentialsService(
            mockk(relaxed = true) { coEvery { encrypt(any(), any()) } returns "cipher" }, credentials, mockk(relaxed = true),
            mockk<RetrievalServerClient> { coEvery { validateStoredKey(any(), any(), any(), any(), any()) } returns KeyValidationResult(valid = true) },
            mockk(relaxed = true), AppScope(), mockk(relaxed = true), mockk(relaxed = true), olderItems = older,
        )
        private val account = CustomerProfileService(profiles, keys, mockk(), mockk(relaxed = true), mockk(), accounts = mockk(), olderItems = older)

        /** Sends what the writes before told, as the server does in the background, and answers what was sent. */
        suspend fun heard(): List<String> {
            if (saves.on) events.sendSaved(told.toList())
            told.clear()
            return sent.toList().also { sent.clear() }
        }

        private val admin = CustomerIndexAdminService(
            spyk(profiles) { coEvery { getAccount(any()) } returns CustomerAccount(AccountClass.BYOK, null) }, events, older, status = null,
        )

        @Volatile var refusedWith: ServerMessage? = null

        /** Whether an admin's reindex started; [refusedWith] says why not. */
        suspend fun reindex(customerId: String = ada, kind: String? = null): Boolean = try {
            admin.reindex(customerId, kind)
            true
        } catch (e: ConflictException) {
            refusedWith = e.serverMessage
            false
        }

        fun later(time: Duration) { now = now.plus(time) }
        suspend fun sweep() { now = now.plus(Duration.ofMinutes(10)); worker.processDueJobs() }
        suspend fun key(vendor: EmbeddingVendor, customerId: String = ada) = keys.validateAndStoreEmbeddingKey(customerId, vendor, "a-key")
        suspend fun choose(model: String) = account.savePreferences(ada, null, null, embeddingModel = model)
        suspend fun indexChats() = account.savePreferences(ada, null, null, indexChats = true)
        suspend fun connectVectorDb() = credentials.saveCustomerVectorDBConfig(ada, "ZILLIZ", "cipher", "cipher")
        suspend fun replaceModel(from: String, to: String) = account.replaceUnusableEmbeddingModel(ada, from, to)
        suspend fun deleteKeys() = keys.deleteAllCredentials(ada)
    }

    private val missing = listOf("queue-missing $ada $ada")

    @Test
    fun `a first key and a new one of the same vendor have what lacks vectors queued, and offer nothing`() = runBlocking {
        with(Server()) {
            repeat(2) {
                key(EmbeddingVendor.VOYAGE)
                assertEquals(missing, heard())
                assertNull(older.offer(ada))
            }
            assertFalse(older.embedAgain(ada))
            assertEquals(emptyList(), heard())
        }
    }

    @Test
    fun `a change within one family embeds nothing again and offers nothing`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.VOYAGE)
            choose("voyage-4")
            assertNull(older.offer(ada))
            assertFalse(older.embedAgain(ada))
            assertEquals(missing, heard())
        }
    }

    @Test
    fun `another family waits for the customer, who starts it once`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.OPENAI); key(EmbeddingVendor.OPENAI, ben)
            heard()
            key(EmbeddingVendor.VOYAGE)
            assertEquals(emptyList(), heard(), "nothing is embedded again by the key alone")
            assertEquals("voyage-4-large", older.offer(ada)?.modelName)
            assertNull(older.offer(ben))
            assertFalse(older.embedAgain(ben))

            val pressed = (1..5).map { async { older.embedAgain(ada) } }.awaitAll()
            assertEquals(1, pressed.count { it })
            assertEquals(missing + "reindex $ada reindex", heard().sorted())
            assertNull(older.offer(ada))
            assertFalse(older.embedAgain(ada))
        }
    }

    @Test
    fun `whatever has missing vectors queued holds back while a change of family is open`() = runBlocking {
        val triggers = mapOf<String, suspend Server.() -> Unit>(
            "a key" to { key(EmbeddingVendor.VOYAGE) }, "the other vendor's key" to { key(EmbeddingVendor.OPENAI) },
            "a vector database" to { connectVectorDb() }, "a yes to chats" to { indexChats() },
        )
        for ((name, trigger) in triggers) with(Server()) {
            setUp()
            key(EmbeddingVendor.OPENAI)
            heard()
            trigger()
            if (name != "a key") assertEquals(missing, heard(), "$name, nothing open")
            key(EmbeddingVendor.VOYAGE)
            heard()
            trigger()
            assertEquals(emptyList(), heard(), "$name, open")
            assertTrue(older.embedAgain(ada))
            heard()
            trigger()
            assertEquals(missing, heard(), "$name, answered")
        }
    }

    @Test
    fun `an event that waited for the queue is held back too when the family changed meanwhile`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.OPENAI)
            away = true
            heard()
            key(EmbeddingVendor.VOYAGE)
            away = false
            sweep()
            assertEquals(emptyList(), heard())
            assertEquals(0, DynamoDbLocal.client.scan { it.tableName(PURGE_JOBS_TABLE) }.count())
        }
    }

    @Test
    fun `a request that the queue missed is sent by the sweep`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.OPENAI); key(EmbeddingVendor.VOYAGE)
            heard()
            away = true
            assertTrue(older.embedAgain(ada))
            assertFalse(older.embedAgain(ada))
            away = false
            sweep()
            assertEquals(missing + "reindex $ada reindex", sent.sorted())
        }
    }

    @Test
    fun `an admin's reindex starts once an hour for a customer`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.OPENAI)
            heard()
            assertEquals(1, (1..5).map { async { reindex() } }.awaitAll().count { it })
            assertFalse(reindex(kind = "memory"))
            assertEquals(AdminMessage.ADMIN_REINDEX_TOO_SOON, refusedWith)
            assertTrue(reindex(ben), "another customer's is their own")
            assertEquals(listOf("reindex $ada reindex", "reindex $ben reindex"), heard().sorted())

            later(CustomerIndexAdminService.REST.minusSeconds(1))
            assertFalse(reindex())
            later(Duration.ofSeconds(1))
            assertTrue(reindex())
        }
    }

    @Test
    fun `an admin starts none while the customer hasn't chosen about older items, and one that waited is dropped`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.OPENAI)
            away = true
            assertTrue(reindex())
            key(EmbeddingVendor.VOYAGE)
            away = false
            sweep()
            assertEquals(emptyList(), heard())

            later(CustomerIndexAdminService.REST)
            for (kind in listOf(null, "memory")) {
                refusedWith = null
                assertFalse(reindex(kind = kind))
                assertEquals(AdminMessage.ADMIN_REINDEX_OLDER_ITEMS_UNDECIDED, refusedWith)
            }
            assertEquals(emptyList(), heard())
            assertEquals("voyage-4-large", older.offer(ada)?.modelName, "it is still theirs to say")

            assertTrue(older.embedAgain(ada))
            heard()
            assertTrue(reindex())
            assertEquals(listOf("reindex $ada reindex"), heard())
        }
    }

    @Test
    fun `an admin's reindex that the queue missed is sent by the sweep`() = runBlocking {
        with(Server()) {
            away = true
            assertTrue(reindex(kind = "memory"))
            away = false
            sweep()
            assertEquals(listOf("reindex $ada reindex"), sent.toList())
        }
    }

    @Test
    fun `a model that is chosen or replaced counts as a key does, and the way back needs nothing`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.VOYAGE); key(EmbeddingVendor.OPENAI)
            heard()
            choose("text-embedding-3-small")
            assertEquals(emptyList(), heard())
            assertEquals("text-embedding-3-small", older.offer(ada)?.modelName)
            replaceModel("text-embedding-3-small", "voyage-4-large")
            assertNull(older.offer(ada), "the items are on this family")
            assertEquals(missing, heard())
        }
    }

    @Test
    fun `it is offered when the old key is gone too`() = runBlocking {
        with(Server()) {
            key(EmbeddingVendor.OPENAI)
            deleteKeys()
            assertNull(older.offer(ada), "there is no model to embed with")
            key(EmbeddingVendor.VOYAGE)
            assertEquals("voyage-4-large", older.offer(ada)?.modelName)
            assertTrue(older.embedAgain(ada))
        }
    }

    @Test
    fun `nothing is offered without a vector database, nor without an index`() = runBlocking {
        for (server in listOf(Server(can = CustomerEntitlements(isEmbeddingCreationEnabled = true)), Server(hasIndex = false))) with(server) {
            setUp()
            key(EmbeddingVendor.OPENAI); heard()
            key(EmbeddingVendor.VOYAGE); heard()
            assertNull(older.offer(ada))
            assertFalse(older.embedAgain(ada))
            assertEquals(emptyList(), heard())
        }
    }

    @Test
    fun `the families are the library's`() {
        val source = File("../encoding-library/src/encoding_library/adapters/dynamo_registry.py").readText()
        val hosted = Regex(""""(voyage|openai)/([\w.-]+)": \(""").findAll(source).map { it.groupValues[1] to it.groupValues[2] }.toSet()
        val table = source.substringAfter("FAMILIES: Mapping").substringBefore("}\n")
        val voyage4 = Regex(""""(voyage-4-[\w-]+|voyage-4)"""").findAll(table).map { "voyage" to it.groupValues[1] }.toSet()
        assertTrue(hosted.size > 4 && voyage4.size > 2)
        for ((vendor, name) in hosted + voyage4) {
            assertEquals(if (vendor to name in voyage4) "voyage-4" else "$vendor/$name", EmbeddingConstants.familyOf(vendor, name))
        }
    }
}
