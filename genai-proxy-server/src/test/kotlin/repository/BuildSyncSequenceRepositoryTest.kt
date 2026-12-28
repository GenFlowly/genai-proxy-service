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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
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
import kotlin.test.Test
import kotlin.test.assertEquals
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
    fun `what is stored is numbered even when its request is gone`() = runTest {
        val begun = CompletableDeferred<Unit>()
        var numbered = false
        val request = launch { BuildSyncSequenceRepository(mockk(), logger).numberStored("message") { begun.complete(Unit); delay(50); numbered = true } }
        begun.await()
        request.cancelAndJoin()
        assertTrue(numbered)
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
