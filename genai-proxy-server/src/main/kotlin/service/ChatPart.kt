package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.Conversation
import com.genflowly.repository.ChatTotalsRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.redactedForLog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.Json
import org.slf4j.LoggerFactory

/**
 * As much of [conversation] as a page of it needs to know, for [reader], however long it is: the messages near the page, and the
 * [ChatTotals] of all the turns before them. A chat that one read of the message index lists is taken whole.
 *
 * Whoever reads past [STEP] messages keeps their totals for the next one, [TAIL] messages before the last it saw at the nearest: what
 * the index doesn't list yet, and a reply that is generated again at the end of the chat, come after them.
 */
internal class ChatPart(private val conversations: ConversationRepository, private val conversation: Conversation, private val reader: String) {
    private val conversationId get() = conversation.conversationId

    /** The end of the chat, or its messages up to the prompt [before], that one included; with those its row ([head]) names that the index doesn't list yet. */
    suspend fun read(head: ConversationRepository.ConversationHead, before: String?, room: ConversationReads.Gathering): ChatMap {
        val last = before?.let {
            conversations.getMessageHead(conversationId, it, usageOf = reader) ?: invalidInput(ConversationMessage.CONVERSATION_CURSOR_INVALID)
        }
        val part = Part(room)
        val first = conversations.messageHeadPages(conversationId, to = last?.sequence).first()
        if (!first.hasMore) {
            part.add(first.heads)
        } else {
            // Those that end at the page itself would leave nothing to show before it: the ones before them leave a step.
            val known = conversations.chatTotals.furthest(conversationId, count = if (last == null) 1 else 2, before = last?.sequence)
            part.start(known, if (last == null) 0 else 1)
            conversations.messageHeadPages(conversationId, from = part.totals?.start, to = last?.sequence).collect { page ->
                part.add(page.heads)
                if (page.isInOrder) part.shorten()
            }
        }
        if (last == null) part.addLate(head.recentMessageIds) else part.addLate(head.youngMessageIds + last.messageId, to = last.sequence)
        return part.map()
    }

    private inner class Part(private val room: ConversationReads.Gathering) {
        var totals: ChatTotals? = null
            private set
        private var epoch: String? = null
        private val kept = mutableSetOf<Int>()
        private var messages = mutableListOf<MessageHead>()
        private var held = 0L
        private var counted = 0L

        fun start(known: ChatTotalsRepository.Known, place: Int) {
            epoch = known.epoch.takeIf { known.maySave }
            known.saved.mapTo(kept) { it.start }
            totals = known.saved.getOrNull(place)?.let { saved ->
                runCatching { Json.decodeFromString(ChatTotals.serializer(), saved.json) }
                    .onFailure { logger.warn("Totals of a chat could not be read: {}", it.javaClass.simpleName) }.getOrNull()
            }
        }

        fun add(heads: List<MessageHead>) {
            for (head in heads) {
                held += HeapWeight.ofHead(head)
                if (held > counted) {
                    room.take(held - counted)
                    counted = held
                }
                messages += head
            }
        }

        suspend fun addLate(ids: List<String>, to: Int = Int.MAX_VALUE) {
            val listed = messages.mapTo(mutableSetOf()) { it.messageId }
            val late = ids.distinct().filter { it !in listed }.ifEmpty { return }
            add(conversations.getMessageHeads(conversationId, late, usageOf = reader).filter { it.sequence in (totals?.start ?: Int.MIN_VALUE)..to })
        }

        /** Puts totals in the place of the oldest messages, a [STEP] at a time, while [TAIL] are left. */
        suspend fun shorten() {
            while (messages.size >= STEP + TAIL) {
                messages.sortWith(ChatMap.ORDER)
                val turns = turnsOf(messages, sameTextIn(conversations, conversationId, promptsToCompare(messages)))
                val placeOf = messages.withIndex().associate { (place, head) -> head.messageId to place }
                // Two messages may have the same number, and the totals are found by it: the next turn has to begin with a new one.
                val end = turns.indices.firstOrNull { n ->
                    val place = placeOf.getValue(turns[n].prompt.messageId)
                    n > 0 && place >= STEP && messages[place - 1].sequence < messages[place].sequence
                } ?: return
                val place = placeOf.getValue(turns[end].prompt.messageId)
                if (messages.size - place < TAIL) return
                val next = ChatTotals.of(totals, messages, turns, end)
                keep(next)
                totals = next
                messages = messages.subList(place, messages.size).toMutableList()
                held = messages.sumOf(HeapWeight::ofHead)
            }
        }

        /** What couldn't be kept is counted again by the next reader. */
        private suspend fun keep(totals: ChatTotals) {
            val epoch = epoch ?: return
            if (!kept.add(totals.start)) return
            try {
                val json = Json.encodeToString(ChatTotals.serializer(), totals)
                conversations.chatTotals.save(conversation.customerId, conversationId, epoch, ChatTotalsRepository.Saved(totals.start, json))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn("Totals of a chat could not be kept", e.redactedForLog())
            }
        }

        /** Only the totals, which others' readers use too, count everyone's usage. */
        suspend fun map(): ChatMap {
            val theirs = messages.sortedWith(ChatMap.ORDER).map { if (it.author == reader) it else it.withoutUsage() }
            return ChatMap(theirs, totals, sameTextIn(conversations, conversationId, promptsToCompare(theirs)))
        }
    }

    companion object {
        const val STEP = 2_000
        /** More than a page holds and than the end of a chat that a new message is numbered by. */
        const val TAIL = 1_000
        private val logger = LoggerFactory.getLogger("ChatPart")
    }
}
