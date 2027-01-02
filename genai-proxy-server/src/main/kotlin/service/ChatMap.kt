package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.models.api.InstructionRef
import com.genflowly.models.api.VendorUsageTotals
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MOST_GAPS
import com.genflowly.repository.MessageHead
import com.genflowly.repository.ReplyUsage
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.invalidInput
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.PageCursor
import com.genflowly.utils.SharedMessageView
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * One turn of a chat: [prompt], the replies that follow it, and the copies of the same prompt that parallel per-vendor sends
 * left behind, with theirs. [messages] is all of them in the chat's order.
 */
internal class ChatTurn(val prompt: MessageHead) {
    private val inOrder = mutableListOf(prompt)
    val messages: List<MessageHead> get() = inOrder
    val replies: List<MessageHead> get() = inOrder.filter { it.role == MessageHead.ASSISTANT }

    fun add(message: MessageHead) {
        inOrder += message
    }
}

/**
 * The turns of [messages], which are in the chat's order. A prompt with [sameText] as the turn before it, sent in answer to
 * that turn's own prompt and not to a reply, is a copy and belongs to the turn. A reply before the first prompt, and one
 * after a message that is neither, belongs to none.
 */
internal fun turnsOf(messages: List<MessageHead>, sameText: (MessageHead, MessageHead) -> Boolean): List<ChatTurn> {
    val turns = mutableListOf<ChatTurn>()
    var promptIds = mutableSetOf<String>()
    var isAnswered = false
    for (message in messages) {
        when (message.role) {
            MessageHead.USER -> {
                val last = turns.lastOrNull()
                if (last != null && message.previousMessageId in promptIds && sameText(last.prompt, message)) {
                    last.add(message)
                } else {
                    turns += ChatTurn(message)
                    promptIds = mutableSetOf()
                }
                promptIds += message.messageId
                isAnswered = true
            }
            MessageHead.ASSISTANT -> if (isAnswered) turns.last().add(message)
            else -> isAnswered = false
        }
    }
    return turns
}

/**
 * The prompts [turnsOf] may have to compare, in the chat's order: a prompt that answers another prompt, and the ones it may
 * repeat. An ordinary chat has none, since its prompts answer replies.
 */
internal fun promptsToCompare(messages: List<MessageHead>): List<MessageHead> {
    val compared = LinkedHashSet<MessageHead>()
    // Were every one a copy, a turn would hold every prompt it can hold.
    turnsOf(messages) { prompt, copy -> compared += prompt; compared += copy; true }
    return compared.toList()
}

/**
 * Every message of the conversation without its content, in its order, each counted by [room]: those the index lists, and those its row
 * names ([recent]) that the index doesn't list yet.
 */
internal suspend fun chatHeads(
    conversations: ConversationRepository, conversationId: String, recent: List<String>, usageOf: String, room: ConversationReads.Gathering,
): List<MessageHead> {
    val messages = mutableListOf<MessageHead>()
    conversations.messageHeads(conversationId, usageOf).collect {
        room.take(HeapWeight.ofHead(it))
        messages += it
    }
    val listed = messages.mapTo(mutableSetOf()) { it.messageId }
    val late = recent.filter { it !in listed }
    if (late.isNotEmpty()) messages += conversations.getMessageHeads(conversationId, late, usageOf)
    messages.sortWith(ChatMap.ORDER)
    return messages
}

/** What is kept of each message of a thread that [walkThread] has passed: its id. */
private const val PASSED_ID_BYTES = 150L

/**
 * Passes the thread that ends at [messageId] to [visit], newest first and without its content. Of the conversation it holds one read of the
 * message index at a time, and of the thread the ids, which [room] counts, so that one that leads back to itself ends.
 */
internal suspend fun walkThread(
    conversations: ConversationRepository, conversationId: String, messageId: String, room: ConversationReads.Gathering, visit: (MessageHead) -> Unit,
) {
    var near = emptyMap<String, MessageHead>()
    val passed = HashSet<String>()
    var next: String? = messageId
    var child: MessageHead? = null
    var gaps = 0
    while (next != null && next !in passed) {
        val head = near[next]
            // A reply that was generated again is numbered after the prompt that answers it, so it isn't among those before.
            ?: (conversations.getMessageHeads(conversationId, listOf(next), usageOf = "").firstOrNull()
                ?: child?.takeIf { gaps++ < MOST_GAPS }?.let { conversations.getParentBefore(conversationId, it) }?.takeIf { it.messageId !in passed })
                ?.also { found -> near = conversations.getHeadsBefore(conversationId, found.sequence).associateBy { it.messageId } }
            ?: break
        room.take(PASSED_ID_BYTES)
        passed += head.messageId
        visit(head)
        child = head
        next = head.previousMessageId
    }
}

/**
 * A chat without its content, from its messages in [ORDER]: its [turns], who is who in it ([aliases]), and what the customer it was read for spent. All of it
 * comes from the whole chat, so every page numbers, names and counts alike: where the messages aren't all of it, [before] stands for the
 * turns before them.
 */
