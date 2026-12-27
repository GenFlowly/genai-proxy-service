package com.genflowly.service

import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ConversationRepository.ConversationExtent
import com.genflowly.repository.ConversationRepository.MessageIndex
import com.genflowly.repository.ConversationRepository.MessageRef
import io.mockk.coEvery

/** Has this mocked repository answer every read of [conversationId] with [messages], as the table would. */
fun ConversationRepository.stores(conversationId: String, messages: List<Message>, bytesEach: Long = 100) {
    val repository = this
    coEvery { repository.getMessagesForConversation(conversationId) } returns messages
    coEvery { repository.getMessageIndex(conversationId, any()) } returns MessageIndex(
        messages.map { MessageRef(it.messageId, it.sequence ?: 0, it.previousMessageId, it.createdAt, bytesEach) }, messages.size * bytesEach
    )
    coEvery { repository.getExtent(conversationId) } returns
        messages.maxByOrNull { it.sequence ?: 0 }.let { ConversationExtent(it?.messageId, it?.sequence ?: 0, messages.size * bytesEach) }
    coEvery { repository.getMessage(conversationId, any()) } answers { messages.firstOrNull { it.messageId == secondArg<String>() } }
    coEvery { repository.getMessages(any()) } answers {
        firstArg<List<Pair<String, String>>>().mapNotNull { (_, id) -> messages.firstOrNull { it.messageId == id } }
    }
    coEvery { repository.forEachText(conversationId, any()) } answers { messages.forEach { secondArg<(String) -> Unit>()(it.text) } }
}
