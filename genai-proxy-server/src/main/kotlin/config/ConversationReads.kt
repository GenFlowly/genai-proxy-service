package com.genflowly.config

import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.RefusedException
import com.genflowly.observability.Metrics
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.TtlCache
import java.time.Duration
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlin.time.Duration as KDuration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeSource
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

/**
 * How much conversations, and lists of items ([ItemLimits]), may take of one instance (-Xmx512m). The first group counts heap as
 * `utils/HeapWeight` estimates it from the content, the second bytes as DynamoDB stores them.
 */
data class ConversationLimits(
    /**
     * CONVERSATION_READ_HEAP_BYTES: the most one conversation, or one list of items, may take to read
     * and answer; past it the read is 413 (CONVERSATION_TOO_LARGE, INSTRUCTIONS_TOO_LARGE, ...).
     */
    val readHeapBytes: Long = DEFAULT_READ_HEAP_BYTES,
    /** CONVERSATION_READ_BUDGET_BYTES: the most all such reads in flight may take together; past it a read waits, then is 503 SERVER_BUSY. */
    val budgetBytes: Long = DEFAULT_BUDGET_BYTES,
    /**
     * CONVERSATION_READ_CLIENT_BUDGET_BYTES: the share of that budget one client may hold. Everyone who
     * reads without an account is one client together, so public links can't crowd out the customers.
     * Neither budget is ever less than one read needs.
     */
    val clientBudgetBytes: Long = DEFAULT_CLIENT_BUDGET_BYTES,
    /**
     * CONVERSATION_THREAD_BUDGET_BYTES: the most the threads of all running generations and voice
     * sessions may take together, half of it one customer's; past it a turn waits, then is 503
     * SERVER_BUSY. Apart from the reads' budget, since a thread is held for minutes.
     */
    val threadBudgetBytes: Long = DEFAULT_THREAD_BUDGET_BYTES,
    /** SYNC_PULL_PAGE_HEAP_BYTES: a Mac's pull page ends once its messages take this much. */
    val pullPageHeapBytes: Long = DEFAULT_PULL_PAGE_HEAP_BYTES,
    /**
     * CONVERSATION_READ_WAIT_MS: how long a read waits for room in the budget before it is refused; five
     * times that when it is the customer's own other requests that fill their share, since those end soon.
     */
    val wait: KDuration = DEFAULT_WAIT,

    /** CONVERSATION_MAX_MESSAGES: a conversation with as many messages takes no more (413 CONVERSATION_FULL), whatever they store. */
    val messages: Int = DEFAULT_MESSAGES,
    /** SYNC_PULL_PAGE_READ_BYTES: a Mac's pull page ends once it has read this much, whatever part of it the page carries. */
    val pullPageReadBytes: Long = DEFAULT_PULL_PAGE_READ_BYTES,
    /** CONVERSATION_FORK_BYTES_PER_HOUR: how much one customer may copy into forks; past it a fork is 429 CONVERSATION_FORK_LIMIT. */
    val forkBytesPerHour: Long = DEFAULT_FORK_BYTES_PER_HOUR,
) {
    /**
     * How much one turn may store and still take another reply (413 CONVERSATION_TURN_FULL): a page holds whole turns, so nobody could
     * open one larger than a read may answer. The worst content weighs [HeapWeight.OPENED_PER_STORED_BYTE] times what it stores; a
     * quarter of [readHeapBytes] stays free for the replies still on their way.
     */
    val turnBytes: Long get() = readHeapBytes * 3 / 4 / HeapWeight.OPENED_PER_STORED_BYTE

    /** Whether a conversation whose newest message has the number [newest] (null: it has none) takes another. The numbers count its messages from 0. */
    fun takesAnother(newest: Int?): Boolean = newest == null || newest + 1 < messages

    companion object {
        private const val MIB = 1024L * 1024
        const val DEFAULT_READ_HEAP_BYTES = 64 * MIB
        const val DEFAULT_BUDGET_BYTES = 144 * MIB
        const val DEFAULT_CLIENT_BUDGET_BYTES = 72 * MIB
        const val DEFAULT_THREAD_BUDGET_BYTES = 48 * MIB
        const val DEFAULT_PULL_PAGE_HEAP_BYTES = 24 * MIB
        const val DEFAULT_MESSAGES = 20_000
        const val DEFAULT_PULL_PAGE_READ_BYTES = 32 * MIB
        const val DEFAULT_FORK_BYTES_PER_HOUR = 128 * MIB
        val DEFAULT_WAIT = 3.seconds
    }
}

/**
 * The heap whole-conversation reads and item lists take on this instance ([ConversationLimits]).
 *
 * An operation runs in [leased]: every whole message read inside it, however deep, is charged to its
 * [Lease] (found in the coroutine context) and given back when the operation ends, so an answer is
 * covered until it is written. A read outside one takes a lease of its own for as long as it runs.
 */