internal class ChatMap(private val inOrder: List<MessageHead>, private val before: ChatTotals? = null, sameText: (MessageHead, MessageHead) -> Boolean) {
    val turns: List<ChatTurn> = turnsOf(inOrder, sameText)
    val aliases: Map<String, String> = SharedMessageView.aliases(before?.authors.orEmpty() + inOrder.map { it.author })
    /** Whether the chat has turns before these. */
    val isPart: Boolean get() = before != null
    private val ids = inOrder.mapTo(HashSet(inOrder.size)) { it.messageId }

    /** How many turns the whole chat has before [turns]`[index]`. */
    fun turnsBefore(index: Int): Int = (before?.turns ?: 0) + index

    operator fun contains(messageId: String): Boolean = messageId in ids

    /** The usage of every reply [reader], for whom the messages were read, made, those that belong to no turn included. */
    fun vendorTotals(reader: String): List<VendorUsageTotals> = ChatTotals.plus(of(reader).replies, totalsOf(inOrder.mapNotNull { it.usage }))

    private fun of(reader: String) = before?.byAuthor?.get(reader) ?: AuthorTotals()

    /**
     * [reader]'s usage in the turns before [end], a vendor's in one row: a reply that ran on more than one model counts each share under
     * that model's vendor, as the apps count the turns they hold.
     */
    fun usageBefore(end: Int, reader: String): List<VendorUsageTotals> =
        ChatTotals.plus(of(reader).byModel, totalsOf(turns.subList(0, end).flatMap { it.replies }.mapNotNull { it.usage }.filter { it.isKnown }.flatMap(::byModel)))

    /** The last instruction [reader] used in the turns before [end]. */
    fun instructionBefore(end: Int, reader: String): InstructionRef? = lastInstruction(turns.subList(0, end), reader) ?: of(reader).instruction

    companion object {
        val ORDER: Comparator<MessageHead> = MessageHead.ORDER

        fun rounded(cost: Double): Double = Math.round(cost * 1e10) / 1e10

        fun lastInstruction(turns: List<ChatTurn>, author: String): InstructionRef? =
            turns.lastOrNull { it.prompt.author == author && it.prompt.instructionId != null }?.prompt
                ?.let { InstructionRef(it.instructionId!!, it.instructionVersion ?: "") }

        fun byModel(reply: ReplyUsage): List<ReplyUsage> {
            if (reply.shares.isEmpty()) return listOf(reply)
            // Shares carry no reasoning of their own: it stays with the reply's vendor.
            val own = reply.shares.indexOfFirst { it.aiVendor == reply.vendor }
            return reply.shares.mapIndexed { i, share ->
                ReplyUsage(
                    vendor = share.aiVendor,
                    inputTokens = share.inputTokens,
                    outputTokens = share.outputTokens,
                    totalTokens = share.inputTokens + share.outputTokens,
                    tokensReadFromCache = share.tokensReadFromCache,
                    reasoningTokens = reply.reasoningTokens.takeIf { i == own },
                    costUsd = share.costUsd,
                    reasoningCostUsd = reply.reasoningCostUsd.takeIf { i == own },
                    shares = emptyList(),
                )
            }
        }

        fun totalsOf(replies: List<ReplyUsage>): List<VendorUsageTotals> = replies.groupBy { it.vendor ?: "UNKNOWN" }.map { (vendor, ofVendor) ->
            VendorUsageTotals(
                aiVendor = vendor,
                inputTokens = ofVendor.sumOf { (it.inputTokens ?: 0).toLong() },
                outputTokens = ofVendor.sumOf { (it.outputTokens ?: 0).toLong() },
                totalTokens = ofVendor.sumOf { (it.totalTokens ?: 0).toLong() },
                tokensReadFromCache = ofVendor.sumOf { (it.tokensReadFromCache ?: 0).toLong() },
                reasoningTokens = ofVendor.sumOf { (it.reasoningTokens ?: 0).toLong() },
                costUsd = sumOf(ofVendor.mapNotNull { it.costUsd }),
                reasoningCostUsd = sumOf(ofVendor.mapNotNull { it.reasoningCostUsd }),
            )
        }

        /** Null when nothing had a price. */
        private fun sumOf(costs: List<Double>): Double? = costs.takeIf { it.isNotEmpty() }?.sum()?.let(::rounded)
    }
}

/**
 * The `cursor` of a chat's page: which conversation it belongs to, and the turn the page before ends at. It holds nothing its
 * reader wasn't sent already and lets nobody in: whoever brings one is checked first, like anyone who opens the chat.
 */
internal object ChatCursor {
    private const val CONVERSATION = "conversationId"
    private const val BEFORE = "before"

    fun before(turn: ChatTurn, conversationId: String): String =
        PageCursor.encode(mapOf(CONVERSATION to AttributeValue.fromS(conversationId), BEFORE to AttributeValue.fromS(turn.prompt.messageId)))!!

    /** The prompt [cursor] names; null without one. A 400 CONVERSATION_CURSOR_INVALID for one that isn't [conversationId]'s. */
    fun read(cursor: String?, conversationId: String): String? {
        val values = PageCursor.decode(cursor, ConversationMessage.CONVERSATION_CURSOR_INVALID, mapOf(CONVERSATION to conversationId)) ?: return null
        return values[BEFORE]?.s() ?: invalidInput(ConversationMessage.CONVERSATION_CURSOR_INVALID)
    }
}
