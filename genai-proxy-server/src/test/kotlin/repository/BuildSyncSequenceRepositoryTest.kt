package com.genflowly.repository

import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.observability.Metrics
import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import java.lang.reflect.Proxy
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * The Build-sync sequence under writers that collide: a transaction DynamoDB
 * cancels as a conflict is tried again like a lost counter, and many writers
 * for one customer at once each take a number of their own, on one server
 * without ever colliding.
 */
class BuildSyncSequenceRepositoryTest {

    private val logger = KotlinLogging.logger("BuildSyncSequenceRepositoryTest")

    private fun canceled(vararg codes: String) = TransactionCanceledException.builder()
        .message("Transaction cancelled")
        .cancellationReasons(codes.map { CancellationReason.builder().code(it).build() })
        .build()

    @Test
    fun `a transaction cancelled as a conflict takes the next number on another try`() = runTest {
        val ddb = mockk<DynamoDbClient>()
        every { ddb.getItem(any<GetItemRequest>()) } returns
            GetItemResponse.builder().item(mapOf(BUILD_SYNC_SEQ_KEY to AttributeValue.builder().n("5").build())).build()
        var tries = 0
        every { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) } answers {
            if (tries++ == 0) throw canceled("TransactionConflict", "None") else TransactWriteItemsResponse.builder().build()
        }

