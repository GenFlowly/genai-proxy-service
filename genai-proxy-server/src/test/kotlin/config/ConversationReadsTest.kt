package com.genflowly.config

import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.ListRefusedException
import io.ktor.http.HttpStatusCode
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

/** What whole-conversation reads hold of an instance, and what happens when it is all held (UA-799). */
class ConversationReadsTest {

    private val page = ConversationReads.PAGE_HEAP_BYTES
    /** Room for one largest read and its page twice over, one of them per client. */
    private fun reads(wait: Int = 100) = ConversationReads(
        ConversationLimits(readHeapBytes = page, budgetBytes = 4 * page, clientBudgetBytes = 2 * page, threadBudgetBytes = 1000, wait = wait.milliseconds)
    )

    @Test
    fun `a lease holds what it was asked to, gives back the rest, and everything when it ends`() = runBlocking<Unit> {
        val reads = reads()
        assertNull(reads.current())
        reads.leased("a") {
            val lease = reads.current()!!
            lease.hold(2 * page)
            assertEquals(2 * page, reads.inUse)
            lease.settle(10)
            lease.add(5)
            assertEquals(15L to 15L, reads.inUse to lease.held)
            reads.leased("b") { assertEquals(lease, reads.current(), "a read inside an operation counts for the operation") }
            assertEquals(15L, reads.inUse)
        }
        assertEquals(0L, reads.inUse)
        assertFailsWith<IllegalStateException> { reads.leased("a") { reads.current()!!.hold(page); error("failed") } }
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `past the budget a read waits briefly, then is 503 with Retry-After, and holds nothing`() = runBlocking<Unit> {
        val reads = reads()
        val done = CompletableDeferred<Unit>()
        val holders = listOf("a", "b").map { client -> launch { reads.leased(client) { reads.current()!!.hold(2 * page); done.await() } } }
        while (reads.inUse < 4 * page) delay(5)

        val refused = assertFailsWith<ConversationRefusedException> { reads.leased("c") { reads.current()!!.hold(1) } }
        assertEquals(HttpStatusCode.ServiceUnavailable to GeneralMessage.SERVER_BUSY, refused.status to refused.serverMessage)
        assertEquals(2L, refused.retryAfterSeconds)
        assertEquals(4 * page, reads.inUse)

        done.complete(Unit)
        holders.forEach { it.join() }
        reads.leased("c") { reads.current()!!.hold(2 * page) }
    }

    @Test
    fun `room given back while a read waits lets it go on`() = runBlocking<Unit> {
        val reads = reads(wait = 5_000)
        val held = CompletableDeferred<Unit>()
        val first = launch { reads.leased("a") { reads.current()!!.hold(2 * page); held.await() } }
        while (reads.inUse == 0L) delay(5)
        val second = async { reads.leased("a") { reads.current()!!.hold(page); "read" } }
        delay(50)
        held.complete(Unit)
        assertEquals("read", second.await())
        first.join()
    }

    @Test
    fun `one client can't hold everyone's share`() = runBlocking<Unit> {
        val reads = reads()
        reads.leased("a") {
            reads.current()!!.hold(2 * page)
            assertFailsWith<ConversationRefusedException> { reads.current()!!.add(1) }
        }
        val free = CompletableDeferred<Unit>()
        val greedy = launch { reads.leased("a") { reads.current()!!.hold(2 * page); free.await() } }
        while (reads.inUse == 0L) delay(5)
        reads.leased("b") { reads.current()!!.hold(2 * page) }
        free.complete(Unit)
        greedy.join()
    }

    @Test
    fun `the budget always has room for the largest single read, however it is configured`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(readHeapBytes = 3 * page, budgetBytes = 1, clientBudgetBytes = 1, wait = 1.milliseconds))
        reads.leased("a") { reads.current()!!.hold(4 * page) }
    }

    @Test
    fun `a generation's thread is held until it is closed, once, and half the budget is the most one customer's take`() = runBlocking<Unit> {
        val reads = reads()
        val tooLarge = assertFailsWith<ConversationRefusedException> { reads.holdThread("a", 501) }
        assertEquals(ConversationMessage.CONVERSATION_TOO_LARGE, tooLarge.serverMessage, "one larger than the share could never run")
        val largest = reads.holdThread("a", 500)
        assertEquals(GeneralMessage.SERVER_BUSY, assertFailsWith<ConversationRefusedException> { reads.holdThread("a", 1) }.serverMessage)
        val other = reads.holdThread("b", 400)
        largest.close()
        largest.close()
        assertEquals(400L, reads.threadsInUse)
        other.close()
        assertEquals(0L to 0L, reads.threadsInUse to reads.inUse)
    }

    // ─── Lists (UA-804) ───────────────────────────────────────────────────────

    private val mib = 1024L * 1024
    private fun tooLarge() = ListRefusedException(InstructionMessage.INSTRUCTIONS_TOO_LARGE)

    /** Reads [items] of [bytes] each into one answer of at most [most], noting what is held after each. */
    private suspend fun ConversationReads.collect(items: Int, bytes: Long, held: MutableList<Long> = mutableListOf(), most: Long = limits.readHeapBytes) =
        gather("a", most, ::tooLarge) { gathering -> repeat(items) { gathering.take(bytes); held += inUse }; items }

    @Test
    fun `an answer takes what it needs in steps as it grows, holds what it gathered while it is written, and nothing after`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(readHeapBytes = 40 * mib, budgetBytes = 200 * mib, clientBudgetBytes = 100 * mib))
        val held = mutableListOf<Long>()
        reads.leased("a") {
            assertEquals(2, reads.collect(2, mib, held))
            assertEquals(listOf(page, page), held, "a small answer holds its page alone")
            assertEquals(2 * mib, reads.inUse)
            held.clear()
            assertEquals(2, reads.collect(2, 5 * mib, held))
            assertEquals(3, reads.collect(3, 8 * mib, held))
            // 38 MiB are left of 40 for the first, 28 for the second.
            assertEquals(
                listOf(38 * mib * 3 / 8, 38 * mib * 3 / 8).map { it + page + 2 * mib } + listOf(28 * mib * 3 / 8, 28 * mib, 28 * mib).map { it + page + 12 * mib },
                held,
            )
            assertEquals(36 * mib, reads.inUse, "every answer is part of the one response")
        }
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `an answer past the most one may take is refused, what the response already holds included`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(readHeapBytes = 40 * mib, budgetBytes = 200 * mib, clientBudgetBytes = 100 * mib))
        assertEquals(4, reads.collect(4, 10 * mib))
        val e = assertFailsWith<ListRefusedException> { reads.collect(5, 10 * mib) }
        assertEquals(HttpStatusCode.PayloadTooLarge to InstructionMessage.INSTRUCTIONS_TOO_LARGE, e.status to e.serverMessage)
        reads.leased("a") {
            reads.collect(2, 10 * mib)
            assertFailsWith<ListRefusedException> { reads.collect(3, 10 * mib) }
            assertEquals(20 * mib, reads.inUse, "the refused read gives back its own")
            assertFailsWith<IllegalStateException> { reads.gather("a", tooLarge = ::tooLarge) { it.take(mib); error("failed") } }
            assertEquals(20 * mib, reads.inUse)
        }
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `a page that may end early hears there is no more room only at the last step`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(readHeapBytes = 40 * mib, budgetBytes = 200 * mib, clientBudgetBytes = 100 * mib))
        var runs = 0
        val taken = reads.gather("a", tooLarge = ::tooLarge) { gathering -> runs++; generateSequence { 9 * mib }.takeWhile { gathering.takeIfRoom(it) }.count() }
        assertEquals(4 to 1, taken to runs)
    }

    @Test
    fun `an answer that can't grow at once gives everything back, waits for the whole next step and starts again`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(readHeapBytes = 40 * mib, budgetBytes = 60 * mib, clientBudgetBytes = 60 * mib, wait = 5.seconds))
        val free = CompletableDeferred<Unit>()
        val other = launch { reads.leased("b") { reads.current()!!.hold(40 * mib); free.await() } }
        while (reads.inUse == 0L) delay(5)
        var runs = 0
        val answer = async { reads.gather("a", tooLarge = ::tooLarge) { gathering -> runs++; repeat(2) { delay(1); gathering.take(6 * mib) }; "read" } }
        while (runs == 0 || reads.inUse > 40 * mib) delay(1)
        delay(50)
        assertEquals(40 * mib to 1, reads.inUse to runs, "it waits with nothing in hand")
        free.complete(Unit)
        assertEquals("read" to 2, answer.await() to runs)
        other.join()
    }

    @Test
    fun `reads of one customer that don't fit together all end, one after the other`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(wait = 200.milliseconds))
        val most = java.util.concurrent.atomic.AtomicLong()
        val read = List(6) {
            async(Dispatchers.Default) {
                reads.gather("a", most = reads.largestThread, tooLarge = ::tooLarge) { gathering ->
                    repeat(20) { delay(2); gathering.take(mib); most.accumulateAndGet(reads.inUse, ::maxOf) }
                    "read"
                }
            }
        }.awaitAll()
        assertEquals(List(6) { "read" }, read)
        assertTrue(most.get() <= reads.limits.clientBudgetBytes, "$most")
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `behind their own requests a customer waits longer than behind others', and a public reader doesn't`() = runBlocking<Unit> {
        val reads = reads(wait = 200)
        suspend fun CoroutineScope.behind(holder: String, reader: String): String {
            val held = CompletableDeferred<Unit>()
            val first = launch { reads.leased(holder) { reads.current()!!.hold(2 * page); held.complete(Unit); delay(500) } }
            held.await()
            val outcome = try { reads.leased(reader) { reads.current()!!.hold(page) }; "read" } catch (e: ConversationRefusedException) { e.serverMessage.name }
            first.join()
            return outcome
        }
        assertEquals("read", behind("a", "a"))
        assertEquals("SERVER_BUSY", behind(ConversationReads.PUBLIC_CLIENT, ConversationReads.PUBLIC_CLIENT))
        val full = launch { reads.leased("b") { reads.current()!!.hold(2 * page); delay(700) } }
        delay(50)
        assertEquals("SERVER_BUSY", behind("a", "c"), "the whole budget is others'")
        full.join()
    }

    @Test
    fun `a thread that is cancelled on its way to its turn leaves nothing held`() = runBlocking<Unit> {
        val reads = ConversationReads()
        val turn = launch {
            val self = coroutineContext.job
            reads.readThread("a", { self.cancel(); mib }) { "thread" }
            throw AssertionError("it was cancelled")
        }
        turn.join()
        assertTrue(turn.isCancelled)
        assertEquals(0L to 0L, reads.threadsInUse to reads.inUse)

        val (thread, hold) = reads.readThread("a", { mib }) { reads.current()!!.hold(page); "thread" }
        assertEquals("thread" to mib, thread to reads.threadsInUse)
        assertEquals(0L, reads.inUse, "what the read held is counted as the thread now")
        hold.close()
        assertEquals(0L, reads.threadsInUse)
    }

    @Test
    fun `a thread waiting for its place keeps what its read held`() = runBlocking<Unit> {
        val reads = ConversationReads()
        val running = List(2) { reads.holdThread("CU-$it", 18 * mib) }
        val waiting = async { reads.readThread("a", { 4 * mib }) { reads.current()!!.hold(4 * mib); "thread" } }
        delay(100)
        assertEquals(4 * mib to 36 * mib, reads.inUse to reads.threadsInUse)
        running.first().close()
        waiting.await().second.close()
        running.last().close()
        assertEquals(0L to 0L, reads.inUse to reads.threadsInUse)
    }

    @Test
    fun `two customers' long threads leave room for everyone's small ones`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(wait = 50.milliseconds))
        val holds = listOf(reads.holdThread("a", 24 * mib), reads.holdThread("b", 12 * mib))
        assertEquals(GeneralMessage.SERVER_BUSY, assertFailsWith<ConversationRefusedException> { reads.holdThread("b", 2 * mib) }.serverMessage)
        val small = List(12) { reads.holdThread("CU-$it", mib) }
        assertEquals(48 * mib, reads.threadsInUse)
        assertFailsWith<ConversationRefusedException> { reads.holdThread("CU-13", mib) }
        (holds + small).forEach { it.close() }
        assertEquals(0L, reads.threadsInUse)
    }

    @Test
    fun `two customers with many small threads leave room for a third`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(wait = 50.milliseconds))
        val holds = mutableListOf<AutoCloseable>()
        for (customer in listOf("a", "b")) repeat(24) {
            try { holds += reads.holdThread(customer, mib) } catch (e: ConversationRefusedException) { assertEquals(GeneralMessage.SERVER_BUSY, e.serverMessage) }
        }
        assertEquals(36 * mib, reads.threadsInUse, "all but the last quarter")
        assertEquals(36, holds.size)
        val third = reads.holdThread("c", mib / 2)
        val more = reads.holdThread("c", mib / 2)
        assertFailsWith<ConversationRefusedException>("the last quarter is for who holds little") { reads.holdThread("c", 1) }
        reads.holdThread("d", mib).close()
        (holds + third + more).forEach { it.close() }
        assertEquals(0L, reads.threadsInUse)
        List(24) { reads.holdThread("a", mib) }.forEach { it.close() }
    }

    @Test
    fun `an answer waits for its room, and is 503 when none comes`() = runBlocking<Unit> {
        val reads = ConversationReads(ConversationLimits(readHeapBytes = 40 * mib, budgetBytes = 60 * mib, clientBudgetBytes = 60 * mib, wait = 50.milliseconds))
        val free = CompletableDeferred<Unit>()
        val other = launch { reads.leased("b") { reads.current()!!.hold(50 * mib); free.await() } }
        while (reads.inUse == 0L) delay(5)
        assertEquals(1, reads.collect(1, mib), "a small one still fits")
        assertEquals(GeneralMessage.SERVER_BUSY, assertFailsWith<ConversationRefusedException> { reads.collect(1, 30 * mib) }.serverMessage)
        assertEquals(50 * mib, reads.inUse)
        free.complete(Unit)
        other.join()
        assertEquals(1, reads.collect(1, 30 * mib))
    }

    @Test
    fun `each refusal says what it is`() {
        val tooLarge = ConversationRefusedException.tooLarge()
        assertEquals(HttpStatusCode.PayloadTooLarge to ConversationMessage.CONVERSATION_TOO_LARGE, tooLarge.status to tooLarge.serverMessage)
        val full = ConversationRefusedException.full()
        assertEquals(HttpStatusCode.PayloadTooLarge to ConversationMessage.CONVERSATION_FULL, full.status to full.serverMessage)
        val turnFull = ConversationRefusedException.turnFull()
        assertEquals(HttpStatusCode.PayloadTooLarge to ConversationMessage.CONVERSATION_TURN_FULL, turnFull.status to turnFull.serverMessage)
        val forks = ConversationRefusedException.forkLimit(61)
        assertEquals(HttpStatusCode.TooManyRequests to mapOf("minutes" to "2"), forks.status to forks.params)
        assertEquals(61L, forks.retryAfterSeconds)
    }

    @Test
    fun `a conversation takes messages up to its maximum, 20,000 of them unless the server is told otherwise`() {
        assertTrue(ConversationLimits().takesAnother(null) && ConversationLimits().takesAnother(19_998))
        assertFalse(ConversationLimits().takesAnother(19_999), "the 20,000th has the number 19,999")
        assertEquals(listOf(true, false), listOf(1, 2).map { ConversationLimits(messages = 3).takesAnother(it) })
    }

    @Test
    fun `every limit is read from its variable`() {
        val set = mapOf(
            "CONVERSATION_READ_HEAP_BYTES" to "1", "CONVERSATION_READ_BUDGET_BYTES" to "2", "CONVERSATION_READ_CLIENT_BUDGET_BYTES" to "3",
            "CONVERSATION_THREAD_BUDGET_BYTES" to "4", "SYNC_PULL_PAGE_HEAP_BYTES" to "5", "CONVERSATION_READ_WAIT_MS" to "6",
            "CONVERSATION_MAX_MESSAGES" to "7", "SYNC_PULL_PAGE_READ_BYTES" to "8", "CONVERSATION_FORK_BYTES_PER_HOUR" to "9",
        )
        assertEquals(
            ConversationLimits(1, 2, 3, 4, 5, 6.milliseconds, 7, 8, 9),
            ServingConfig.fromEnv("production", set::get).conversations
        )
        assertEquals(ConversationLimits(), ServingConfig.fromEnv("production") { null }.conversations)
        assertEquals(ConversationLimits(), ServingConfig.fromEnv("production") { "-1" }.conversations)
    }
}
