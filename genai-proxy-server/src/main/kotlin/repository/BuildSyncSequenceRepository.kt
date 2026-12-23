package com.genflowly.repository

import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update

/**
 * The per-customer sequence behind the Build sync's total order: the
 * [BUILD_SYNC_SEQ_KEY] number on the customer's CustomerPreferences item. A
 * row takes its number in the same transaction that advances the counter
 * ([allocate]), so once [current] answers K every row numbered up to K is
 * written; two writers taking the same number cancel each other and one of
 * them takes the next. The pull reads [current] before the index, so a write
 * that lands after the read waits for the next pull. The sync index is
 * eventually consistent: a row the index hasn't caught up with when the
 * pull reads it, within the number it read, is the one case the pull misses.
 */
class BuildSyncSequenceRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {

    /** The highest number taken so far; 0 before the first build-space write. */
    suspend fun current(customerId: String): Long = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(key(customerId))
                .projectionExpression("#c")
                .expressionAttributeNames(mapOf("#c" to BUILD_SYNC_SEQ_KEY))
                .consistentRead(true)
                .build()
        ).item()?.get(BUILD_SYNC_SEQ_KEY)?.n()?.toLongOrNull() ?: 0L
    }

    /**
     * Takes the next number and writes [items] (at most [MAX_ITEMS], built
     * for that number) in one transaction with the counter. Null when one of
     * [items]' own conditions failed, as when a last-writer-wins check lost;
     * nothing is written then, and no number is taken.
     */
    suspend fun allocate(customerId: String, items: (seq: Long) -> List<TransactWriteItem>): Long? = withContext(Dispatchers.IO) {
        repeat(ATTEMPTS) { attempt ->
            val taken = current(customerId)
            val next = taken + 1
            val counter = Update.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(key(customerId))
                .updateExpression("SET #c = :next")
                .conditionExpression("attribute_not_exists(#c) OR #c = :taken")
                .expressionAttributeNames(mapOf("#c" to BUILD_SYNC_SEQ_KEY))
                .expressionAttributeValues(mapOf(":next" to n(next), ":taken" to n(taken)))
                .build()
            val writes = items(next)
            require(writes.size <= MAX_ITEMS) { "A sync write holds at most $MAX_ITEMS items; got ${writes.size}" }
            try {
                dynamoDbClient.transactWriteItems(
                    TransactWriteItemsRequest.builder()
                        .transactItems(listOf(TransactWriteItem.builder().update(counter).build()) + writes)
                        .build()
                )
                return@withContext next
            } catch (e: TransactionCanceledException) {
                val reasons = e.cancellationReasons().map { it.code() }
                val counterLost = reasons.firstOrNull() == CONDITIONAL_CHECK_FAILED
                val rowLost = reasons.drop(1).any { it == CONDITIONAL_CHECK_FAILED }
                when {
                    rowLost -> return@withContext null
                    counterLost -> delay(BACKOFF_MS * (attempt + 1))
                    else -> throw e
                }
            }
        }
        logger.warn { "Build sync: the sequence of $customerId was contended $ATTEMPTS times" }
        error("The build sync sequence of $customerId is contended")
    }

    private fun key(customerId: String) = mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build())
    private fun n(value: Long) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        /** DynamoDB's transaction limit, less the counter's own item. */
        const val MAX_ITEMS = 99
        private const val ATTEMPTS = 8
        private const val BACKOFF_MS = 20L
        private const val CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed"
    }
}
