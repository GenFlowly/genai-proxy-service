package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CHAT_TOTALS_PREFIX
import com.genflowly.DynamoDBConstants.CHAT_TOTALS_RESET_KEY
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOT_ITEM_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import java.time.Duration
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException

/**
 * The totals of a chat's oldest turns (`service/ChatTotals`), several per chat, each up to a later turn. They are beside the chat's
 * context snapshots, so its deletion finds them there.
 *
 * They hold as long as no message they count changes. A message stored again in another place ([resetItem]) ends them all: each is of
 * the [Known.epoch] it was read in, and those of an earlier one are never read.
 */
class ChatTotalsRepository(private val dynamoDbClient: DynamoDbClient, private val now: () -> Instant = Instant::now) {
    /** Totals up to the message numbered [start]. */
    class Saved(val start: Int, val json: String)

    /** [saved], the furthest first. [maySave] is false just after a reset, while the message index may still list what it ended. */
    class Known(val epoch: String, val maySave: Boolean, val saved: List<Saved>)

    /** The [count] furthest totals of [conversationId], of those that end before the message numbered [before] when it is given. */
    suspend fun furthest(conversationId: String, count: Int, before: Int? = null): Known = withContext(Dispatchers.IO) {
        val reset = dynamoDbClient.getItem { it.tableName(CONTEXT_SNAPSHOTS_TABLE).key(key(conversationId, CHAT_TOTALS_RESET_KEY)).consistentRead(true) }.item().orEmpty()
        val epoch = reset[EPOCH]?.s().orEmpty()
        val resetAt = reset[RESET_AT]?.s()?.let(Instant::parse)
        val saved = dynamoDbClient.query {
            it.tableName(CONTEXT_SNAPSHOTS_TABLE)
                .keyConditionExpression("#cid = :cid AND #key BETWEEN :first AND :last")
                .expressionAttributeNames(mapOf("#cid" to CONVERSATION_ID_KEY, "#key" to CONTEXT_SNAPSHOT_ITEM_KEY))
                .expressionAttributeValues(mapOf(
                    ":cid" to s(conversationId), ":first" to s(totalsKey(epoch, 0)),
                    ":last" to s(totalsKey(epoch, if (before == null) Int.MAX_VALUE else (before - 1).coerceAtLeast(0))),
                ))
                .scanIndexForward(false)
                .limit(count)
        }.items().mapNotNull { item -> Saved(item[START]?.n()?.toIntOrNull() ?: return@mapNotNull null, item[TOTALS]?.s() ?: return@mapNotNull null) }
        Known(epoch, resetAt == null || Duration.between(resetAt, now()) > INDEX_SETTLES, saved)
    }

    /** Keeps [totals] of a chat that is still there; of one being deleted it would stay behind. */
    suspend fun save(owner: String, conversationId: String, epoch: String, totals: Saved) = withContext(Dispatchers.IO) {
        val item = key(conversationId, totalsKey(epoch, totals.start)) + mapOf(
            CUSTOMER_ID_KEY to s(owner), START to AttributeValue.fromN(totals.start.toString()), TOTALS to s(totals.json),
        )
        try {
            dynamoDbClient.transactWriteItems {
                it.transactItems(
                    TransactWriteItem.builder().conditionCheck { check ->
                        check.tableName(CONVERSATION_TABLE).key(mapOf(CUSTOMER_ID_KEY to s(owner), CONVERSATION_ID_KEY to s(conversationId)))
                            .conditionExpression(LIVE_ROW).expressionAttributeNames(LIVE_ROW_NAMES)
                    }.build(),
                    TransactWriteItem.builder().put(Put.builder().tableName(CONTEXT_SNAPSHOTS_TABLE).item(item).build()).build(),
                )
            }
            Unit
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().none { it.code() == "ConditionalCheckFailed" }) throw e
        }
    }

    /** What goes into the transaction that stores a message of [owner]'s [conversationId] again in another place: it ends the totals so far. */
    fun resetItem(owner: String, conversationId: String): TransactWriteItem = TransactWriteItem.builder().put(
        Put.builder().tableName(CONTEXT_SNAPSHOTS_TABLE).item(
            key(conversationId, CHAT_TOTALS_RESET_KEY) + mapOf(
                CUSTOMER_ID_KEY to s(owner), EPOCH to s(UUID.randomUUID().toString()), RESET_AT to s(now().toString()),
            )
        ).build()
    ).build()

    private fun key(conversationId: String, itemKey: String) = mapOf(CONVERSATION_ID_KEY to s(conversationId), CONTEXT_SNAPSHOT_ITEM_KEY to s(itemKey))
    private fun totalsKey(epoch: String, start: Int) = "$CHAT_TOTALS_PREFIX$epoch#" + start.toString().padStart(10, '0')
    private fun s(value: String) = AttributeValue.fromS(value)

    private companion object {
        const val EPOCH = "epoch"
        const val RESET_AT = "resetAt"
        const val START = "startSequence"
        const val TOTALS = "totalsJson"
        /** Far longer than an index lags behind its table. */
        val INDEX_SETTLES: Duration = Duration.ofMinutes(5)
    }
}
