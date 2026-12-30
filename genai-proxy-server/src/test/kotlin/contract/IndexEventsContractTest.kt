package com.genflowly.contract

import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_API_KEY_TABLE
import com.genflowly.DynamoDBConstants.HELD_FOR_DELETION_KEY
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexEventType
import com.genflowly.models.IndexKind
import com.genflowly.providers.IndexEventQueue
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.IndexProgressRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.service.IndexEvents
import com.genflowly.service.IndexSaves
import com.genflowly.service.PurgeJobRunner
import com.genflowly.service.PurgeJobWorker
import io.mockk.every
import io.mockk.mockk
import java.time.Duration
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.sqs.SqsClient
import software.amazon.awssdk.services.sqs.model.SendMessageBatchRequest
import software.amazon.awssdk.services.sqs.model.SendMessageBatchResponse

/** What the queue doesn't take now it gets later, wherever the server stopped; and an account's kept keys are nobody's. */
@Tag("contract")
class IndexEventsContractTest {
    private val logger = KotlinLogging.logger("IndexEventsContractTest")
    private val ddb = DynamoDbLocal.client
    private val ada = "CU-ada"
    private var now = Instant.parse("2026-12-29T10:00:00.123456Z")
    private var away = false
    private val sent = mutableListOf<String>()
    private val sqs = mockk<SqsClient> {
        every { sendMessageBatch(any<SendMessageBatchRequest>()) } answers {
            if (away) throw SdkClientException.create("no route")
            sent += firstArg<SendMessageBatchRequest>().entries().map { it.messageBody() }
            SendMessageBatchResponse.builder().build()
        }
    }
    private val jobs = PurgeJobRepository(ddb)
    private val scope = AppScope()
    private val saves = IndexSaves(on = true)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true))
    private val events = IndexEvents(saves, queue(), jobs, scope, beingWritten = conversations::isBeingWritten) { now }
    private val worker = PurgeJobWorker(jobs, PurgeJobRunner(jobs) { now }, mapOf(PurgeJobType.INDEX_EVENT to events), scope) { now }

    private fun queue() = IndexEventQueue(sqs, "https://queue") { Duration.between(Instant.EPOCH, now).toNanos() }

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(PURGE_JOBS_TABLE, CUSTOMER_API_KEY_TABLE, CONVERSATION_TABLE)

    private fun heard(): List<String> = sent.map { body ->
        val message = Json.parseToJsonElement(body).jsonObject
        listOfNotNull(message["event"], message["itemKey"] ?: message["parentKey"]).joinToString(" ") { it.jsonPrimitive.content }
    }.also { sent.clear() }

    private fun rows() = ddb.scan { it.tableName(PURGE_JOBS_TABLE) }.items()
    private suspend fun later(wait: Duration) { now = now.plus(wait); worker.processDueJobs() }
    private suspend fun backgroundWorkDone() = scope.coroutineContext[Job]!!.children.toList().joinAll()

    @Test
    fun `saves go out at once and leave nothing stored, one for each item`() = runBlocking {
        val memory = IndexEvent.saved(ada, IndexKind.MEMORY, "MEM#1", now)
        events.sendSaved(listOf(memory, memory.copy(occurredAt = now.plusMillis(5)), IndexEvent.savedExchange(ada, "C1", "m1", now)))
        assertEquals(listOf("upsert MEM#1", "upsert m1"), heard())
        assertEquals(emptyList(), rows())
    }

    @Test
    fun `a save the queue missed is stored in ids alone, and sent when the queue is back`() = runBlocking {
        away = true
        events.sendSaved(listOf(IndexEvent.savedExchange(ada, "C|1", "m1", now)))
        assertEquals(setOf("INDEX_EVENT#$ada#upsert|conversation|C%7C1|m1"), rows().map { it.getValue("jobKey").s() }.toSet())
        assertEquals(setOf("jobKey", "type", "customerId", "itemId", "requestedAt", "stage", "attempts", "dueAt", "pendingShard"), rows().single().keys)

        later(Duration.ofMinutes(1))
        assertEquals(1, rows().size)
        away = false
        later(Duration.ofMinutes(1))
        assertEquals(listOf("upsert m1"), heard())
        assertEquals(emptyList(), rows())
    }

    @Test
    fun `a deletion is stored before anything goes, and dropped when nothing went`() = runBlocking {
        val part = events.deleted(ada, IndexKind.PART, "p1")
        assertTrue(events.deleting(part) { assertEquals(1, rows().size); assertEquals(emptyList(), sent); true })
        assertEquals(listOf("delete p1"), heard())
        assertEquals(emptyList(), rows())

        assertFalse(events.deleting(part) { false })
        assertEquals(emptyList(), heard())
        assertEquals(emptyList(), rows())

        // The server stops halfway: the sweep tells of it.
        assertFailsWith<IllegalStateException> { events.deleting(part) { error("stopped") } }
        assertEquals(emptyList(), heard())
        later(Duration.ofMinutes(30))
        assertEquals(listOf("delete p1"), heard())
        assertEquals(emptyList(), rows())
    }

    @Test
    fun `a deletion made while the queue is away goes through and arrives later`() = runBlocking {
        away = true
        assertTrue(events.deleting(events.deleted(ada, IndexKind.INSTRUCTION, "i1")) { true })
        events.request(events.deletedConversation(ada, "C1"))
        assertEquals(2, rows().size)
        away = false
        later(Duration.ofMinutes(30))
        assertEquals(setOf("delete i1", "delete C1"), heard().toSet())
        assertEquals(emptyList(), rows())
    }

    @Test
    fun `a save stored before its item's deletion doesn't replace it, and both arrive`() = runBlocking {
        away = true
        events.sendSaved(listOf(IndexEvent.saved(ada, IndexKind.MEMORY, "MEM#1", now)))
        events.request(events.deleted(ada, IndexKind.MEMORY, "MEM#1"))
        away = false
        later(Duration.ofMinutes(1))
        // The indexer reads the record for either, and there is none: encoding-server/tests/test_index_deletes.py.
        assertEquals(setOf("upsert MEM#1", "delete MEM#1"), heard().toSet())
    }

    @Test
    fun `a reply somebody else stores is told of when it is there, or by the sweep`() = runBlocking {
        val seen = assertNotNull(events.expectReply({ ada }, "C1", "m1"))
        backgroundWorkDone()
        assertEquals(1, rows().size)
        assertEquals(emptyList(), heard())
        events.saved(seen)
        backgroundWorkDone()
        assertEquals(listOf("upsert m1"), heard())
        assertEquals(emptyList(), rows())

        events.expectReply({ ada }, "C1", "m2")
        backgroundWorkDone()
        later(Duration.ofMinutes(29))
        assertEquals(emptyList(), heard())
        later(Duration.ofMinutes(1))
        assertEquals(listOf("upsert m2"), heard())
    }

    @Test
    fun `a reply is looked for until its run has ended, however long that takes`() = runBlocking {
        ddb.putItem { it.tableName(CONVERSATION_TABLE).item(mapOf("customerId" to AttributeValue.fromS(ada), "conversationId" to AttributeValue.fromS("C1"))) }
        val run = PendingRun("m1", "RUN-1", "OPENAI", "model")
        val another = PendingRun("m2", "RUN-2", "OPENAI", "model")
        assertTrue(conversations.addPendingRun(ada, "C1", run) && conversations.addPendingRun(ada, "C1", another))
        events.expectReply({ ada }, "C1", "m1")
        backgroundWorkDone()

        later(Duration.ofMinutes(30))
        assertEquals(listOf("upsert m1"), heard(), "told of early, there is no reply yet")
        repeat(12) { later(Duration.ofMinutes(30)); assertEquals(1, rows().size) }
        assertEquals(setOf("upsert m1"), heard().toSet())

        // The engine stores the reply, then takes its run out of the conversation.
        assertTrue(conversations.removePendingRun(ada, "C1", run))
        later(Duration.ofMinutes(30))
        assertEquals(listOf("upsert m1"), heard())
        assertEquals(emptyList(), rows())

        // One whose run never took itself out isn't looked for without end.
        events.expectReply({ ada }, "C1", "m2")
        backgroundWorkDone()
        later(Duration.ofDays(6))
        assertEquals(1, rows().size)
        later(Duration.ofDays(2))
        assertEquals(listOf("upsert m2", "upsert m2"), heard())
        assertEquals(emptyList(), rows())

        // A deleted conversation takes no reply, though it still names the run.
        events.expectReply({ ada }, "C1", "m2")
        backgroundWorkDone()
        ddb.updateItem {
            it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to AttributeValue.fromS(ada), "conversationId" to AttributeValue.fromS("C1")))
                .updateExpression("SET archivedAt = :now").expressionAttributeValues(mapOf(":now" to AttributeValue.fromS(now.toString())))
        }
        later(Duration.ofMinutes(30))
        assertEquals(listOf("upsert m2"), heard())
        assertEquals(emptyList(), rows())
    }

    @Test
    fun `a stage without an index stores and sends nothing`() = runBlocking {
        val off = IndexEvents(IndexSaves(on = false), queue = null, jobs, scope) { now }
        off.request(off.deletedConversation(ada, "C1"))
        assertTrue(off.deleting(off.deleted(ada, IndexKind.PART, "p1")) { true })
        off.sendSaved(listOf(IndexEvent.saved(ada, IndexKind.PART, "p1", now)))
        assertNull(off.expectReply({ ada }, "C1", "m1"))
        backgroundWorkDone()
        assertEquals(emptyList(), rows())
        assertEquals(emptyList(), heard())
    }

    @Test
    fun `when a stage's index is taken away, stored saves are dropped and deletions wait for the next one`() = runBlocking {
        val stored = listOf(
            IndexEvent.saved(ada, IndexKind.MEMORY, "MEM#1", now),
            IndexEvent(IndexEventType.QUEUE_MISSING, ada, occurredAt = now),
            IndexEvent(IndexEventType.REINDEX, ada, occurredAt = now),
            events.deleted(ada, IndexKind.PART, "p1"),
            IndexEvent(IndexEventType.DELETE_VECTORS, ada, IndexKind.CONVERSATION, occurredAt = now),
            IndexEvent(IndexEventType.DELETE_CUSTOMER, ada, occurredAt = now),
        )
        away = true
        for (event in stored) events.request(event)
        assertEquals(stored.size, rows().size)
        away = false

        val off = IndexEvents(IndexSaves(on = false), queue = null, jobs, scope) { now }
        val sweep = PurgeJobWorker(jobs, PurgeJobRunner(jobs) { now }, mapOf(PurgeJobType.INDEX_EVENT to off), scope) { now }
        repeat(3) {
            now = now.plus(Duration.ofHours(7))
            sweep.processDueJobs()
        }
        assertEquals(emptyList(), heard())
        assertEquals(setOf("delete", "delete-vectors", "delete-customer"), rows().map { it.getValue("itemId").s().substringBefore('|') }.toSet())

        later(Duration.ofHours(7))
        assertEquals(setOf("delete p1", "delete-vectors", "delete-customer"), heard().toSet())
        assertEquals(emptyList(), rows())
    }

    @Test
    fun `saves wait in memory without holding anybody up, and a stopping server sends them`() = runBlocking {
        repeat(50_100) { saves.add(IndexEvent.saved(ada, IndexKind.PART, "p$it", now)) }
        events.flush()
        assertEquals(50_000, heard().size)
        val off = IndexSaves(on = false).also { it.add(IndexEvent.saved(ada, IndexKind.PART, "p", now)) }
        assertEquals(emptyList(), off.more(10))
    }

    @Test
    fun `one failure doesn't end the sending`() = runBlocking {
        val broken = mockk<IndexEventQueue>()
        val taken = java.util.concurrent.CompletableFuture<List<IndexEvent>>()
        io.mockk.coEvery { broken.send(any()) } answers { error("odd") } andThenAnswer { taken.complete(firstArg()); emptyList() }
        IndexEvents(saves, broken, jobs, scope) { now }.start()
        saves.add(IndexEvent.saved(ada, IndexKind.PART, "p1", now))
        io.mockk.coVerify(timeout = 5_000) { broken.send(any()) }
        saves.add(IndexEvent.saved(ada, IndexKind.PART, "p2", now))
        assertEquals(listOf("p2"), taken.get(5, java.util.concurrent.TimeUnit.SECONDS).map { it.itemKey })
        scope.shutdown()
    }

    @Test
    fun `the keys an account's deletion keeps are none to everybody else`() = runBlocking {
        val credentials = CustomerCredentialsRepository(ddb, logger)
        for (vendor in listOf("OPENAI", "VOYAGE", "CLAUDE", "HUGGINGFACE")) credentials.saveCustomerApiKey(ada, vendor, "cipher")
        credentials.saveStagedApiKey(ada, "VOYAGE", "cipher")
        credentials.saveCustomerApiKey("CU-ben", "OPENAI", "cipher")

        PurgeRepository(ddb, logger).holdEmbeddingKeys(ada)

        val kept = ddb.scan { it.tableName(CUSTOMER_API_KEY_TABLE) }.items().filter { it["customerId"]?.s() == ada }
        assertEquals(setOf("OPENAI", "VOYAGE"), kept.map { it.getValue(AI_VENDOR_KEY).s() }.toSet())
        assertTrue(kept.all { it[HELD_FOR_DELETION_KEY]?.bool() == true && it["apiKey"]?.s() == "cipher" })
        assertNull(credentials.getCustomerApiKey("OPENAI", ada))
        assertNull(credentials.getCustomerApiKey("VOYAGE", ada))
        assertEquals(emptyList(), credentials.getCustomerVendorItems(ada))
        assertFalse(credentials.hasStoredVendorKey(ada))
        assertEquals("cipher", credentials.getCustomerApiKey("OPENAI", "CU-ben"))
        assertTrue(credentials.hasStoredVendorKey("CU-ben"))
    }

    @Test
    fun `the indexer's row says whether a deletion is done, and which`() = runBlocking {
        val table = PURGE_JOBS_TABLE
        // Any table with one string key stands in for the queue table, which is the encoding stack's.
        val row = mapOf("occurredAt" to AttributeValue.fromS("2026-12-29T10:00:00.000000Z"))
        val answers = mutableListOf(emptyMap(), row + ("open" to AttributeValue.fromSs(listOf("jobs"))), row, mapOf("occurredAt" to AttributeValue.fromS("?")))
        val keys = mutableListOf<Map<String, AttributeValue>>()
        val client = mockk<software.amazon.awssdk.services.dynamodb.DynamoDbClient> {
            every { getItem(any<software.amazon.awssdk.services.dynamodb.model.GetItemRequest>()) } answers {
                val request = firstArg<software.amazon.awssdk.services.dynamodb.model.GetItemRequest>()
                assertEquals(table to true, request.tableName() to request.consistentRead())
                keys += request.key()
                software.amazon.awssdk.services.dynamodb.model.GetItemResponse.builder().item(answers.removeFirst()).build()
            }
        }
        val progress = IndexProgressRepository(client, table)
        val at = Instant.parse("2026-12-29T10:00:00Z")
        assertNull(progress.deletionOf(ada))
        assertEquals(IndexProgressRepository.Deletion(at, isDone = false), progress.deletionOf(ada))
        assertEquals(IndexProgressRepository.Deletion(at, isDone = true), progress.deletionOf(ada))
        assertNull(progress.deletionOf(ada))
        assertEquals(setOf(mapOf("pk" to AttributeValue.fromS("deletion#$ada"), "sk" to AttributeValue.fromS("deletion"))), keys.toSet())
    }

    @Test
    fun `asking for vectors where there are none is stored first, as every request said only once`() = runBlocking {
        away = true
        events.sendSaved(listOf(IndexEvent(IndexEventType.QUEUE_MISSING, ada, occurredAt = now)))
        assertEquals("INDEX_EVENT#$ada#queue-missing|||", rows().single().getValue("jobKey").s())
        away = false
        later(Duration.ofMinutes(1))
        assertEquals(listOf("queue-missing"), heard())
    }
}
