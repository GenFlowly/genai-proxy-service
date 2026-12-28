package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.config.ItemLimits
import com.genflowly.observability.Metrics
import com.genflowly.repository.ItemHead
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.SharedItem
import java.util.TreeSet

/**
 * Which publicly shared items ([prefix] of their ids) one answer shows. Any customer can publish, so
 * an answer takes only so many and so much of them ([ItemLimits]): System's first, then those public
 * the longest, so what is published later never pushes out what people already use. One customer's
 * take at most a quarter.
 */
class PublicItems(private val shares: ShareRepository, private val prefix: String, private val limits: ItemLimits) {

    /** [heads] in the order they are kept; how many others there are; and the ones the caller has anyway ([select]'s `apart`). */
    class Selection(val heads: List<ItemHead>, val leftOut: Int, val apart: List<SharedItem>)

    /**
     * The public items for an answer, without their texts: none of [hidden]'s, and those [apart]
     * holds for (the caller's own, or shared with them by name) uncounted and on their own. [system]
     * are the ids System owns; [headsOf] reads the newest version of each id.
     */
    suspend fun select(
        system: Set<String>, hidden: Set<String>, apart: (SharedItem) -> Boolean, headsOf: suspend (Collection<String>) -> List<ItemHead>,
    ): Selection {
        val order = compareBy<SharedItem>({ it.id !in system }, { it.sharedAt }, { it.id })
        val chosen = TreeSet(order)
        val bySharer = HashMap<String, TreeSet<SharedItem>>()
        val setApart = mutableListOf<SharedItem>()
        var leftOut = 0
        fun drop(item: SharedItem) {
            chosen.remove(item)
            bySharer.computeIfPresent(item.sharedBy.orEmpty()) { _, theirs -> theirs.apply { remove(item) }.ifEmpty { null } }
            leftOut++
        }
        shares.itemsSharedWith(SharePolicy.PUBLIC, prefix).collect { item ->
            if (apart(item)) {
                setApart += item
                return@collect
            }
            if (item.sharedBy in hidden) return@collect
            chosen += item
            if (item.id !in system) {
                val theirs = bySharer.getOrPut(item.sharedBy.orEmpty()) { TreeSet(order) }.also { it += item }
                if (theirs.size > limits.publicItemsPerCustomer) drop(theirs.last())
            }
            if (chosen.size > limits.publicItems) drop(chosen.last())
        }
        // An item takes at least what it is stored as, so one past that never has its text read.
        val room = Room()
        val heads = headsOf(chosen.map { it.id }).filter { it.creator !in hidden }
        val kept = heads.filter { room.takes(it.creator, (it.storedBytes ?: 0) - ItemHead.STORED_ROUNDING_BYTES) }
        return Selection(kept, leftOut + heads.size - kept.size, setApart)
    }

    /** What the public items of one answer have taken so far, in all and by who made them. */
    inner class Room {
        private var taken = 0L
        private val byCreator = HashMap<String, Long>()

        /** Counts [bytes] more of [creator]'s and answers true, or false when they don't fit. */
        fun takes(creator: String, bytes: Long): Boolean {
            val more = bytes.coerceAtLeast(0)
            val theirs = (byCreator[creator] ?: 0L) + more
            if (taken + more > limits.publicHeapBytes) return false
            if (creator != SYSTEM_GRAPH_OWNER && theirs > limits.publicHeapBytesPerCustomer) return false
            taken += more
            byCreator[creator] = theirs
            return true
        }
    }

    /** Counts the [count] public items an answer went without. */
    fun countLeftOut(count: Int) {
        if (count > 0) Metrics.count("public_items_left_out_total", count.toDouble(), "kind" to prefix.trimEnd('-').lowercase())
    }
}
