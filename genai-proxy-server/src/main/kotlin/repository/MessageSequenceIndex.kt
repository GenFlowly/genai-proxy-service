package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_SEQUENCE_GSI_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.config.ConversationLimits
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.observability.Metrics
import com.genflowly.utils.redactedForLog
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.IndexStatus
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.ReturnConsumedCapacity

/**
 * A chat's [MessageHead]s from [MESSAGE_SEQUENCE_GSI_KEY], or from the table while that index can't be relied on.
 *
 * CloudFormation adds the index and doesn't wait until DynamoDB has filled it, so for a while it lists only some of the
 * messages. It is read only once DescribeTable calls it ACTIVE, which DynamoDB does after the last row is in (until then it is
 * CREATING, with `Backfilling`). That answer is asked for again every [FILLED_FOR], and at once when a query fails because the index
 * is gone. Whatever else goes wrong reads the table: slower, and never a part of a chat.
 */
class MessageSequenceIndex(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val limits: ConversationLimits,
    private val time: TimeSource = TimeSource.Monotonic,
) {
    private class Known(val filled: Boolean, val until: TimeMark)

    @Volatile
    private var known: Known? = null

    /** Whether the index lists every message there is but the ones saved in the last moment. */
    suspend fun isFilled(): Boolean {
        val before = known
        if (before != null && before.until.hasNotPassedNow()) return before.filled
        val filled = try {
            val status = withContext(Dispatchers.IO) { dynamoDbClient.describeTable { it.tableName(MESSAGE_TABLE) } }.table()
                .globalSecondaryIndexes().firstOrNull { it.indexName() == MESSAGE_SEQUENCE_GSI_KEY }
            // UPDATING is a filled index whose capacity is being changed.
            status != null && status.backfilling() != true && status.indexStatus() in setOf(IndexStatus.ACTIVE, IndexStatus.UPDATING)
        } catch (e: Exception) {
            logger.warn("Could not ask whether $MESSAGE_SEQUENCE_GSI_KEY is filled", e.redactedForLog())
            before?.filled ?: false
        }
        if (filled != before?.filled) logger.info("$MESSAGE_SEQUENCE_GSI_KEY is ${if (filled) "filled: chats are read through it" else "not filled: chats are read from the table"}")
        known = Known(filled, time.markNow() + if (filled) FILLED_FOR else ASK_AGAIN_AFTER)
        return filled
    }

    /**
     * Every head of [conversationId], in no order to rely on, about 1 MB at a time: a Query on the index (PK conversationId), eventually
     * consistent, so a message saved a moment ago may not be there yet; without the index a consistent, projected one on the table
     * key, which costs as much as the whole chat and is refused (CONVERSATION_TOO_LARGE) past what one read may open.
     */
    fun heads(conversationId: String, usageOf: String): Flow<MessageHead> = flow {
        var index = isFilled()
        var start: Map<String, AttributeValue>? = null
        var tableBytes = 0L
        do {
            val page = try {
                query(conversationId, start, index)
            } catch (e: DynamoDbException) {
                // Nothing of the chat was read yet, and a query that is the same for every chat was refused: the index is gone.
                if (!index || start != null || e.awsErrorDetails()?.errorCode() !in INDEX_GONE) throw e
                known = Known(false, time.markNow() + ASK_AGAIN_AFTER)
                index = false
                query(conversationId, null, index = false)
            }
            if (!index) {
                if (start == null) Metrics.count("conversation_index_fallback_total")
                tableBytes += ((page.consumedCapacity()?.capacityUnits() ?: 0.0) * CONSISTENT_READ_UNIT_BYTES).toLong()
                // A text weighs at least twice what it stores, so past this the chat couldn't be opened whole either.
                if (tableBytes > limits.readHeapBytes / 2) throw ConversationRefusedException.tooLarge()
            }
            for (row in page.items()) MessageHead.of(row, usageOf)?.let { emit(it) }
            start = page.nextKey()
        } while (start != null)
    }

    private suspend fun query(conversationId: String, start: Map<String, AttributeValue>?, index: Boolean): QueryResponse = withContext(Dispatchers.IO) {
        dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(MESSAGE_TABLE)
                .apply { if (index) indexName(MESSAGE_SEQUENCE_GSI_KEY) else consistentRead(true).returnConsumedCapacity(ReturnConsumedCapacity.TOTAL) }
                .keyConditionExpression("#$CONVERSATION_ID_KEY = :cid")
                .projectionExpression(MessageHead.ATTRIBUTES.joinToString { "#$it" })
                .expressionAttributeNames((MessageHead.ATTRIBUTES + CONVERSATION_ID_KEY).associateBy { "#$it" })
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.fromS(conversationId)))
                .limit(PAGE_ROWS)
                .apply { start?.let(::exclusiveStartKey) }
                .build()
        )
    }

    private companion object {
        val FILLED_FOR = 5.minutes
        val ASK_AGAIN_AFTER = 30.seconds
        /** What DynamoDB answers a query of an index that isn't there, or that it is still filling. */
        val INDEX_GONE = setOf("ValidationException", "ResourceNotFoundException")
        const val CONSISTENT_READ_UNIT_BYTES = 4 * 1024
    }
}
