package com.genflowly.repository

import com.genflowly.DynamoDBConstants.BUILD_SYNC_RECENT_KEY
import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.BUILD_SYNC_TIMES_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.observability.Metrics
import com.genflowly.repository.DynamoDbRetries.cancelledForItsCaller
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.slf4j.MDCContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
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
 * A number can be read before what it numbers can: up to [settled] every consistent read shows it,
 * and up to [shown] every index does too.
 */
class SyncPosition(
    val seq: Long, val conversations: Map<String, Long> = emptyMap(), val agents: Map<String, Long> = emptyMap(), val settled: Long = seq, val shown: Long = seq,
) {
    /** Whether [conversations] and [agents] name all that an index may not show yet. */
    val named: Boolean get() = shown >= seq - BuildSyncSequenceRepository.RECENT_NUMBERS
    /** Up to here nothing is missing for whoever read everything numbered up to [seq]. */
    val sure: Long get() = if (named) settled else shown
}

/**
 * The per-customer sequence behind the Build sync's total order: the
 * [BUILD_SYNC_SEQ_KEY] number on the customer's CustomerPreferences item. A
 * row takes its number in the same transaction that advances the counter
 * ([allocate]), so once [current] answers K every row numbered up to K is
 * written. An account's writers on one server take their numbers one after
 * another, each holding the account's turn for one try and no other account's; on two servers, two
 * taking the same number cancel each other (a failed condition, or DynamoDB's TransactionConflict
 * when both transactions are in flight at once) and each one that lost tries the next after a
 * jittered wait, so writers that collided don't collide again in step. The pull reads [current] before
 * anything else and never moves past it, so what is written after that read comes with the next
 * pull at the latest. Projects, parts, instructions, memory operations and messages are read
 * consistently. Conversations and agents are found through an index, which DynamoDB updates a
 * moment after the table, so the counter's item also names those numbered last
 * ([BUILD_SYNC_RECENT_KEY]), in the same transaction and read with the counter ([position]). One the index still
 * has at an older number is harmless when that number is new to the pull: the row and its messages
 * come as they are by then. When more than [RECENT_NUMBERS] are taken before the index shows a row,
 * nothing names it, so the item says when the last numbers were taken as well
 * ([BUILD_SYNC_TIMES_KEY]) and the pull goes back over the newest of them ([SyncPosition.sure]).
 */
class BuildSyncSequenceRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val random: Random = Random.Default,
    private val background: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val now: () -> Instant = Instant::now,
) {
    /** The accounts with a writer under way: one of an account at a time. */
    private val turns = ConcurrentHashMap<String, Turn>()
    private class Turn(val mutex: Mutex = Mutex(), var writers: Int = 0)

    /** Where a first try runs: not cancelled when [background] is, since requests still end while the server stops. */
    private val firstTries = CoroutineScope(background.coroutineContext + SupervisorJob())

    /** The highest number taken so far; 0 before the first build-space write. */
    suspend fun current(customerId: String): Long = position(customerId).seq

    /** [current], with what the indexes may not show at its number yet. */
    suspend fun position(customerId: String): SyncPosition {
        val counter = withContext(Dispatchers.IO) { read(customerId) }
        fun of(table: String) = counter.recent.filterKeys { it.startsWith("$table#") }.mapKeys { it.key.substringAfter('#') }
        val second = now().epochSecond
        return SyncPosition(
            counter.seq, of(CONVERSATION_TABLE), of(CUSTOMER_GRAPHS_TABLE),
            settled = counter.takenBy(second - SETTLED_AFTER_S), shown = counter.takenBy(second - SHOWN_AFTER_S),
        )
    }

    /** The counter with the [BUILD_SYNC_RECENT_KEY] and [BUILD_SYNC_TIMES_KEY] beside it. */
    private class Counter(val seq: Long, val recent: Map<String, Long>, val times: Map<Long, Long>) {
        /** The highest number taken up to [second]. */
        fun takenBy(second: Long): Long = times.filterKeys { it <= second }.values.maxOrNull() ?: 0
    }

    private fun read(customerId: String): Counter {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(key(customerId))
                .projectionExpression("#c, #r, #t")
                .expressionAttributeNames(NAMES)
                .consistentRead(true)
                .build()
        ).item().orEmpty()
        val seq = item[BUILD_SYNC_SEQ_KEY]?.n()?.toLongOrNull() ?: 0L
        val times = item[BUILD_SYNC_TIMES_KEY]?.m().orEmpty().entries.associate { (second, number) -> second.toLong() to number.n().toLong() }
        // A server from before the times moves the counter alone. Nothing says when, so its number counts as an old one.
        return Counter(
            seq, item[BUILD_SYNC_RECENT_KEY]?.m().orEmpty().mapValues { it.value.n().toLong() },
            if (times.values.maxOrNull() == seq) times else times + (0L to seq),
        )
    }

    /**
     * Runs [write], which numbers what is stored already ([allocate]): no pull finds that by itself
     * without a number. So [write] isn't cancelled with the request that stored it. The request
     * waits for it, up to [PATIENCE_MS]; what takes longer goes on without the request, and what
     * fails runs again in the [background] until it goes through ([LATER_MS]).
     * `build_sync_numbering_total` counts, by [kind], what its request didn't see numbered and what
     * of it was numbered late, or lost. With [keep], which stores that [write] is still to be done, it is
     * stored then instead (`kept`), so a restart loses nothing once it is.
     */
    suspend fun numberStored(kind: String, keep: (suspend () -> Unit)? = null, write: suspend () -> Unit) {
        val first = firstTries.async(MDCContext()) { numbered(kind, write) }
        background.launch(MDCContext()) {
            if (withTimeoutOrNull(PATIENCE_MS) { first.await() } == true) return@launch
            count(kind, "failed")
            val soon = if (keep == null) first.await() else numbered(kind, keep)
            val late = soon || withTimeoutOrNull(LATEST_MS) { LATER_MS.any { wait -> delay(wait); numbered(kind, keep ?: write) } } == true
            count(kind, if (!late) "lost" else if (keep == null) "late" else "kept")
        }
        withTimeoutOrNull(PATIENCE_MS) { first.join() }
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
    suspend fun allocate(customerId: String, items: (seq: Long) -> List<TransactWriteItem>): Long? = withContext(Dispatchers.IO) {
        val last = now().plusSeconds(LAST_TRY_AFTER_S)
        var tries = 0
        while (tries < ATTEMPTS && (tries == 0 || now() <= last)) {
            inTurn(customerId) { take(customerId, items) }?.let { return@withContext it.seq }
            delay(backoff(tries++))
        }
        logger.warn { "Build sync: the sequence of $customerId was contended $tries times" }
        error("The build sync sequence of $customerId is contended")
    }

    private suspend fun <T> inTurn(customerId: String, write: suspend () -> T): T {
        val turn = turns.compute(customerId) { _, held -> (held ?: Turn()).also { it.writers++ } }!!
        try {
            return turn.mutex.withLock { write() }
        } finally {
            turns.compute(customerId) { _, _ -> turn.takeIf { --it.writers > 0 } }
        }
    }

    /** What became of a try that settled it: the number taken, or null when the rows' own conditions refused. */
    private class Settled(val seq: Long?)

    /** One try to take the next number; null when it lost to another writer, or the table wouldn't take it now. */
    private fun take(customerId: String, items: (seq: Long) -> List<TransactWriteItem>): Settled? {
        val counter = read(customerId)
        val next = counter.seq + 1
        val writes = items(next)
        require(writes.size <= MAX_ITEMS) { "A sync write holds at most $MAX_ITEMS items; got ${writes.size}" }
        val recent = counter.recent.filterValues { it > next - RECENT_NUMBERS } + writes.mapNotNull(::indexed).associateWith { next }
        val second = now().epochSecond
        val shown = counter.takenBy(second - SHOWN_AFTER_S)
        val times = counter.times.filterValues { it >= shown } + (second to next)
        val update = Update.builder()
            .tableName(CUSTOMER_PREFERENCES_TABLE)
            .key(key(customerId))
            .updateExpression("SET #c = :next, #r = :recent, #t = :times")
            .conditionExpression("attribute_not_exists(#c) OR #c = :taken")
            .expressionAttributeNames(NAMES)
            .expressionAttributeValues(
                mapOf(
                    ":next" to n(next), ":taken" to n(counter.seq), ":recent" to AttributeValue.fromM(recent.mapValues { n(it.value) }),
                    ":times" to AttributeValue.fromM(times.entries.associate { "${it.key}" to n(it.value) }),
                )
            )
            .build()
        try {
            dynamoDbClient.transactWriteItems(
                // Made again by [allocate], with the next number and out of the account's turn.
                TransactWriteItemsRequest.builder().cancelledForItsCaller()
                    .transactItems(listOf(TransactWriteItem.builder().update(update).build()) + writes)
                    .build()
            )
            return Settled(next)
        } catch (e: TransactionCanceledException) {
            val reasons = e.cancellationReasons().map { it.code() }
            val counterLost = reasons.firstOrNull() == CONDITIONAL_CHECK_FAILED
            val rowLost = reasons.drop(1).any { it == CONDITIONAL_CHECK_FAILED }
            return when {
                rowLost -> Settled(null)
                counterLost || reasons.any { it in DynamoDbRetries.PASSING } -> null
                else -> throw e
            }
        }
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
        private val NAMES = mapOf("#c" to BUILD_SYNC_SEQ_KEY, "#r" to BUILD_SYNC_RECENT_KEY, "#t" to BUILD_SYNC_TIMES_KEY)
        /** Every index shows what was written this long ago: they lag by a moment, seconds at the worst. */
        private const val SHOWN_AFTER_S = 30L
        /** A transaction's rows become readable one by one, within milliseconds; two servers' clocks differ by less than the rest. */
        private const val SETTLED_AFTER_S = 2L
        /** Tries against the other servers' one writer each. A message whose number isn't taken in the end reaches no Mac. */
        private const val ATTEMPTS = 40
        /** No try begins later than this after the first. The tries alone take about seven seconds; one the database is slow to answer can take most of a minute. */
        private const val LAST_TRY_AFTER_S = 30L
        private const val BACKOFF_MS = 20L
        private const val MAX_BACKOFF_MS = 200L
        /** How long a request waits for the number of what it stored. */
        private const val PATIENCE_MS = 3_000L
        /** The waits between the background's tries: from a second to a minute, ten minutes in all. */
        private val LATER_MS = generateSequence(1_000L) { minOf(it * 2, 60_000L) }.take(15).toList()
        /** The end of the background's tries, however long each took: the last sweep of an account's deletion, a quarter of an hour after it is asked for, comes after them. */
        private const val LATEST_MS = 12 * 60_000L
        private const val CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed"
    }
}
