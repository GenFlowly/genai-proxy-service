package com.genflowly.repository

import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals

/** The rows one page of a numbered feed takes: the lowest numbers, whole, and where that ends. */
class NumberedRowsTest {
    private fun lowest(since: Long, upper: Long, most: Int, numbers: List<Long>) =
        LowestNumbered<String>(since, upper, most).apply { numbers.forEach { add(it, "row $it") } }.rows()

    @Test
    fun `few enough rows all come, up to the end of the feed`() {
        val rows = lowest(10, 90, 5, listOf(40, 10, 91, 20, 90))
        assertEquals(listOf(20L, 40L, 90L), rows.rows.map { it.first })
        assertEquals(90L, rows.end)
    }

    @Test
    fun `of more, the lowest come whatever order they are read in, and the end is before the first one left out`() {
        val numbers = (1L..100L).shuffled(Random(7))
        val rows = lowest(0, 100, 10, numbers)
        assertEquals((1L..10L).toList(), rows.rows.map { it.first })
        assertEquals(10L, rows.end)
    }

    @Test
    fun `the rows one number covers are never parted`() {
        val rows = lowest(0, 100, 4, listOf(1, 3, 3, 3, 3, 3, 9))
        assertEquals(listOf(1L), rows.rows.map { it.first })
        assertEquals(2L, rows.end)
        val alone = lowest(2, 100, 4, listOf(9, 3, 3, 3, 3, 3))
        assertEquals(List(5) { 3L }, alone.rows.map { it.first })
        assertEquals(8L, alone.end)
    }
}
