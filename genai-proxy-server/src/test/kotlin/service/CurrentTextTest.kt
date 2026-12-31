package com.genflowly.service

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Assertions.assertTimeoutPreemptively
import org.junit.jupiter.api.function.Executable
import java.io.File
import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a search shows of an instruction or a part: a passage of its current text, whatever the index holds. */
class CurrentTextTest {
    private val now = CurrentText("Trip planner", "Ask for the dates first.\n\n- Book the train to Lisbon.\n- Never book flights.", "Travel", listOf("trains", "slow trips"))

    @Test
    fun `a chunk that still stands is shown from where it is, on one line`() {
        assertEquals("Ask for the dates first. - Book the train to Lisbon. - Never book flights.",
            now.passage("holiday", "Trip planner\n\nAsk for the dates first.\n\n- Book the train to Lisbon.", byWords = false))
        assertEquals("- Never book flights.", now.passage("holiday", "- Never book flights.", byWords = false))
        assertEquals("- Never book flights.", now.passage("holiday", "-  Never\u00a0book \t flights.", byWords = false))
    }

    @Test
    fun `a chunk with a sentence taken out since shows only what is left`() {
        val shown = now.passage("holiday", "The card number is on the fridge. Never book flights.", byWords = false)

        assertEquals("Never book flights.", shown)
        for (query in listOf("card number", "which FRIDGE?", "flights fridge")) {
            assertNull(now.passage(query, "The card number is on the fridge. Never book flights.", byWords = false), query)
        }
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
    fun `the words of a search mean the same here as in the unified index`() {
        val cases = Json.parseToJsonElement(File("../encoding-library/tests/fixtures/search_words.json").readText()).jsonObject.getValue("cases").jsonArray
        assertTrue(cases.size > 30)
        for (case in cases.map { it.jsonObject }) {
            fun text(field: String) = case[field]?.jsonPrimitive?.contentOrNull.orEmpty()
            val query = text("query")
            val tags = case["tags"]?.jsonArray.orEmpty().map { it.jsonPrimitive.content }
            val current = CurrentText(text("name"), text("text"), text("category"), tags)
            assertEquals(case.getValue("terms").jsonArray.map { it.jsonPrimitive.content }, IndexWords(query).terms, query)
            assertEquals(case.getValue("found").jsonPrimitive.boolean, current.passage(query, "x", byWords = true, IndexWords(query)) != null, "'$query' in '${text("text")}'")
        }
    }

    @Test
    fun `a text without a space, with marks without end or of a megabyte is read in time and never overflows the stack`() {
        val house = "the blue pot "
        val texts = mapOf(
            "latin" to "a".repeat(100_000), "base64" to "aB3x".repeat(25_000), "Chinese" to "列車予約".repeat(25_000), "Thai" to "สวัสดีครับ".repeat(10_000),
            "marks" to "a" + "\u0301\u0316".repeat(50_000), "identifier" to "a_".repeat(50_000), "sentences" to ".! ".repeat(35_000),
            "prose" to "Water the plants on Mondays and call load_user_map in src/app. ".repeat(16_000),
        )
        for ((name, long) in texts) assertTimeoutPreemptively(Duration.ofSeconds(5), Executable {
            assertTrue(CurrentText("n", house + long).passage("the blue pot", "x", byWords = true, IndexWords("the blue pot")) != null, name)
            assertNull(CurrentText("n", house + long).passage("fridge", "x", byWords = true, IndexWords("fridge")), name)
            assertTrue(IndexWords(long).terms.size <= 8, name)
            CurrentText("n", house + long).passage("fridge", long, byWords = false, IndexWords(long))
        }, name)
    }

    @Test
    fun `a chunk of the name and the labels alone shows the beginning, an old name's doesn't`() {
        assertEquals("Ask for the dates first. - Book the train to Lisbon. - Never book flights.", now.passage("holiday", "Trip planner\nTravel", byWords = false))
        assertNull(now.passage("holiday", "Old secret name", byWords = false))
        assertEquals("", CurrentText("Empty", "").passage("holiday", "Empty", byWords = false))
        assertNull(now.passage("holiday", " \n", byWords = false))
    }

    /** An item as it is stored, and its text as each index has it: written and checked by the library's and the Mac host's own tests. */
    private class Indexed(val name: String, val category: String?, val tags: List<String>, val text: String, val chunks: List<String>)

    private val indexed = Json.parseToJsonElement(File("../encoding-library/tests/fixtures/indexed_item_texts.json").readText())
        .jsonObject.getValue("cases").jsonArray.map { it.jsonObject }.map { case ->
            fun text(field: String) = case.getValue(field).jsonPrimitive.contentOrNull
            Indexed(text("name")!!, text("category"), case.getValue("tags").jsonArray.map { it.jsonPrimitive.content }, text("text")!!, listOf(text("library")!!, text("mac")!!))
        }

    @Test
    fun `an item that wasn't edited is always found, by the whole of its indexed text, by any part of it and by its words`() {
        assertTrue(indexed.size > 10)
        for (item in indexed) for (whole in item.chunks) {
            val current = CurrentText(item.name, item.text, item.category, item.tags)
            for (chunk in listOf(whole) + whole.split("\n\n") + whole.lines().filter { it.isNotBlank() }) {
                assertTrue(current.passage("zzz", chunk, byWords = false) != null, "'${item.name}': '$chunk'")
            }
            for (word in whole.split(Regex("""[\s\p{Z}]+""")).filter { it.length >= 2 }) {
                for (byWords in listOf(true, false)) assertTrue(current.passage(word, whole, byWords) != null, "'${item.name}': $word")
            }
        }
    }

    @Test
    fun `an item is still found by its text after its name, its category or its tags changed`() {
        for (item in indexed.filter { it.text.length < 40 && it.text != it.name && it.text.any(Char::isLetterOrDigit) && !it.text.endsWith(':') }) for (whole in item.chunks) {
            assertTrue(CurrentText(item.name, item.text, "Another category", item.tags).passage("zzz", whole, byWords = false) != null, whole)
            assertTrue(CurrentText(item.name, item.text, item.category, listOf("another")).passage("zzz", whole, byWords = false) != null, whole)
        }
        assertEquals("Be kind.", CurrentText("Hello", "Be kind.", "Work").passage("zzz", "An older name\nWork\n\nBe kind.", byWords = false))
        assertEquals("Be kind.", CurrentText("Greeting", "Be kind.", "Home").passage("zzz", "Greeting\nWork at the office\nold, tags", byWords = false))
    }

    @Test
    fun `a short line that other texts have too doesn't stand for the chunk`() {
        val text = CurrentText("n", "Rules:\nbe kind to everybody")

        for (old in listOf("the card number is on the fridge", "The card number is on the fridge.", "- the card number is on the fridge")) {
            assertNull(text.passage("fridge", "Rules:\n$old", byWords = false), old)
            assertNull(text.passage("fridge", "n\n\nRules:\n$old", byWords = false), old)
        }
        assertEquals("Rules: be kind to everybody", text.passage("fridge", "Rules:", byWords = false))
        assertNull(CurrentText("n", "规则：\n对人友善").passage("zzz", "规则：\n卡号写在厨房冰箱门上的便条里面", byWords = false))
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
