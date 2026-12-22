package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.repository.ContextSnapshot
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

    private val builder = ContextWindowBuilder(
        loadMessage = { id -> messageReads++; messages[id] },
        loadSnapshot = { id -> snapshots[id] },
    )

    private fun message(id: String, role: String, previous: String?, chars: Int = 400, snapshot: Boolean = false, forkedFrom: String? = null) =
        Message(
            messageId = id, conversationId = conversation, text = "x".repeat(chars), client = "REACT_APP", role = role,
            customerId = "cust-1", systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "m")),
            previousMessageId = previous, contextSnapshot = snapshot, forkedFromMessageId = forkedFrom,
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
    fun `turned off, nothing is pinned however long the thread`() = runTest {
        val last = branch(12, snapshotTurns = setOf(3, 6, 9))
        val window = builder.build(last, current(last), c3.copy(enabled = false), budget = 1_000)
        assertNull(window.pinned)
        assertEquals(25, window.messages.size)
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
        val window = builder.build(last, current(last), c3, budget = 1_000)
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
        val window = builder.build(last, current(last), c3, budget = 600)
        assertEquals(9, window.pinned?.turn)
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
    fun `a first message has nothing to tell the retrieval server`() = runTest {
        val window = builder.build(null, current(null), c3, budget = 100)
        assertEquals(listOf("now"), window.messages.map { it.messageId })
        assertNull(window.payload(conversation))
    }
}
