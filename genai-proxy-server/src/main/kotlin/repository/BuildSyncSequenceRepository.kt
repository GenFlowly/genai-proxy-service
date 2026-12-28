package com.genflowly.repository

import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.random.Random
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
 * written; two writers taking the same number cancel each other (a failed
 * condition, or DynamoDB's TransactionConflict when both transactions are in
 * flight at once) and each one that lost tries the next after a jittered
 * wait, so writers that collided don't collide again in step. The pull reads [current] before
 * anything else and never moves past it, so what is written after that read comes with the next
 * pull at the latest. Projects, parts, instructions, memory operations and messages are read
 * consistently. Conversations and agents are found through an index, which DynamoDB updates a
 * moment after the table. One the index still has at an older number is harmless when that number
 * is new to the pull: the row and its messages come as they are by then. One it doesn't show after
 * the pull's cursor at all is passed over: it comes when it is next written, a conversation then
 * without the messages numbered up to the cursor. This is the one case the pull misses.
 */
class BuildSyncSequenceRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val random: Random = Random.Default,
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
                val conflicted = TRANSACTION_CONFLICT in reasons
                when {
                    rowLost -> return@withContext null
                    counterLost || conflicted -> delay(backoff(attempt))
                    else -> throw e
                }
            }
        }
        logger.warn { "Build sync: the sequence of $customerId was contended $ATTEMPTS times" }
        error("The build sync sequence of $customerId is contended")
    }

    /** Half of a wait that grows with [attempt], plus up to as much again at random. */
    private fun backoff(attempt: Int): Long {
        val step = BACKOFF_MS * (attempt + 1)
        return step / 2 + random.nextLong(step)
    }

    private fun key(customerId: String) = mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build())
    private fun n(value: Long) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        /** DynamoDB's transaction limit, less the counter's own item. */
        const val MAX_ITEMS = 99
        private const val ATTEMPTS = 8
        private const val BACKOFF_MS = 20L
        private const val CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed"
        private const val TRANSACTION_CONFLICT = "TransactionConflict"
    }
}
