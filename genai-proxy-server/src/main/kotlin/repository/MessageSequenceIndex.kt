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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.core.exception.SdkException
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
 * is gone. When a query of the index fails for another reason, the table is read, as far as one read may, and past that the answer is
 * 503 SERVER_BUSY: never a part of a chat, and never that it is too long.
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
        } catch (e: CancellationException) {
            throw e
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
     * key, which costs as much as the whole chat and is refused (CONVERSATION_TOO_LARGE) past what one read may open. [from]: only those
     * with this number or a higher one.
     */
    fun heads(conversationId: String, usageOf: String, from: Int? = null): Flow<MessageHead> =
        pages(conversationId, usageOf, from).transform { page -> page.heads.forEach { emit(it) } }

    /** Some of a chat's heads. [isInOrder]: every one of this page is numbered at least as high as those of the pages before, as the index lists them. [hasMore]: another page follows, which may be empty. */
    class Page(val heads: List<MessageHead>, val isInOrder: Boolean, val hasMore: Boolean)

    /** [heads] a page at a time, numbered [from] until [to], both included. */
    fun pages(conversationId: String, usageOf: String?, from: Int? = null, to: Int? = null): Flow<Page> = flow {
        var index = isFilled()
        var start: Map<String, AttributeValue>? = null
        var tableBytes = 0L
        do {
            val page = try {
                query(conversationId, start, index, from, before = to?.let { it + 1 })
            } catch (e: SdkException) {
                if (!index) throw e
                failed(e)
                // What was read of the chat is passed on already.
                if (start != null) throw busy()
                index = false
                query(conversationId, null, index = false)
            }
            if (!index) {
                if (start == null) Metrics.count("conversation_index_fallback_total")
                tableBytes += page.tableBytes()
                if (tableBytes > mostTableBytes) throw if (isGone()) ConversationRefusedException.tooLarge() else busy()
            }
            val heads = page.items().mapNotNull { MessageHead.of(it, usageOf) }.filter { (from == null || it.sequence >= from) && (to == null || it.sequence <= to) }
            start = page.nextKey()
            emit(Page(heads, isInOrder = index, hasMore = start != null))
        } while (start != null)
    }

    /**
     * The newest [count] heads of [conversationId], of those numbered below [before] when it is given, in no order to rely on: a Query on
     * the end of the index, as large for any chat and eventually consistent. While there is no index the chat is read through on the table
     * key, however long it is, and no more than [count] of it kept.
     */
    suspend fun newest(conversationId: String, count: Int, before: Int? = null): List<MessageHead> {
        if (isFilled()) try {
            return query(conversationId, null, index = true, newest = count, before = before).items().mapNotNull { MessageHead.of(it, usageOf = "") }
        } catch (e: SdkException) {
            failed(e)
        }
        Metrics.count("conversation_index_fallback_total")
        val newestFirst = chatOrder<MessageHead>({ it.sequence }, { it.createdAt }, { it.messageId }).reversed()
        var newest = emptyList<MessageHead>()
        var start: Map<String, AttributeValue>? = null
        var tableBytes = 0L
        do {
            val page = query(conversationId, start, index = false)
            tableBytes += page.tableBytes()
            if (tableBytes > mostTableBytes && !isGone()) throw busy()
            newest = (newest + page.items().mapNotNull { MessageHead.of(it, usageOf = "")?.takeIf { head -> before == null || head.sequence < before } })
                .sortedWith(newestFirst).take(count)
            start = page.nextKey()
        } while (start != null)
        return newest
    }

    /** A text weighs at least twice what it stores, so past this a chat couldn't be opened whole either. */
    private val mostTableBytes get() = limits.readHeapBytes / 2

    private fun QueryResponse.tableBytes(): Long = ((consumedCapacity()?.capacityUnits() ?: 0.0) * CONSISTENT_READ_UNIT_BYTES).toLong()

    /** Whether there is no index to read for now, as far as this instance knows; else a query of it failed for a reason that passes. */
    private fun isGone(): Boolean = known?.filled != true

    private fun busy() = ConversationRefusedException.busy(RETRY_SECONDS)

    /**
     * Remembers for a while when [e], of a query that is the same for every chat, says that the index is gone. One that had no answer in
     * the time a request may wait is thrown on: the table would take as long again.
     */
    private fun failed(e: SdkException) {
        if (e is ApiCallTimeoutException) throw e
        if ((e as? DynamoDbException)?.awsErrorDetails()?.errorCode() in INDEX_GONE) known = Known(false, time.markNow() + ASK_AGAIN_AFTER)
        else logger.warn("Could not query $MESSAGE_SEQUENCE_GSI_KEY", e.redactedForLog())
    }

    private suspend fun query(
        conversationId: String, start: Map<String, AttributeValue>?, index: Boolean, from: Int? = null, newest: Int? = null, before: Int? = null,
    ): QueryResponse = withContext(Dispatchers.IO) {
        dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(MESSAGE_TABLE)
                .apply { if (index) indexName(MESSAGE_SEQUENCE_GSI_KEY) else consistentRead(true).returnConsumedCapacity(ReturnConsumedCapacity.TOTAL) }
                .keyConditionExpression(
                    "#$CONVERSATION_ID_KEY = :cid" + when {
                        !index -> ""
                        from != null && before != null -> " AND #sequence BETWEEN :from AND :last"
                        from != null -> " AND #sequence >= :from"
                        before != null -> " AND #sequence < :before"
                        else -> ""
                    }
                )
                .projectionExpression(MessageHead.ATTRIBUTES.joinToString { "#$it" })
                .expressionAttributeNames((MessageHead.ATTRIBUTES + CONVERSATION_ID_KEY).associateBy { "#$it" })
                .expressionAttributeValues(buildMap {
                    put(":cid", AttributeValue.fromS(conversationId))
                    if (index && from != null) put(":from", AttributeValue.fromN(from.toString()))
                    if (index && before != null) {
                        if (from != null) put(":last", AttributeValue.fromN((before - 1).toString())) else put(":before", AttributeValue.fromN(before.toString()))
                    }
                })
                .limit(newest ?: PAGE_ROWS)
                .apply { if (newest != null) scanIndexForward(false) }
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
        /** How long a reader is told to wait when the index can't be read and the table would be too much. */
        const val RETRY_SECONDS = 5L
    }
}
