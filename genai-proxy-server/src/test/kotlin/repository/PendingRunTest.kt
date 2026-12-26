package com.genflowly.repository

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * A pending run records whose turn started it, so the reattach stream can
 * tell its author from whoever wrote in the conversation since. An entry
 * written before that was recorded still decodes, and counts as the owner's:
 * only the owner's turns were kept as pending runs.
 */
class PendingRunTest {
    @Test
    fun `a run's author survives the round trip through the pending set`() {
        val run = PendingRun("a1", "run_1", "OPENAI", "gpt-5", author = "CU-OWNER")
        assertEquals(run, PendingRun.decode(run.encode()))
        assertEquals("CU-OWNER", PendingRun.decode(run.encode())!!.authorOr("CU-OTHER"))
    }

    @Test
    fun `an entry from before the author was recorded counts as the owner's`() {
        val legacy = PendingRun.decode(listOf("a1", "run_1", "OPENAI", "gpt-5").joinToString("\u001F"))!!
        assertNull(legacy.author)
        assertEquals("CU-OWNER", legacy.authorOr("CU-OWNER"))
        assertNull(PendingRun.decode("a1\u001Frun_1"))
    }
}
