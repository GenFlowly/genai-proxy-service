package com.genflowly.service

import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import java.security.MessageDigest
import java.util.HexFormat

/** How much text is compared to tell copies of a prompt from new ones. No ordinary chat has any to compare ([promptsToCompare]). */
private const val COMPARED_BYTES = 8L * 1024 * 1024
/** What the smallest message counts for in it. */
private const val SMALLEST_ROW_BYTES = 512
/** The most a message takes in the table. */
private const val LARGEST_ROW_BYTES = 400L * 1024

/**
 * Which of [prompts] have the same text, read by id from the oldest on, up to [COMPARED_BYTES]; the ones after that count as different,
 * the same ones in every read of the chat, so a turn's number doesn't depend on the page.
 */
internal suspend fun sameTextIn(
    conversations: ConversationRepository, conversationId: String, prompts: List<MessageHead>,
): (MessageHead, MessageHead) -> Boolean {
    val prints = mutableMapOf<String, String>()
    var bytes = 0L
    read@ for (batch in prompts.chunked(READ_BATCH)) {
        val texts = conversations.getTexts(conversationId, batch.map { it.messageId }).byId
        for (prompt in batch) {
            val text = texts[prompt.messageId]?.toByteArray() ?: continue
            bytes += maxOf(text.size, SMALLEST_ROW_BYTES)
            if (bytes > COMPARED_BYTES) break@read
            prints[prompt.messageId] = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text))
        }
    }
    return { a, b -> prints[a.messageId].let { it != null && it == prints[b.messageId] } }
}

/**
 * Whether a conversation's newest turn takes more. A page of a conversation holds whole turns ([turnsOf]), so a turn that outgrows one
 * read could never be opened, nor anything before it. It takes no more once it has [PAGE_MESSAGES] messages, or stores
 * [com.genflowly.config.ConversationLimits.turnBytes]: a turn has one reply per vendor, so neither is reached by using the apps.
 */
internal class TurnRoom(private val conversations: ConversationRepository) {
    /** [newest]: the end of the conversation, in its order ([ConversationRepository.getNewestMessages]). */
    suspend fun isFull(conversationId: String, newest: List<MessageHead>): Boolean {
        // The turn began before all of these.
        if (newest.none { it.role == MessageHead.USER }) return newest.size >= PAGE_MESSAGES
        val most = conversations.reads.limits.turnBytes
        fun mayBeFull(turn: ChatTurn) = turn.messages.size >= PAGE_MESSAGES || turn.messages.size * LARGEST_ROW_BYTES > most
        // As large as it can be, were every prompt that answers another a copy of it: no text is read to rule out most turns.
        if (turnsOf(newest) { _, _ -> true }.lastOrNull()?.let(::mayBeFull) != true) return false
        val turn = newestTurn(conversationId, newest)?.takeIf(::mayBeFull)?.messages ?: return false
        return turn.size >= PAGE_MESSAGES || conversations.getStoredBytes(conversationId, turn.map { it.messageId }) > most
    }

    /** Whether [prompt] repeats the newest turn's prompt in answer to it, and so belongs to that turn and begins none. */
    suspend fun joins(prompt: Message, newest: List<MessageHead>): Boolean {
        val answered = newest.firstOrNull { it.messageId == prompt.previousMessageId && it.role == MessageHead.USER } ?: return false
        if (conversations.getTexts(prompt.conversationId, listOf(answered.messageId)).byId[answered.messageId] != prompt.text) return false
        return newestTurn(prompt.conversationId, newest)?.messages.orEmpty().any { it.messageId == answered.messageId }
    }

    private suspend fun newestTurn(conversationId: String, newest: List<MessageHead>): ChatTurn? =
        turnsOf(newest, sameTextIn(conversations, conversationId, promptsToCompare(newest))).lastOrNull()
}
