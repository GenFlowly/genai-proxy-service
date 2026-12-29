package com.genflowly.service

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a search shows of an instruction or a part: a passage of its current text, whatever the index holds. */
class CurrentTextTest {
    private val now = CurrentText("Trip planner", "Ask for the dates first.\n\n- Book the train to Lisbon.\n- Never book flights.", listOf("Travel", "trains"))

    @Test
    fun `a chunk that still stands is shown from where it is, on one line`() {
        assertEquals("Ask for the dates first. - Book the train to Lisbon. - Never book flights.",
            now.passage("holiday", "Trip planner\nAsk for the dates first.\n\n- Book the train to Lisbon.", byWords = false))
        assertEquals("- Never book flights.", now.passage("holiday", "- Never book flights.", byWords = false))
        assertEquals("- Never book flights.", now.passage("holiday", "-  Never\u00a0book \t flights.", byWords = false))
    }

    @Test
    fun `a chunk with a sentence taken out since shows only what is left`() {
        val shown = now.passage("holiday", "The card number is on the fridge. Never book flights.", byWords = false)

        assertEquals("Never book flights.", shown)
    }

    @Test
    fun `a chunk nothing is left of is no passage, unless the query's words are here now`() {
        val old = "The card number is on the fridge."
        assertNull(now.passage("card number", old, byWords = false))
        assertNull(now.passage("card number", old, byWords = true))
        assertEquals("Ask for the dates first. - Book the train to Lisbon. - Never book flights.", now.passage("LISBON train", old, byWords = false))
    }

    @Test
    fun `a hit by words needs every one of them now, in the name, a label or the text`() {
        assertTrue(now.passage("planner lisbon", "x", byWords = true) != null)
        assertTrue(now.passage("travel", "x", byWords = true) != null)
        assertNull(now.passage("lisbon fridge", "Ask for the dates first.", byWords = true))
        assertNull(now.passage("", "x", byWords = true))
        assertNull(now.passage("a", "x", byWords = true))
    }

    @Test
    fun `a chunk of the name and the labels alone shows the beginning, an old name's doesn't`() {
        assertEquals("Ask for the dates first. - Book the train to Lisbon. - Never book flights.", now.passage("holiday", "Trip planner\nTravel", byWords = false))
        assertNull(now.passage("holiday", "Old secret name", byWords = false))
        assertEquals("", CurrentText("Empty", "").passage("holiday", "Empty", byWords = false))
        assertNull(now.passage("holiday", " \n", byWords = false))
    }

    @Test
    fun `a short line that other texts have too doesn't stand for the chunk`() {
        val text = CurrentText("n", "Rules:\nbe kind to everybody")

        assertNull(text.passage("fridge", "Rules:\nthe card number is on the fridge", byWords = false))
        assertEquals("Rules: be kind to everybody", text.passage("fridge", "Rules:", byWords = false))
    }

    @Test
    fun `a long text is shown around the words, as long as a chunk at most, no character cut in two`() {
        val text = CurrentText("n", "word ".repeat(1_000) + "needle " + "tail ".repeat(1_000))
        val shown = text.passage("needle", "x", byWords = true)!!

        assertTrue(shown.indexOf("needle") in 1..60 && shown.startsWith("word "), shown.take(100))
        assertEquals(2_000, shown.length)
        assertEquals(1_999, CurrentText("n", "a" + "\uD83D\uDE00".repeat(1_500)).passage("n", "n", byWords = false)!!.length)
    }
}
