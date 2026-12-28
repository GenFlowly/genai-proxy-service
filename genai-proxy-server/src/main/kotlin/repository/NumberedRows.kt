package com.genflowly.repository

import java.util.TreeMap

/** Rows of an account's feed, in number order: every one numbered up to [end], and none past it. */
class NumberedRows<T>(val rows: List<Pair<Long, T>>, val end: Long) {
    fun <R> map(each: (T) -> R): NumberedRows<R> = NumberedRows(rows.map { (seq, row) -> seq to each(row) }, end)
}

/**
 * The lowest-numbered rows in ([since], [upper]] of whatever a source streams, in any order: about
 * [most] of them, and never some of the rows one number covers.
 */
internal class LowestNumbered<T>(private val since: Long, private val upper: Long, private val most: Int = MOST) {
    private val rows = TreeMap<Long, MutableList<T>>()
    private var size = 0
    private var end = upper

    fun add(seq: Long, row: T) {
        if (seq <= since || seq > end) return
        rows.getOrPut(seq) { mutableListOf() } += row
        size++
        while (size > most && rows.size > 1) {
            val (highest, dropped) = rows.pollLastEntry()
            size -= dropped.size
            end = highest - 1
        }
    }

    fun rows(): NumberedRows<T> = NumberedRows(rows.flatMap { (seq, those) -> those.map { seq to it } }, end)

    companion object {
        const val MOST = 500
    }
}
