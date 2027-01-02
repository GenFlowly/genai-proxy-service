package com.genflowly.service

import com.genflowly.models.api.InstructionRef
import com.genflowly.models.api.VendorUsageTotals
import com.genflowly.repository.MessageHead
import kotlinx.serialization.Serializable

/** What one author of a chat used in its oldest turns. */
@Serializable
internal data class AuthorTotals(
    /** As [ChatMap.vendorTotals] counts it. */
    val replies: List<VendorUsageTotals> = emptyList(),
    /** As [ChatMap.usageBefore] counts it. */
    val byModel: List<VendorUsageTotals> = emptyList(),
    /** The last instruction they used. */
    val instruction: InstructionRef? = null,
)

/**
 * All that a page needs to know of a chat's turns before the one that [startId] begins, whose number in the chat is [start]: enough to
 * number, name and count the turns from there on as the whole chat does. It holds ids and numbers, no content, and is as small after a
 * hundred thousand messages as after a hundred.
 */
@Serializable
internal data class ChatTotals(
    val startId: String,
    val start: Int,
    val turns: Int,
    /** Every author so far, in the order they first wrote: what [com.genflowly.utils.SharedMessageView.aliases] names them by. */
    val authors: List<String>,
    val byAuthor: Map<String, AuthorTotals>,
) {
    companion object {
        /**
         * The totals before the turn [end] of [turns], which are those of [inOrder]: a chat's messages from [before] on, or from its
         * beginning without one, in its order. Their usage has to have been read for every author.
         */
        fun of(before: ChatTotals?, inOrder: List<MessageHead>, turns: List<ChatTurn>, end: Int): ChatTotals {
            val added = turns.subList(0, end)
            val next = turns[end].prompt
            val messages = inOrder.takeWhile { it !== next }
            val byAuthor = before?.byAuthor.orEmpty().toMutableMap()
            for ((author, theirs) in messages.groupBy { it.author }) {
                val old = byAuthor[author] ?: AuthorTotals()
                val inTurns = added.flatMap { it.replies }.filter { it.author == author }
                byAuthor[author] = AuthorTotals(
                    replies = plus(old.replies, ChatMap.totalsOf(theirs.mapNotNull { it.usage })),
                    byModel = plus(old.byModel, ChatMap.totalsOf(inTurns.mapNotNull { it.usage }.filter { it.isKnown }.flatMap(ChatMap::byModel))),
                    instruction = ChatMap.lastInstruction(added, author) ?: old.instruction,
                )
            }
            return ChatTotals(next.messageId, next.sequence, (before?.turns ?: 0) + end, (before?.authors.orEmpty() + messages.map { it.author }).distinct(), byAuthor)
        }

        /** Two lists of totals as one, each vendor in one row, in the order they first come. */
        fun plus(first: List<VendorUsageTotals>, second: List<VendorUsageTotals>): List<VendorUsageTotals> =
            (first + second).groupBy { it.aiVendor }.map { (_, rows) ->
                rows.reduce { a, b ->
                    VendorUsageTotals(
                        a.aiVendor, a.inputTokens + b.inputTokens, a.outputTokens + b.outputTokens, a.totalTokens + b.totalTokens,
                        a.tokensReadFromCache + b.tokensReadFromCache, a.reasoningTokens + b.reasoningTokens,
                        cost(a.costUsd, b.costUsd), cost(a.reasoningCostUsd, b.reasoningCostUsd),
                    )
                }
            }

        private fun cost(a: Double?, b: Double?): Double? = if (a == null) b else if (b == null) a else ChatMap.rounded(a + b)
    }
}