        assertEquals(6, BuildSyncSequenceRepository(ddb, logger).allocate("CU1") { emptyList() })
        verify(exactly = 2) { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) }
    }

    @Test
    fun `a number is taken however often others took it first, and once the table lets it through`() = runTest {
        val ddb = mockk<DynamoDbClient>()
        every { ddb.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().build()
        val refusals = List(30) { canceled(listOf("ConditionalCheckFailed", "TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded")[it % 4], "None") }
        var tries = 0
        every { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) } answers {
            refusals.getOrNull(tries++)?.let { throw it } ?: TransactWriteItemsResponse.builder().build()
        }

        assertEquals(1, BuildSyncSequenceRepository(ddb, logger).allocate("CU1") { emptyList() })
        assertEquals(31, tries)
        assertTrue(currentTime < 10_000, "$currentTime ms")
    }

    @Test
    fun `a writer whose tries take long begins none after half a minute`() = runTest {
        val ddb = mockk<DynamoDbClient>()
        every { ddb.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().build()
        var clock = Instant.parse("2026-01-01T00:00:00Z")
        val begun = mutableListOf<Instant>()
        every { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) } answers {
            begun += clock
            clock = clock.plusSeconds(8)
            throw canceled("TransactionConflict", "None")
        }

        assertFailsWith<IllegalStateException> { BuildSyncSequenceRepository(ddb, logger, now = { clock }).allocate("CU1") { emptyList() } }
        assertEquals(4, begun.size, "$begun")
    }

    @Test
    @Tag("contract")
    fun `the conversations and agents numbered last are named beside the counter, for their account alone`() = runBlocking<Unit> {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE, CONVERSATION_TABLE, CUSTOMER_GRAPHS_TABLE, MESSAGE_TABLE)
        val sequence = BuildSyncSequenceRepository(DynamoDbLocal.client, logger)
        fun s(value: String) = AttributeValue.fromS(value)
        fun write(table: String, key: Map<String, AttributeValue>, condition: String? = null) = TransactWriteItem.builder().update {
            it.tableName(table).key(key).updateExpression("SET x = :x").expressionAttributeValues(mapOf(":x" to s("x"))).conditionExpression(condition)
        }.build()
        fun conversation(id: String, condition: String? = null) = write(CONVERSATION_TABLE, mapOf("customerId" to s("CU1"), "conversationId" to s(id)), condition)
        suspend fun position(customerId: String = "CU1") = sequence.position(customerId).let { Triple(it.seq, it.conversations, it.agents) }

        sequence.allocate("CU1") { listOf(write(MESSAGE_TABLE, mapOf("conversationId" to s("c1"), "messageId" to s("m1"))), conversation("c1")) }
        sequence.allocate("CU1") { listOf(write(CUSTOMER_GRAPHS_TABLE, mapOf("graphId" to s("g1"), "version" to AttributeValue.fromN("0")))) }
        assertEquals(Triple(2L, mapOf("c1" to 1L), mapOf("g1" to 2L)), position())

        // Written again, one is at its later number; what lost its own condition took none.
        sequence.allocate("CU1") { listOf(conversation("c1")) }
        assertEquals(null, sequence.allocate("CU1") { listOf(conversation("c2", "attribute_exists(x)")) })
        assertEquals(Triple(3L, mapOf("c1" to 3L), mapOf("g1" to 2L)), position())
        assertEquals(Triple(0L, emptyMap(), emptyMap()), position("CU2"))

        // A server from before the names moves the counter alone.
        DynamoDbLocal.client.updateItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf("customerId" to s("CU1"))).updateExpression("SET buildSyncSeq = :n").expressionAttributeValues(mapOf(":n" to AttributeValue.fromN("4")))
        }
        assertEquals(5, sequence.allocate("CU1") { listOf(conversation("c2")) })
        assertEquals(Triple(5L, mapOf("c1" to 3L, "c2" to 5L), mapOf("g1" to 2L)), position())

        // Each is named for as many numbers as an index may take to show it, and no longer.
        repeat(BuildSyncSequenceRepository.RECENT_NUMBERS - 3) { sequence.allocate("CU1") { emptyList() } }
        assertEquals(mapOf("c1" to 3L, "c2" to 5L), position().second)
        sequence.allocate("CU1") { emptyList() }
        assertEquals(mapOf("c2" to 5L), position().second)
        assertEquals(emptyMap(), position().third)
    }

    @Test
    @Tag("contract")
    fun `the counter says up to where every index shows what it numbered`() = runBlocking<Unit> {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE)
        var now = Instant.parse("2026-01-01T00:00:00Z")
        val sequence = BuildSyncSequenceRepository(DynamoDbLocal.client, logger, now = { now })
        suspend fun take(count: Int = 1) = repeat(count) { sequence.allocate("CU1") { emptyList() } }
        suspend fun shown() = sequence.position("CU1").let { it.shown to it.seq }
        fun times() = DynamoDbLocal.client.getItem { it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf("customerId" to AttributeValue.fromS("CU1"))) }.item()["buildSyncTimes"]!!.m()
        assertEquals(0L to 0L, shown())

        take(3)
        now = now.plusSeconds(20); take(2)
        assertEquals(0L to 5L, shown())
        now = now.plusSeconds(9)
        assertEquals(0L to 5L, shown())
        now = now.plusSeconds(1)
        assertEquals(3L to 5L, shown())
        // Another server's clock is a little behind.
        now = now.minusSeconds(2); take(); now = now.plusSeconds(2)
        assertEquals(3L to 6L, shown())

        // Half a minute of seconds is all it keeps, however long and often numbers are taken.
        repeat(100) { now = now.plusSeconds(1); take(2) }
        assertEquals(206L - 60 to 206L, shown())
        assertTrue(times().size <= 32, "${times()}")
        now = now.plusSeconds(3_600); take()
        assertEquals(206L to 207L, shown())
        assertEquals(2, times().size)
    }

    @Test
    @Tag("contract")
    fun `a counter moved by a server that doesn't say when is taken as it stands`() = runBlocking<Unit> {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE)
        val sequence = BuildSyncSequenceRepository(DynamoDbLocal.client, logger, now = { Instant.parse("2026-01-01T00:00:00Z") })
        fun older(number: Int) = DynamoDbLocal.client.updateItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf("customerId" to AttributeValue.fromS("CU1")))
                .updateExpression("SET buildSyncSeq = :n").expressionAttributeValues(mapOf(":n" to AttributeValue.fromN("$number")))
        }
        for (number in listOf(40, 50)) {
            older(number)
            assertEquals(number.toLong(), sequence.position("CU1").shown)
            sequence.allocate("CU1") { emptyList() }
            assertEquals(number.toLong(), sequence.position("CU1").shown)
        }
    }

    @Test
    fun `what is stored is numbered even when its request is gone`() = runTest {
        val begun = CompletableDeferred<Unit>()
        var numbered = false
        val sequence = BuildSyncSequenceRepository(mockk(), logger, background = this)
        val request = launch { sequence.numberStored("message") { begun.complete(Unit); delay(50); numbered = true } }
        begun.await()
        request.cancelAndJoin()
        advanceUntilIdle()
        assertTrue(numbered)
    }

    @Test
    fun `what a request stores while the server stops is still numbered`() = runTest {
        val stopped = CoroutineScope(coroutineContext + SupervisorJob()).also { it.cancel() }
        var numbered = false
        BuildSyncSequenceRepository(mockk(), logger, background = stopped).numberStored("message") { delay(50); numbered = true }
        assertTrue(numbered)
    }

    @Test
    fun `a request waits a few seconds for a number, and what takes longer goes on without it`() = runTest {
        val registry = SimpleMeterRegistry().also { Metrics.init(it, service = "test") }
        fun counted() = registry.find("build_sync_numbering_total").counters().associate { it.id.getTag("result") to it.count() }
        val sequence = BuildSyncSequenceRepository(mockk(), logger, background = this)
        var tries = 0

        sequence.numberStored("message") { tries++; delay(20_000) }
        assertEquals(3_000, currentTime)
        advanceUntilIdle()

        assertEquals(20_000, currentTime)
        assertEquals(1, tries)
        assertEquals(mapOf<String?, Double>("failed" to 1.0, "late" to 1.0), counted())
    }

    /** A table that answers each transaction as [answer] says, by whose counter it moves and what else it writes. */
    private fun table(answer: (customerId: String, writes: Int) -> Unit): DynamoDbClient = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
        when (method.name) {
            "getItem" -> GetItemResponse.builder().build()
            "transactWriteItems" -> {
                val items = (args.first() as TransactWriteItemsRequest).transactItems()
                answer(items.first().update().key().getValue("customerId").s(), items.size - 1)
                TransactWriteItemsResponse.builder().build()
            }
            else -> error(method.name)
        }
    } as DynamoDbClient

    @Test
    fun `an account whose write hangs holds up no other account`() = runBlocking<Unit>(Dispatchers.IO) {
        val hangs = CompletableDeferred<Unit>()
        val answered = CountDownLatch(1)
        val sequence = BuildSyncSequenceRepository(table { customerId, _ -> if (customerId == "CU-Aa") { hangs.complete(Unit); answered.await() } }, logger)
        // Even one whose id has the same hash.
        assertEquals("CU-Aa".hashCode(), "CU-BB".hashCode())

        val hanging = async { sequence.allocate("CU-Aa") { emptyList() } }
        hangs.await()
        val other = withTimeoutOrNull(5_000) { sequence.allocate("CU-BB") { emptyList() } }
        answered.countDown()

        assertEquals(1, other)
        assertEquals(1, hanging.await())
    }

    @Test
    fun `a writer the table refuses for now lets the account's others go ahead`() = runBlocking<Unit>(Dispatchers.IO) {
        val refused = CompletableDeferred<Unit>()
        val refusing = AtomicBoolean(true)
        val sequence = BuildSyncSequenceRepository(table { _, writes -> if (writes > 0 && refusing.get()) { refused.complete(Unit); throw canceled("None", "ThrottlingError") } }, logger)
        val row = TransactWriteItem.builder().update { it.tableName(MESSAGE_TABLE).key(emptyMap()) }.build()

        val waiting = async { sequence.allocate("CU1") { listOf(row) } }
        refused.await()
        val others = withTimeoutOrNull(5_000) { repeat(5) { sequence.allocate("CU1") { emptyList() } } }

        assertNotNull(others, "the others waited while it tried again")
        assertFalse(waiting.isCompleted, "the others waited until it gave up")
        refusing.set(false)
        assertEquals(1, waiting.await())
    }

    @Test
    fun `what can't be numbered at once is numbered later, and counted without a word of whose it is`() = runTest {
        val registry = SimpleMeterRegistry().also { Metrics.init(it, service = "test") }
        fun counted(kind: String) = registry.find("build_sync_numbering_total").tag("kind", kind).counters().associate { it.id.getTag("result") to it.count() }
        val sequence = BuildSyncSequenceRepository(mockk(), logger, background = this)
        var tries = 0

        sequence.numberStored("message") { tries++ }
        assertEquals(emptyMap(), counted("message"))
        sequence.numberStored("message") { if (tries++ < 6) error("unavailable") }
        assertEquals(2, tries, "the request doesn't wait for it")
        advanceUntilIdle()
        assertEquals(7, tries)
        assertEquals(mapOf<String?, Double>("failed" to 1.0, "late" to 1.0), counted("message"))

        val from = currentTime
        sequence.numberStored("project") { error("unavailable") }
        advanceUntilIdle()
        assertEquals(mapOf<String?, Double>("failed" to 1.0, "lost" to 1.0), counted("project"))
        assertTrue(currentTime - from in 540_000..660_000, "${currentTime - from} ms")

        val slowFrom = currentTime
        sequence.numberStored("agent") { delay(40_000); error("unavailable") }
        advanceUntilIdle()
        assertTrue(currentTime - slowFrom < 14 * 60_000, "tries that take long end before an account's last sweep: ${currentTime - slowFrom} ms")

        var stored = 0
        var marked = 0
        sequence.numberStored("item", keep = { if (stored++ < 1) error("unavailable") }) { marked++; error("unavailable") }
        advanceUntilIdle()
        assertEquals(1 to 2, marked to stored, "what is stored to be done later isn't tried here again")
        assertEquals(mapOf<String?, Double>("failed" to 1.0, "kept" to 1.0), counted("item"))
        assertEquals(setOf("kind", "result", "service"), registry.meters.flatMap { it.id.tags }.map { it.key }.toSet())
    }

    @Test
    @Tag("contract")
    fun `many writers for one customer at once each take a number of their own`() {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE)
        // Two servers, as while a new version takes over from the old one.
        val servers = List(2) { BuildSyncSequenceRepository(DynamoDbLocal.client, logger) }

        val taken = runBlocking(Dispatchers.IO) {
            (1..WRITERS).map { w -> async { (1..EACH).map { servers[w % 2].allocate("CU1") { emptyList() }!! } } }.awaitAll().flatten()
        }

        assertEquals((1L..WRITERS * EACH).toList(), taken.sorted())
        assertEquals(listOf(WRITERS * EACH.toLong()), runBlocking { servers.map { it.current("CU1") } }.distinct())
    }

    @Test
    @Tag("contract")
    fun `the writers of one server never collide, so none of them can run out of tries`() {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE)
        val ddb = mockk<DynamoDbClient>()
        every { ddb.getItem(any<GetItemRequest>()) } answers { DynamoDbLocal.client.getItem(firstArg<GetItemRequest>()) }
        every { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) } answers { DynamoDbLocal.client.transactWriteItems(firstArg<TransactWriteItemsRequest>()) }
        val sequence = BuildSyncSequenceRepository(ddb, logger)

        val taken = runBlocking(Dispatchers.IO) {
            (1..WRITERS).map { async { (1..EACH).map { sequence.allocate("CU1") { emptyList() }!! } } }.awaitAll()
        }

        assertEquals((1L..WRITERS * EACH).toList(), taken.flatten().sorted())
        taken.forEach { assertEquals(it.sorted(), it) }
        verify(exactly = WRITERS * EACH) { ddb.transactWriteItems(any<TransactWriteItemsRequest>()) }
    }

    private companion object {
        const val WRITERS = 6
        const val EACH = 10
    }
}
