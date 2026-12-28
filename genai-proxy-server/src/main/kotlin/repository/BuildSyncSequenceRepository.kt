package com.genflowly.repository

import com.genflowly.DynamoDBConstants.BUILD_SYNC_RECENT_KEY
import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.observability.Metrics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.slf4j.MDCContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
 * Where an account's sequence stood when it was read: the highest number taken, and by id the
 * numbers of the conversations and agents among the last [BuildSyncSequenceRepository.RECENT_NUMBERS].
 */
class SyncPosition(val seq: Long, val conversations: Map<String, Long> = emptyMap(), val agents: Map<String, Long> = emptyMap())

/**
 * The per-customer sequence behind the Build sync's total order: the
 * [BUILD_SYNC_SEQ_KEY] number on the customer's CustomerPreferences item. A
 * row takes its number in the same transaction that advances the counter
 * ([allocate]), so once [current] answers K every row numbered up to K is
 * written. An account's writers on one server take their numbers one after
 * another; on two servers, two taking the same number cancel each other (a failed
 * condition, or DynamoDB's TransactionConflict when both transactions are in
 * flight at once) and each one that lost tries the next after a jittered
 * wait, so writers that collided don't collide again in step. The pull reads [current] before
 * anything else and never moves past it, so what is written after that read comes with the next
 * pull at the latest. Projects, parts, instructions, memory operations and messages are read
 * consistently. Conversations and agents are found through an index, which DynamoDB updates a
 * moment after the table, so the counter's item also names those numbered last
 * ([BUILD_SYNC_RECENT_KEY]), in the same transaction and read with the counter ([position]): the
 * index has to show a row only once [RECENT_NUMBERS] more numbers are taken. One the index still
 * has at an older number is harmless when that number is new to the pull: the row and its messages
 * come as they are by then.
 */
class BuildSyncSequenceRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val random: Random = Random.Default,
    private val background: CoroutineScope? = null,
) {
    /** One writer of an account at a time; accounts that share one of them wait for each other too. */
    private val turns = List(256) { Mutex() }

    /** The highest number taken so far; 0 before the first build-space write. */
    suspend fun current(customerId: String): Long = position(customerId).seq

    /** [current], with what the indexes may not show at its number yet. */
    suspend fun position(customerId: String): SyncPosition {
        val (seq, recent) = read(customerId)
        fun of(table: String) = recent.filterKeys { it.startsWith("$table#") }.mapKeys { it.key.substringAfter('#') }
        return SyncPosition(seq, of(CONVERSATION_TABLE), of(CUSTOMER_GRAPHS_TABLE))
    }

    /** The counter, and the [BUILD_SYNC_RECENT_KEY] beside it. */
    private suspend fun read(customerId: String): Pair<Long, Map<String, Long>> = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(key(customerId))
                .projectionExpression("#c, #r")
                .expressionAttributeNames(NAMES)
                .consistentRead(true)
                .build()
        ).item().orEmpty()
        (item[BUILD_SYNC_SEQ_KEY]?.n()?.toLongOrNull() ?: 0L) to item[BUILD_SYNC_RECENT_KEY]?.m().orEmpty().mapValues { it.value.n().toLong() }
    }

    /**
     * Runs [write], which numbers what is stored already ([allocate]): without a number that reaches
     * no Mac. So it isn't cancelled with the request that stored it, and when it fails it runs again
     * in the background until it goes through ([LATER_MS]). `build_sync_numbering_total` counts, by
     * [kind], what failed at first and what of it was numbered late, or lost.
     */
    suspend fun numberStored(kind: String, write: suspend () -> Unit) {
        if (withContext(NonCancellable) { numbered(kind, write) }) return
        count(kind, "failed")
        background?.launch(MDCContext()) {
            val late = LATER_MS.any { wait -> delay(wait); numbered(kind, write) }
            count(kind, if (late) "late" else "lost")
        }
    }

    private suspend fun numbered(kind: String, write: suspend () -> Unit): Boolean = try {
        write()
        true
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        logger.error(e) { "Build sync: could not number a stored $kind" }
        false
    }

    private fun count(kind: String, result: String) = Metrics.count("build_sync_numbering_total", 1.0, "kind" to kind, "result" to result)

    /**
     * Takes the next number and writes [items] (at most [MAX_ITEMS], built
     * for that number) in one transaction with the counter. Null when one of
     * [items]' own conditions failed, as when a last-writer-wins check lost;
     * nothing is written then, and no number is taken.
     */
    suspend fun allocate(customerId: String, items: (seq: Long) -> List<TransactWriteItem>): Long? =
        turns[Math.floorMod(customerId.hashCode(), turns.size)].withLock { take(customerId, items) }

    private suspend fun take(customerId: String, items: (seq: Long) -> List<TransactWriteItem>): Long? = withContext(Dispatchers.IO) {
        repeat(ATTEMPTS) { attempt ->
            val (taken, recent) = read(customerId)
            val next = taken + 1
            val writes = items(next)
            require(writes.size <= MAX_ITEMS) { "A sync write holds at most $MAX_ITEMS items; got ${writes.size}" }
            val named = recent.filterValues { it > next - RECENT_NUMBERS } + writes.mapNotNull(::indexed).associateWith { next }
            val counter = Update.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(key(customerId))
                .updateExpression("SET #c = :next, #r = :recent")
                .conditionExpression("attribute_not_exists(#c) OR #c = :taken")
                .expressionAttributeNames(NAMES)
                .expressionAttributeValues(mapOf(":next" to n(next), ":taken" to n(taken), ":recent" to AttributeValue.fromM(named.mapValues { n(it.value) })))
                .build()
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
                    counterLost || reasons.any { it in PASSING } -> delay(backoff(attempt))
                    else -> throw e
                }
            }
        }
        logger.warn { "Build sync: the sequence of $customerId was contended $ATTEMPTS times" }
        error("The build sync sequence of $customerId is contended")
    }

    /** Half of a wait that grows with [attempt], up to [MAX_BACKOFF_MS], plus up to as much again at random. */
    private fun backoff(attempt: Int): Long {
        val step = minOf(BACKOFF_MS * (attempt + 1), MAX_BACKOFF_MS)
        return step / 2 + random.nextLong(step)
    }

    /** What [write] numbers, as [BUILD_SYNC_RECENT_KEY] names it, when it is of a table that is listed from an index. */
    private fun indexed(write: TransactWriteItem): String? = write.update()?.let { update ->
        INDEXED[update.tableName()]?.let { id -> "${update.tableName()}#${update.key().getValue(id).s()}" }
    }

    private fun key(customerId: String) = mapOf(CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build())
    private fun n(value: Long) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        /** DynamoDB's transaction limit, less the counter's own item. */
        const val MAX_ITEMS = 99
        /**
         * How many numbers back [BUILD_SYNC_RECENT_KEY] goes. One writer after another takes them, a few
         * milliseconds each at the least, so this many last longer than an index lags; and the item stays
         * within a few kilobytes, which every number taken writes again.
         */
        const val RECENT_NUMBERS = 100
        /** Each table whose numbered rows the pull finds through an index, and what they are named by. */
        private val INDEXED = mapOf(CONVERSATION_TABLE to CONVERSATION_ID_KEY, CUSTOMER_GRAPHS_TABLE to GRAPH_ID_KEY)
        private val NAMES = mapOf("#c" to BUILD_SYNC_SEQ_KEY, "#r" to BUILD_SYNC_RECENT_KEY)
        /** Tries against the other servers' one writer each. A message whose number isn't taken in the end reaches no Mac. */
        private const val ATTEMPTS = 40
        private const val BACKOFF_MS = 20L
        private const val MAX_BACKOFF_MS = 200L
        /** The waits between the background's tries: from a second to a minute, ten minutes in all, so the last sweep of an account's deletion comes after them. */
        private val LATER_MS = generateSequence(1_000L) { minOf(it * 2, 60_000L) }.take(15).toList()
        private const val CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed"
        /** Why DynamoDB cancels a transaction that can go through a moment later. */
        private val PASSING = setOf("TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded")
    }
}
