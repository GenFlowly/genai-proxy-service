package com.genflowly.service

import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.repository.ContextSnapshot
import com.genflowly.repository.MOST_GAPS
import com.genflowly.repository.TurnIds
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The pin rule (§1d): the whole thread while it fits summarizeAt · B, else
 * the latest turns behind the oldest snapshot at least C turns back whose
 * later turns fit. The walk stops at the pin, a missing snapshot gives way
 * to an older one, and a branch only ever sees its own snapshots.
 */
class ContextWindowBuilderTest {

    private val conversation = "conv-1"
    private val messages = mutableMapOf<String, Message>()
    private val snapshots = mutableMapOf<String, ContextSnapshot>()
    private var messageReads = 0
    private var gapReads = 0

    private val builder = ContextWindowBuilder(
        loadMessage = { id -> messageReads++; messages[id] },
        loadSnapshot = { id -> snapshots[id] },
        loadBefore = { child -> gapReads++; messages.values.filter { it.sequence!! < child.sequence!! }.maxByOrNull { it.sequence!! } },
    )

    private fun message(
        id: String, role: String, previous: String?, chars: Int = 400, snapshot: Boolean = false, forkedFrom: String? = null,
        calls: String? = null, results: String? = null,
    ) =
        Message(
            messageId = id, conversationId = conversation, text = "x".repeat(chars), client = "REACT_APP", role = role,
            customerId = "cust-1", systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "m")),
            previousMessageId = previous, contextSnapshot = snapshot, forkedFromMessageId = forkedFrom, sequence = messages.size,
            toolCallsJson = calls, toolResultsJson = results,
        ).also { messages[id] = it }

    /** Turns 1..[count] on one branch (u1, a1, u2, a2, …), each about 200 tokens; snapshots at [snapshotTurns]. */
    private fun branch(count: Int, snapshotTurns: Set<Int> = emptySet(), prefix: String = "", from: String? = null): String {
        var previous = from
        for (t in 1..count) {
            message("${prefix}u$t", "user", previous)
            message("${prefix}a$t", "assistant", "${prefix}u$t", snapshot = t in snapshotTurns)
            previous = "${prefix}a$t"
            if (t in snapshotTurns) snapshots["${prefix}a$t"] = snapshotAt(t, prefix)
        }
        return previous!!
    }

    private fun snapshotAt(t: Int, prefix: String = "") = ContextSnapshot(
        conversationId = conversation, customerId = "cust-1", replyId = "${prefix}a$t", userMessageId = "${prefix}u$t",
        turn = t, basedOn = null, foldsFromTurn = 1, rebuiltAtTurn = t, foldsSinceRebuild = 0,
        turns = (1..t).associateWith { TurnIds("${prefix}u$it", "${prefix}a$it") }, authors = setOf("cust-1"),
        doc = SnapshotDoc(goal = "goal at $t", timeline = (1..t).map { SnapshotTimelineLine(it, null, "turn $it") }),
        tokensEstimate = 100,
    )

    private fun current(previous: String?) = message("now", "user", previous, chars = 40)

    /** For a model that reads no more of a thread than B, unless [largest] says how much. */
    private suspend fun ContextWindowBuilder.build(previous: String?, current: Message?, settings: ContextSettings, budget: Int?, largest: Int? = budget) =
        build(previous, current, settings, ThreadRoom(budget, largest))

    private val c3 = ContextSettings(turnsPerSnapshot = 3, summarizeAtPercent = 50)

    @Test
    fun `a thread that fits is sent whole, with nothing pinned`() = runTest {
        val last = branch(6, snapshotTurns = setOf(3))
        val window = builder.build(last, current(last), c3, budget = 100_000)
        assertNull(window.pinned)
        assertNull(window.block)
        assertEquals(13, window.messages.size)
        assertEquals(6, window.lastTurn)
        assertEquals(3, window.turnsSinceSnapshot)
    }

    @Test
    fun `without a known window nothing is pinned`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val window = builder.build(last, current(last), c3, budget = null)
        assertNull(window.pinned)
        assertEquals(25, window.messages.size)
    }

    @Test
    fun `turned off, nothing is pinned, and a thread too long for the model leaves out its oldest turns`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val off = c3.copy(enabled = false)
        val whole = builder.build(last, current(last), off, budget = 100_000)
        assertNull(whole.pinned)
        assertEquals(25 to 12, whole.messages.size to whole.lastTurn)

        // 216 tokens a turn: four fit, and the half of another.
        messageReads = 0
        val window = builder.build(last, current(last), off, budget = 1_000)
        assertNull(window.pinned)
        assertEquals((9..12).flatMap { listOf("u$it", "a$it") } + "now", window.messages.map { it.messageId })
        assertNull(window.lastTurn, "how many are left out isn't counted")
        assertEquals(10, messageReads, "nor are they read")
        assertEquals(listOf("a9", "a10", "a11", "a12"), window.payload("conv-1")!!.exclude_message_ids.sortedBy { it.drop(1).toInt() }, "so searching the chat still finds the others")
    }

    @Test
    fun `without a snapshot a thread too long for the model leaves out its oldest turns, and one is made`() = runTest {
        val last = branch(12)
        val window = builder.build(last, current(last), c3, budget = 1_000)
        assertEquals("u9", window.messages.first().messageId)
        assertTrue(window.turnsSinceSnapshot >= 3, "due after ${window.turnsSinceSnapshot}")
    }

    @Test
    fun `a thread that fits what the model reads is sent whole, however little is left for the reply`() = runTest {
        // 12 turns of 216 tokens and 18 for the message itself.
        val last = branch(12)
        for (settings in listOf(c3, c3.copy(enabled = false))) {
            val window = builder.build(last, current(last), settings, budget = 1_000, largest = 2_610)
            assertEquals(25 to 12, window.messages.size to window.lastTurn)
            assertNull(window.block)
            assertEquals(window.messages, window.texts())
            val longer = builder.build(last, current(last), settings, budget = 1_000, largest = 2_609)
            assertEquals("u9", longer.messages.first().messageId, "then there is room for the reply")
        }
    }

    @Test
    fun `a thread that is cut says that older turns are missing, in the same words every time`() = runTest {
        val last = branch(12)
        val window = builder.build(last, current(last), c3, budget = 1_000)
        val said = window.history().map { it.content }
        assertTrue(said.first().startsWith("<earlier_turns_missing>\nOlder turns of this conversation are not here"), said.first())
        assertTrue("search_knowledge_base(scope=\"this_conversation\")" in said.first())
        assertTrue(said.first().endsWith("</earlier_turns_missing>\n\n" + "x".repeat(400)))
        assertTrue(said.drop(1).none { "missing" in it })
        assertEquals(LeftOutNote.TEXT + "\n\n" + "x".repeat(400), window.texts().first().text)
        assertEquals(window.messages.drop(1), window.texts().drop(1))
        assertEquals("x".repeat(400), window.messages.first().text, "what is stored stays as it is")

        message("u13", "user", last)
        message("a13", "assistant", "u13")
        assertEquals(window.block, builder.build("a13", current("a13"), c3, budget = 1_000).block)
    }

    @Test
    fun `where nothing but the message itself fits, it carries the note`() = runTest {
        val last = branch(12)
        val window = builder.build(last, current(last), c3, budget = 100)
        assertEquals(listOf("now"), window.messages.map { it.messageId })
        assertTrue(window.history().single().content.startsWith("<earlier_turns_missing>"))
    }

    @Test
    fun `a thread that is cut begins at the same prompt for many turns`() = runTest {
        var previous: String? = null
        val starts = mutableListOf<Int>()
        for (t in 1..100) {
            message("u$t", "user", previous)
            message("a$t", "assistant", "u$t")
            previous = "a$t"
            val window = builder.build(previous, message("now", "user", previous, chars = 40).also { messages.remove("now") }, c3.copy(enabled = false), budget = 8_000)
            starts += window.messages.first().messageId.drop(1).toInt()
            assertEquals("user", window.messages.first().role)
            // 37 turns fit; no more than a quarter of them is given up to stay in one place.
            assertTrue(t - starts.last() + 1 >= minOf(t, 27), "$t turns, from ${starts.last()} on")
        }
        assertEquals(starts.sorted(), starts, "it never goes back")
        val moves = starts.zipWithNext().count { (a, b) -> a != b }
        assertTrue(moves in 5..13, "moved $moves times in 63 turns: $starts")
    }

    @Test
    fun `tool results are never sent without the calls they answer`() = runTest {
        val before = branch(5)
        message("ask", "user", before)
        message("call-1", "assistant", "ask", calls = "[1]")
        message("result-1", "user", "call-1", chars = 4_000, results = "[1]")
        message("call-2", "assistant", "result-1", calls = "[2]")
        val now = message("now", "user", "call-2", results = "[2]")
        // Fits two messages, and the turn has five.
        val window = builder.build("call-2", now, c3.copy(enabled = false), budget = 300)
        assertEquals(listOf("ask", "call-1", "result-1", "call-2", "now"), window.messages.map { it.messageId })

        // A cut that would fall between a call and its results goes to the next whole turn.
        message("done", "assistant", "call-2")
        val later = builder.build("done", current("done"), c3.copy(enabled = false), budget = 1_000)
        assertEquals(listOf("now"), later.messages.map { it.messageId })
    }

    @Test
    fun `a thread ends where there is no room to hold it, whole turns only`() = runTest {
        val last = branch(12)
        fun roomFor(count: Int): ContextWindowBuilder {
            var held = 0
            return ContextWindowBuilder({ messages[it] }, hasRoom = { ++held <= count })
        }
        val window = roomFor(7).build(last, current(last), c3, budget = null)
        assertEquals(listOf("u10", "a10", "u11", "a11", "u12", "a12", "now"), window.messages.map { it.messageId })
        assertEquals(listOf("now"), roomFor(1).build(last, current(last), c3, budget = null).messages.map { it.messageId })
        assertEquals(listOf("u12", "a12"), roomFor(3).build(last, null, c3, budget = null).messages.map { it.messageId }, "a thread that no message was written for yet")
        val refused = kotlin.test.assertFailsWith<ConversationRefusedException> {
            roomFor(0).build(last, message("now", "user", last, results = "[1]"), c3, budget = null)
        }
        assertEquals(ConversationMessage.CONVERSATION_TOO_LARGE, refused.serverMessage)
    }

    @Test
    fun `the pin is the oldest snapshot at least C turns back whose later turns fit`() = runTest {
        // ~210 tokens a turn; 50% of 3,000 is 1,500: about 7 turns fit.
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val window = builder.build(last, current(last), c3, budget = 3_000)
        assertEquals(6, window.pinned?.turn)
        assertEquals(12, window.lastTurn)
        assertEquals("u7", window.messages.first().messageId)
        assertEquals("now", window.messages.last().messageId)
        assertTrue(window.history().first().content.startsWith("<conversation_snapshot turns=\"1–6\">"))
        assertTrue(window.history().first().content.endsWith("x".repeat(400)))
        assertEquals((1..12).toSet(), window.turnIds().keys)
        assertEquals(TurnIds("u7", "a7"), window.turnIds()[7])
    }

    @Test
    fun `the walk stops at the pin, so reads are bounded by the window`() = runTest {
        val last = branch(60, snapshotTurns = (3..57 step 3).toSet())
        messageReads = 0
        val window = builder.build(last, current(last), c3, budget = 3_000)
        assertEquals(54, window.pinned?.turn)
        assertTrue(messageReads <= 2 * (60 - 54) + 4, "read $messageReads messages")
    }

    @Test
    fun `a snapshot fewer than C turns back is never pinned`() = runTest {
        val last = branch(9, snapshotTurns = setOf(8))
        val window = builder.build(last, current(last), c3, budget = 2_200)
        assertNull(window.pinned)
        assertEquals(19, window.messages.size)
    }

    @Test
    fun `the pin only moves forward, and at most once every C turns`() = runTest {
        var previous: String? = null
        val pins = mutableListOf<Int?>()
        for (t in 1..30) {
            message("u$t", "user", previous)
            message("a$t", "assistant", "u$t", snapshot = t % 3 == 0)
            if (t % 3 == 0) snapshots["a$t"] = snapshotAt(t)
            previous = "a$t"
            pins.add(builder.build(previous, current(previous), c3, budget = 3_000).pinned?.turn)
        }
        val pinned = pins.filterNotNull()
        assertEquals(pinned.sorted(), pinned, "monotone: $pins")
        val changes = pins.zipWithNext().withIndex().filter { (_, pair) -> pair.first != pair.second }.map { it.index }
        changes.zipWithNext().forEach { (a, b) -> assertTrue(b - a >= 3, "changed at $a and $b: $pins") }
    }

    @Test
    fun `the same pin renders the same bytes turn after turn`() = runTest {
        val last = branch(10, snapshotTurns = setOf(3, 6, 9))
        val first = builder.build(last, current(last), c3, budget = 3_000)
        message("u11", "user", last)
        message("a11", "assistant", "u11")
        val next = builder.build("a11", current("a11"), c3, budget = 3_000)
        assertEquals(6, next.pinned?.turn)
        assertEquals(first.pinned?.turn, next.pinned?.turn)
        assertEquals(first.block, next.block)
    }

    @Test
    fun `a missing snapshot gives way to the next older one`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        snapshots.remove("a6")
        val window = builder.build(last, current(last), c3, budget = 3_000)
        assertEquals(3, window.pinned?.turn)
        assertEquals("u4", window.messages.first().messageId)
    }

    @Test
    fun `when no candidate fits, the newest one is pinned`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val window = builder.build(last, current(last), c3, budget = 700)
        assertEquals(9, window.pinned?.turn)
        assertEquals("u10", window.messages.first().messageId)
        assertEquals(emptyList(), window.leftOut)
    }

    @Test
    fun `the turns after the snapshot all go out while the model takes them`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val window = builder.build(last, current(last), c3, budget = 600, largest = 1_200)
        assertEquals(9, window.pinned?.turn)
        assertEquals("u10", window.messages.first().messageId)
        assertEquals(emptyList(), window.leftOut)
        assertTrue("Turns 10 onward follow verbatim" in window.block!!, window.block)
    }

    @Test
    fun `the turns after the snapshot that the model has no room for are left out, and still named`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val window = builder.build(last, current(last), c3, budget = 600)
        assertEquals(9, window.pinned?.turn)
        assertEquals(listOf("u11", "a11", "u12", "a12", "now"), window.messages.map { it.messageId })
        assertEquals(listOf("u10", "a10"), window.leftOut.map { it.messageId })
        assertEquals(12, window.lastTurn)
        assertEquals("a10" to "a11", window.turnIds().let { it[10]?.reply to it[11]?.reply }, "so the model can still read turn 10")
        assertTrue("a10" !in window.excludedMessageIds() && "a11" in window.excludedMessageIds(), "and a search finds it")
        assertTrue("Turns 11 onward follow verbatim; turns 10–10 are not here" in window.block!!, window.block)
        // One turn alone is too much for it.
        assertEquals(listOf("now"), builder.build(last, current(last), c3, budget = 100).messages.map { it.messageId })
    }

    @Test
    fun `a thread too long for the model is not read through for a snapshot it doesn't have`() = runTest {
        val last = branch(40, snapshotTurns = setOf(3))
        messageReads = 0
        val window = builder.build(last, current(last), c3, budget = 600)
        assertNull(window.pinned)
        assertEquals(listOf("u39", "a39", "u40", "a40", "now"), window.messages.map { it.messageId })
        assertEquals(17, messageReads, "nine turns, three times what lies between two snapshots")
    }

    @Test
    fun `a branch never pins another branch's snapshot`() = runTest {
        val trunk = branch(4)
        // Branch A continues from turn 4 with snapshots; branch B, from the same reply, has none.
        branch(8, snapshotTurns = setOf(3, 6), prefix = "A", from = trunk)
        val b = branch(8, prefix = "B", from = trunk)
        val window = builder.build(b, current(b), c3, budget = 3_000)
        assertNull(window.pinned)
        assertTrue(window.messages.none { it.messageId.startsWith("A") })
        assertEquals(12, window.turnsSinceSnapshot)
    }

    @Test
    fun `turns since the newest snapshot count back from the reply`() = runTest {
        val last = branch(10, snapshotTurns = setOf(6))
        val window = builder.build(last, current(last), c3, budget = 100_000)
        assertEquals(4, window.turnsSinceSnapshot)
        val none = branch(5, prefix = "N")
        assertEquals(5, builder.build(none, current(none), c3, budget = 100_000).turnsSinceSnapshot)
    }

    @Test
    fun `the verbatim replies and their fork sources are left out of knowledge search`() = runTest {
        message("u1", "user", null)
        message("a1", "assistant", "u1", forkedFrom = "orig-a1")
        val window = builder.build("a1", current("a1"), c3, budget = 100_000)
        assertEquals(listOf("a1", "orig-a1"), window.excludedMessageIds())
        val payload = window.payload(conversation)!!
        assertEquals(listOf("a1", "orig-a1"), payload.exclude_message_ids)
        assertEquals(emptyMap(), payload.turns)
        assertNull(payload.pinned_turn)
    }

    @Test
    fun `where a message of the branch isn't stored, the thread goes on from the newest one before it`() = runTest {
        branch(2)
        branch(3, prefix = "B", from = "a reply that couldn't be saved")
        val all = listOf("u1", "a1", "u2", "a2", "Bu1", "Ba1", "Bu2", "Ba2", "Bu3", "Ba3", "now")
        val whole = builder.build("Ba3", current("Ba3"), c3, budget = 100_000)
        assertEquals(all, whole.messages.map { it.messageId })
        assertEquals(5, whole.lastTurn)
        assertEquals(1, gapReads)

        // The message itself names one that isn't stored: a prompt that is answered again.
        val again = builder.build("not stored", current("not stored"), c3, budget = 100_000)
        assertEquals(all, again.messages.map { it.messageId })
        // It can't tell what is before it when it has nothing to go by.
        messages.clear()
        assertEquals(listOf("now"), builder.build("not stored", current("not stored"), c3, budget = 100_000).messages.map { it.messageId })
        assertEquals(emptyList(), builder.build("not stored", null, c3, budget = 100_000).messages)
    }

    @Test
    fun `a snapshot before a reply that wasn't saved is pinned after it too`() = runTest {
        branch(4, snapshotTurns = setOf(3))
        val last = branch(9, prefix = "B", from = "not stored")
        val window = builder.build(last, current(last), c3, budget = 3_000)
        assertEquals("a3", window.pinned?.replyId)
        assertEquals(13, window.lastTurn)
        assertEquals(listOf("u4", "a4", "Bu1"), (window.leftOut + window.messages).map { it.messageId }.take(3))
    }

    @Test
    fun `a chat whose messages name none that is stored is not looked through for each of them`() = runTest {
        repeat(40) { message("m$it", if (it % 2 == 0) "user" else "assistant", "gone $it") }
        val window = builder.build("gone", current("gone"), c3, budget = 100_000)
        assertEquals(MOST_GAPS to MOST_GAPS + 1, gapReads to window.messages.size)
        // Messages that name each other end the walk as they did.
        message("r1", "user", "r2")
        message("r2", "assistant", "r1")
        assertEquals(listOf("r1", "r2", "now"), builder.build("r2", current("r2"), c3, budget = 100_000).messages.map { it.messageId })
    }

    @Test
    fun `a first message has nothing to tell the retrieval server`() = runTest {
        val window = builder.build(null, current(null), c3, budget = 100)
        assertEquals(listOf("now"), window.messages.map { it.messageId })
        assertNull(window.payload(conversation))
    }
}
