package com.genflowly.utils

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** Caches of whole texts are bounded by what they weigh, not by how many they hold (UA-804). */
class TextCacheTest {

    private val cache = TextCache<String>(capacityBytes = 160) { it.length.toLong() }

    @Test
    fun `it holds no more than its bytes, the least recently used going first`() {
        repeat(40) { cache["k$it"] = "x".repeat(10) }
        assertEquals(160L to 16, cache.bytes to cache.size)
        assertNull(cache["k23"])

        cache["k24"]
        cache["new"] = "y".repeat(10)

        assertEquals("x".repeat(10), cache["k24"], "just read, so it stays")
        assertNull(cache["k25"])
        assertEquals(160L, cache.bytes)
    }

    @Test
    fun `a text past a sixteenth of it isn't kept, and pushes nothing out`() {
        cache["small"] = "x".repeat(10)

        cache["large"] = "y".repeat(11)

        assertNull(cache["large"])
        assertEquals("x".repeat(10), cache["small"])
        cache["small"] = "y".repeat(11)
        assertNull(cache["small"], "nor does the value it replaces")
        assertEquals(0L to 0, cache.bytes to cache.size)
    }

    @Test
    fun `an entry replaced, removed or removed by its prefix gives its bytes back`() {
        cache["INS-1#1"] = "1234567890"
        cache["INS-1#1"] = "12345"
        assertEquals(5L, cache.bytes)
        cache["INS-1#2"] = "1234"
        cache["INS-10#1"] = "123"

        cache.removeAll("INS-1#")
        assertEquals(3L to 1, cache.bytes to cache.size)
        cache.remove("INS-10#1")
        cache.remove("INS-10#1")
        assertEquals(0L to 0, cache.bytes to cache.size)
    }
}
