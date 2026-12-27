package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A stored log rewritten one element at a time says what rewriting all of it at once says (UA-799). */
class StoredJsonTest {

    private fun parse(text: String): JsonElement = Json.parseToJsonElement(text)
    private fun unchanged(text: String): String? = StoredJson.rewritten(text) { it }

    @Test
    fun `every recorded log and source list comes out as if it were parsed whole`() {
        val rewrites = mapOf<String, (JsonElement) -> JsonElement>(
            "as its author reads it" to StoredTextScrub::activity,
            "as anyone else reads it" to { MemoryRedaction.redactActivity(StoredTextScrub.activity(it)) },
            "its sources to anyone else" to SourceRedaction::redactSources,
        )
        val texts = ActivityFixtures.all.flatMap { listOfNotNull(it.activityJson, it.webSourcesJson) }
        assertTrue(texts.size > 25)
        for ((name, through) in rewrites) for (text in texts) assertEquals(through(parse(text)).toString(), StoredJson.rewritten(text, through), name)
    }

    @Test
    fun `brackets, commas and quotes inside strings are text`() {
        for (text in listOf(
            """["a,b","[c","d]","{\"e\":[1,2]}","\\",",","\\\""]""", """[{"a":["b",{"c":"}]"}]},[[],[1,[2]]],null,true,-1.5e3,"é — \u0001 😀"]""", "[]", "[1]",
        )) assertEquals(parse(text).toString(), unchanged(text), text)
        assertEquals("""[1,{"a":[2,3]}]""", unchanged(" [ 1 ,\n\t{ \"a\" : [ 2 , 3 ] } ] \n"))
        assertEquals("[]", unchanged("[ ]"))
    }

    @Test
    fun `a document that isn't a list is rewritten whole`() {
        assertEquals("""{"error":"x","code":"TURN_AUTH"}""", StoredJson.rewritten("""{"error":"x","code":"TURN_AUTH","detail":"y"}""", StoredTextScrub::error))
        assertEquals("null", unchanged("null"))
    }

    @Test
    fun `text that isn't one JSON document is null, wherever it breaks`() {
        for (text in listOf("", " ", "[", "]", "[1", "[1}", "[1] x", "[1][2]", "[1,]", "[,1]", "[1 2]", "[{\"a\"]", "[\"a]", "{\"a\":1", "not json at all"))
            assertNull(unchanged(text), "<$text>")
    }

    @Test
    fun `an element is seen alone, and one that is dropped leaves no gap`() {
        val seen = mutableListOf<Int>()
        val odd = StoredJson.rewritten("[1,2,3,4,5]") { list ->
            seen.add((list as JsonArray).size)
            JsonArray(list.filter { (it as JsonPrimitive).content.toInt() % 2 == 1 })
        }
        assertEquals("[1,3,5]", odd)
        assertEquals(List(5) { 1 }, seen.toList())
        assertEquals("[]", StoredJson.rewritten("[1,2]") { JsonArray(emptyList()) })
    }

    @Test
    fun `an element too large or too deep to parse is left out, and the rest stays`() {
        val dense = "[" + "0,".repeat(60_000) + "0]"
        assertEquals("""[1,{"a":2}]""", unchanged("""[1,$dense,{"a":2}]"""))
        assertNull(unchanged("""{"a":$dense}"""), "a document that isn't a list has nothing else to show")
        val deep = "[".repeat(20_000) + "]".repeat(20_000)
        assertEquals("[1,2]", unchanged("[1,$deep,2]"))
        val long = "\"" + "a, [b] ".repeat(100_000) + "\""
        assertEquals("[$long]", unchanged("[$long]"), "a long text is no objects")
    }

    @Test
    fun `an answer carries the text as it is, and a null as null`() {
        val text = """[{"a":"\u0001 — \"b\""},1.10,"\\/"]"""
        val answer = JsonObject(mapOf("log" to StoredJson.verbatim(text), "none" to StoredJson.verbatim("null")))
        assertEquals("""{"log":$text,"none":null}""", Json.encodeToString(answer))
        assertFailsWith<Exception> { parse("""{"log":}""") }
    }
}
