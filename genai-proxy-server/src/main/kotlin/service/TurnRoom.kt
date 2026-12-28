package com.genflowly.service

import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import java.security.MessageDigest
import java.util.HexFormat
import kotlinx.coroutines.flow.takeWhile

/** How much text is compared to tell copies of a prompt from new ones. No ordinary chat has any to compare ([promptsToCompare]). */
private const val COMPARED_BYTES = 8L * 1024 * 1024
/** What the smallest message counts for in it. */
private const val SMALLEST_ROW_BYTES = 512
/** How much of a conversation is read through for it, replies and all, on every page and outline. */
private const val COMPARED_READ_BYTES = 16L * 1024 * 1024
/** The most a message takes in the table. */
private const val LARGEST_ROW_BYTES = 400L * 1024

/** How long a prompt is, and what tells its text from others. */
private class Print(text: String) {
    val bytes: Int
    val digest: String

    init {
        val stored = text.toByteArray()
        bytes = stored.size
        digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(stored))
    }
}

/**
 * Which of [prompts] have the same text, from the oldest on, up to [COMPARED_BYTES]; the ones after that count as different, the same
 * ones in every read of the chat, so a turn's number doesn't depend on the page. A few are read by id, [READ_BATCH] a request; for more
 * than [PROMPTS_BY_ID] the conversation is read through.
 */
internal suspend fun sameTextIn(
    conversations: ConversationRepository, conversationId: String, prompts: List<MessageHead>,
): (MessageHead, MessageHead) -> Boolean {
    suspend fun byId(some: List<MessageHead>) = conversations.getTexts(conversationId, some.map { it.messageId }).byId.mapValues { Print(it.value) }

    val all = if (prompts.size > PROMPTS_BY_ID) printsInOnePass(conversations, conversationId, prompts, ::byId) else null
    val digests = mutableMapOf<String, String>()
    var bytes = 0L
    read@ for (batch in prompts.chunked(READ_BATCH)) {
        val prints = all ?: byId(batch)
        for (prompt in batch) {
            val print = prints[prompt.messageId] ?: continue
            bytes += maxOf(print.bytes, SMALLEST_ROW_BYTES)
            if (bytes > COMPARED_BYTES) break@read
            digests[prompt.messageId] = print.digest
        }
    }
    return { a, b -> digests[a.messageId].let { it != null && it == digests[b.messageId] } }
}

/** The prints of [prompts], none of whose texts is kept, by message id. The pass ends at [COMPARED_READ_BYTES]: the prompts it didn't reach have none. */
private suspend fun printsInOnePass(
    conversations: ConversationRepository, conversationId: String, prompts: List<MessageHead>, byId: suspend (List<MessageHead>) -> Map<String, Print>,
): Map<String, Print> {
    val wanted = prompts.mapTo(HashSet()) { it.messageId }
    val prints = HashMap<String, Print>()
    var readBytes = 0L
    conversations.promptTexts(conversationId).takeWhile { readBytes < COMPARED_READ_BYTES }.collect { page ->
        readBytes += page.readBytes
        page.byId.forEach { (id, text) -> if (id in wanted) prints[id] = Print(text) }
    }
    // Reading through is eventually consistent: a prompt sent a moment ago can be missing.
    if (readBytes < COMPARED_READ_BYTES) prompts.takeLast(READ_BATCH).filter { it.messageId !in prints }.ifEmpty { null }?.let { prints += byId(it) }
    return prints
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