class ConversationReads(val limits: ConversationLimits = ConversationLimits()) {
    private val budget = (limits.readHeapBytes + PAGE_HEAP_BYTES).let { oneRead ->
        ByteBudget(maxOf(limits.budgetBytes, oneRead), maxOf(limits.clientBudgetBytes, oneRead))
    }

    /**
     * Conversations that turned out too large, for a while: finding out costs a read of everything up
     * to the limit, which someone with a link could otherwise ask for again and again.
     */
    val knownTooLarge = TtlCache<String, Boolean>(Duration.ofMinutes(10), capacity = 10_000)

    private val threads = ByteBudget(limits.threadBudgetBytes, limits.threadBudgetBytes / 2)

    val inUse: Long get() = budget.inUse
    val threadsInUse: Long get() = threads.inUse

    /** Runs [block] under one lease for [client]; inside another lease, under that one. */
    suspend fun <T> leased(client: String, block: suspend () -> T): T {
        if (currentCoroutineContext()[ConversationReads] != null) return block()
        val lease = Lease(client)
        try {
            return withContext(lease) { block() }
        } finally {
            lease.settle(0)
        }
    }

    /**
     * Runs [read], which counts everything it keeps in its [Gathering], under [client]'s lease. It
     * starts with room for a small answer and takes an eighth of [most], three eighths, half and all of it as it
     * needs them. Where the next step isn't free at once, it gives back what it holds, waits for the whole of
     * that step and runs from the start: a read that waits holds nothing, so two never each hold a part
     * and wait for the other's. Past [most], what the lease held before included, it throws [tooLarge].
     * What it gathered stays held until the lease ends.
     */
    suspend fun <T> gather(
        client: String, most: Long = limits.readHeapBytes, tooLarge: () -> RefusedException, read: suspend (Gathering) -> T,
    ): T = leased(client) {
        val lease = current()!!
        val before = lease.held
        val left = (most - before).coerceAtLeast(0)
        val rooms = listOf(SMALL_ANSWER_BYTES, left / 8, left * 3 / 8, left / 2, left).filter { it <= left }.distinct().sorted()
        var step = 0
        while (step < rooms.size) {
            val gathering = Gathering(lease, before + PAGE_HEAP_BYTES, rooms, step)
            var done = false
            try {
                lease.hold(gathering.holds(step))
                val answer = read(gathering)
                lease.hold(before + gathering.weight)
                done = true
                return@leased answer
            } catch (e: OutOfRoom) {
                if (e.gathering !== gathering) throw e
                step = gathering.step + 1
            } finally {
                if (!done) lease.settle(before)
            }
        }
        throw tooLarge()
    }

    /** What one answer has gathered, estimated by `utils/HeapWeight`, within the room of the step it has reached. */
    class Gathering internal constructor(private val lease: Lease, private val base: Long, private val rooms: List<Long>, step: Int) {
        var weight = 0L
            private set
        internal var step = step
            private set
        /** Past this [takeIfRoom] is false: the end of an [aside]. */
        private var end = Long.MAX_VALUE

        /** What the lease holds in step [n]: the page being read, and the step's room beside it but for a small answer's. */
        internal fun holds(n: Int): Long = base + if (rooms[n] <= SMALL_ANSWER_BYTES) 0 else rooms[n]

        /** Counts [bytes] of what was just read; without room for it the read ends here, to run again with more or be refused. */
        fun take(bytes: Long) {
            if (!takeIfRoom(bytes)) throw OutOfRoom(this, final = true)
        }

        /** [take], but false when even the last step has no room: the caller ends its page there. */
        fun takeIfRoom(bytes: Long): Boolean {
            if (weight + bytes > end) return false
            while (weight + bytes > rooms[step]) {
                if (step == rooms.lastIndex) return false
                if (!lease.tryHold(holds(step + 1))) throw OutOfRoom(this, final = false)
                step++
            }
            weight += bytes
            return true
        }

        /** What [read] answers, or null when what it counts here comes to more than [most]; none of it stays counted. */
        suspend fun <T> aside(most: Long, read: suspend () -> T): T? {
            val before = weight
            end = before + most
            return try {
                read()
            } catch (e: OutOfRoom) {
                if (e.gathering !== this || !e.final) throw e
                null
            } finally {
                weight = before
                end = Long.MAX_VALUE
            }
        }
    }

    /** [final] when no step has the room; else the [gathering]'s next one wasn't free, and only [gather] may catch it, to run the read again. */
    class OutOfRoom internal constructor(internal val gathering: Gathering, internal val final: Boolean) :
        RuntimeException("The answer needs more room", null, false, false)

