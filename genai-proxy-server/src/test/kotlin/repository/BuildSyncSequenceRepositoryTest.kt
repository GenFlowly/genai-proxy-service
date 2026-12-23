package com.genflowly.repository

import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.contract.DynamoDbLocal
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsResponse
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The Build-sync sequence under writers that collide: a transaction DynamoDB
 * cancels as a conflict is tried again like a lost counter, and many writers
 * for one customer at once each take a number of their own.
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
    @Tag("contract")
    fun `many writers for one customer at once each take a number of their own`() {
        DynamoDbLocal.recreate(CUSTOMER_PREFERENCES_TABLE)
        val sequence = BuildSyncSequenceRepository(DynamoDbLocal.client, logger)

        val taken = runBlocking(Dispatchers.IO) {
            (1..WRITERS).map { async { (1..EACH).map { sequence.allocate("CU1") { emptyList() }!! } } }.awaitAll().flatten()
        }

        assertEquals((1L..WRITERS * EACH).toList(), taken.sorted())
        assertEquals(WRITERS * EACH.toLong(), runBlocking { sequence.current("CU1") })
    }

    private companion object {
        const val WRITERS = 6
        const val EACH = 10
    }
}
