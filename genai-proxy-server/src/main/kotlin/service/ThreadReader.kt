package com.genflowly.service

import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository

/** The messages of a thread that are read one by one before more are read at once: most turns need no more. */
private const val READ_SINGLY = 3

/**
 * Reads one conversation's thread for a [ContextWindowBuilder], which asks for it message by message, newest first. Past the first
 * [READ_SINGLY], [READ_BATCH] of them are read at once where the message index names them. Used by one walk at a time.
 */
class ThreadReader(private val conversations: ConversationRepository, private val conversationId: String) {
    private val ahead = mutableMapOf<String, Message>()
    private var idsAhead = emptyList<String>()
    private var last: Message? = null
    private var readSingly = 0

    suspend fun message(id: String): Message? {
        if (id !in ahead) readAhead(id)
        val message = ahead.remove(id) ?: conversations.getThreadMessage(conversationId, id).also { readSingly++ }
        return message?.also { last = it }
    }

    private suspend fun readAhead(id: String) {
        ahead.clear()
        if (idsAhead.firstOrNull() != id) {
            idsAhead = emptyList()
            val child = last?.takeIf { readSingly >= READ_SINGLY && it.previousMessageId == id } ?: return
            idsAhead = conversations.getThreadIdsBefore(conversationId, child)
            if (idsAhead.isEmpty()) {
                // A parent that isn't near its reply; the index isn't asked again for each of its like.
                readSingly = 0
                return
            }
        }
        conversations.getThreadMessages(conversationId, idsAhead.take(READ_BATCH)).associateByTo(ahead) { it.messageId }
        idsAhead = idsAhead.drop(READ_BATCH)
    }
}
