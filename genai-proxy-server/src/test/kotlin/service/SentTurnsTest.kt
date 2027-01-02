package com.genflowly.service

import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest

/** A request sent again is the turn it was the first time, and only that (UA-855). */
class SentTurnsTest {

    private fun turn(customer: String = "CU-ada", id: String? = "g1", request: String = "{}") = SentTurn.of(customer, id, request)

    @Test
    fun `the same request has the same ids, and another customer, id or request has others`() {
        val first = turn()!!
        fun ids(t: SentTurn) = listOf(t.conversationId, t.promptId, t.runId, t.replyId(0), t.replyId(1), t.engineRunId("CU-ada"))
        assertEquals(ids(first), ids(turn()!!))
        assertEquals(ids(first).size, ids(first).toSet().size)
        for (other in listOf(turn(customer = "CU-bob"), turn(id = "g2"), turn(request = "{ }"))) {
            assertNotEquals(first, other)
            assertTrue(ids(first).intersect(ids(other!!).toSet()).isEmpty())
        }
        assertNotEquals(SentTurn.of("CU-a", "b", "c"), SentTurn.of("CU-ab", "", "c"))
    }

    @Test
    fun `without an id a request is never a repeat`() {
        assertNull(turn(id = null))
        assertNull(turn(id = " "))
    }

    @Test
    fun `a run's id is one that the engine takes, and names the customer only for the engine's own`() {
        assertTrue(Regex("run_[0-9a-f]{32}").matches(turn()!!.runId))
        assertTrue(EngineRuns.belongsTo(turn()!!.engineRunId("CU-ada"), "CU-ada"))
    }

    @Test
    fun `requests at the same time start one turn`() = runTest {
        val turns = SentTurns<Int>()
        val starts = AtomicInteger()
        val got = List(5) { async { turns.once(turn()!!) { delay(50); starts.incrementAndGet() } } }.awaitAll()
        assertEquals(1, starts.get())
        assertEquals(listOf(1), got.map { it.first }.distinct())
        assertEquals(1, got.count { !it.second })
    }

    @Test
    fun `a turn that couldn't start is started by the next request`() = runTest {
        val turns = SentTurns<Int>()
        assertFailsWith<IllegalStateException> { turns.once(turn()!!) { error("busy") } }
        assertEquals(7 to false, turns.once(turn()!!) { 7 })
        assertEquals(7 to true, turns.once(turn()!!) { 8 })
    }
}