    /** The lease this coroutine runs under; null outside [leased]. */
    suspend fun current(): Lease? = currentCoroutineContext()[ConversationReads]

    /** The largest thread a turn may send: a customer's whole share, which is more text than any model reads. */
    val largestThread: Long get() = limits.threadBudgetBytes / 2

    /**
     * What [read] answers under [client]'s lease, and its place among the running threads ([holdThread]), taken for [bytesOf] it
     * before the lease ends: a thread that waits for its place is counted too. The caller closes the
     * handle; one cancelled before it gets the handle leaves nothing held.
     */
    suspend fun <T> readThread(client: String, bytesOf: (T) -> Long, read: suspend () -> T): Pair<T, AutoCloseable> {
        var hold: AutoCloseable? = null
        try {
            return leased(client) { read().let { it to holdThread(client, bytesOf(it)).also { taken -> hold = taken } } }
        } catch (e: Throwable) {
            hold?.close()
            throw e
        }
    }

    /**
     * Holds the thread a generation sends to its model, [bytes] of it, until the handle is closed.
     * One over [largestThread] could never run and is refused (CONVERSATION_TOO_LARGE). The last quarter of the budget is for customers
     * whose threads take little together, so a few with many of them never keep everyone else from sending a message.
     */
    suspend fun holdThread(customerId: String, bytes: Long): AutoCloseable {
        if (bytes > largestThread) throw ConversationRefusedException.tooLarge()
        reserve(threads, customerId, bytes, "thread") { held -> limits.threadBudgetBytes.let { if (held > SMALL_SHARE_BYTES) it * 3 / 4 else it } }
        val open = AtomicBoolean(true)
        return AutoCloseable { if (open.compareAndSet(true, false)) threads.release(customerId, bytes) }
    }

    /** Waits for room up to [ConversationLimits.wait], or behind the customer's own requests a while longer, then throws 503 SERVER_BUSY. */
    private suspend fun reserve(from: ByteBudget, client: String, bytes: Long, kind: String, openTo: (Long) -> Long = { Long.MAX_VALUE }) {
        val started = TimeSource.Monotonic.markNow()
        while (!from.tryReserve(client, bytes, openTo)) {
            val behindOwn = client != PUBLIC_CLIENT && from.isOwnShareFull(client, bytes)
            if (started.elapsedNow() >= if (behindOwn) limits.wait * OWN_WAITS else limits.wait) {
                Metrics.count("conversation_budget_full_total", 1.0, "kind" to kind)
                throw ConversationRefusedException.busy(RETRY_SECONDS)
            }
            delay(POLL)
        }
    }

    /** What one operation holds of the budget. Used by one coroutine at a time. */
    inner class Lease internal constructor(private val client: String) : AbstractCoroutineContextElement(ConversationReads) {
        var held: Long = 0L
            private set

        val limits: ConversationLimits get() = this@ConversationReads.limits

        /**
         * Holds [bytes] in all: more waits for room, up to [ConversationLimits.wait], then throws 503
         * SERVER_BUSY; less gives the rest back at once.
         */
        suspend fun hold(bytes: Long) {
            val more = bytes - held
            if (more <= 0) return settle(bytes)
            reserve(budget, client, more, "read")
            held = bytes
        }

        /** [hold]s [bytes] in all when there is room at once; false, holding what it did, when there isn't. */
        internal fun tryHold(bytes: Long): Boolean {
            val more = bytes - held
            if (more > 0 && !budget.tryReserve(client, more)) return false
            if (more > 0) held = bytes else settle(bytes)
            return true
        }

        /** [hold]s [bytes] more than now. */
        suspend fun add(bytes: Long) = hold(held + bytes)

        /** Gives back all but [bytes]. */
        fun settle(bytes: Long) {
            val less = held - bytes.coerceAtLeast(0)
            if (less <= 0) return
            held -= less
            budget.release(client, less)
        }
    }

    companion object Key : CoroutineContext.Key<Lease> {
        /** Everyone who reads without an account. */
        const val PUBLIC_CLIENT = "PUBLIC"
        /** What reading one Query page (at most 1 MB of items) takes while the SDK parses it, and after that one element of a log at a time ([com.genflowly.utils.StoredJson]). */
        const val PAGE_HEAP_BYTES = 8L * 1024 * 1024
        /** An answer this small is held by the one page it is read with. */
        private const val SMALL_ANSWER_BYTES = 2L * 1024 * 1024
        /** A customer whose threads take this little together may use all of the threads' budget. */
        private const val SMALL_SHARE_BYTES = 1L * 1024 * 1024
        private const val OWN_WAITS = 5
        /** How long a refused reader is told to wait. */
        private const val RETRY_SECONDS = 2L
        private val POLL = 25.milliseconds
    }
}
