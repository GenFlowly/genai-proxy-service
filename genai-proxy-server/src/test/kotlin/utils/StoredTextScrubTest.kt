package com.genflowly.utils

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Stored replies read back (UA-514): a vendor error's detail goes, key-shaped
 * tokens in the error fields are masked, and everything else (web sources'
 * URLs and favicons, which can look key-shaped) is left alone.
 */
class StoredTextScrubTest {

    // Joined at run time: no key-shaped literal in the source.
    private val key = "sk-" + "proj-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"
    private val favicon = "https://t0.gstatic.com/faviconV2?url=" + "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiJ4eXoxMjM0NTY3OCJ9.c2lnbmF0dXJlMTIzNDU2"
    private val sourceUrl = "https://example.com/blog/sk-" + "learn-tokenizers-in-depth-part-two"

    private fun parse(text: String) = Json.parseToJsonElement(text)

    @Test
    fun `a vendor error loses its detail and its message is masked`() {
        val stored = parse("""{"error":"Rate limit on $key","code":"TURN_RATE_LIMIT","params":{"vendor":"openai"},"detail":"Limit 50000, Used 46000 on $key"}""")
        val read = StoredTextScrub.error(stored).jsonObject
        assertNull(read["detail"])
        assertFalse(key in read.toString(), read.toString())
        assertEquals("openai", read["params"]!!.jsonObject["vendor"]!!.jsonPrimitive.content)
        assertEquals("TURN_RATE_LIMIT", read["code"]!!.jsonPrimitive.content)
    }

    @Test
    fun `another error keeps its detail with key-shaped tokens masked`() {
        val read = StoredTextScrub.error(parse("""{"error":"Tool failed","code":"TOOL_FAILED","detail":"401 for $key"}""")).jsonObject
        val detail = read["detail"]!!.jsonPrimitive.content
        assertTrue(detail.startsWith("401 for "), detail)
        assertFalse(key in detail, detail)
    }

    @Test
    fun `an activity log's error fields are masked at any depth, and its sources are left alone`() {
        val stored = parse(
            """[
              {"type":"turn.error","error_code":"TURN_AUTH","error_detail":"Incorrect API key $key"},
              {"type":"step.end","error":"AuthenticationError: $key",
               "calls":[{"sources":[{"url":"$sourceUrl","favicon":"$favicon"}],
                         "details":{"subagent_trace":[{"error":"x-api-key: $key"}]}}]}
            ]"""
        )
        val read = StoredTextScrub.activity(stored).jsonArray
        assertNull(read[0].jsonObject["error_detail"])
        val step = read[1].jsonObject
        assertFalse(key in step.toString(), step.toString())
        val source = step["calls"]!!.jsonArray[0].jsonObject["sources"]!!.jsonArray[0].jsonObject
        assertEquals(sourceUrl, source["url"]!!.jsonPrimitive.content)
        assertEquals(favicon, source["favicon"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a stored document is scrubbed as text, and text that isn't JSON is masked`() {
        val scrubbed = StoredTextScrub.json("""{"error":"bad $key","code":"TURN_AUTH","detail":"x"}""", ::parse, StoredTextScrub::error)
        val read = parse(scrubbed) as JsonObject
        assertNull(read["detail"])
        assertFalse(key in scrubbed)
        assertFalse(key in StoredTextScrub.json("not json $key", ::parse, StoredTextScrub::activity))
        assertEquals("""{"error":"fine","code":"X"}""", StoredTextScrub.json("""{"error":"fine","code":"X"}""", ::parse, StoredTextScrub::error))
    }
}
