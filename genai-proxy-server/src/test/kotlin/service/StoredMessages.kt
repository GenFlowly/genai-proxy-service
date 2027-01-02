package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.models.Message
import com.genflowly.models.retrieval.forThread
import com.genflowly.repository.ChatParents
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ConversationRepository.ConversationHead
import com.genflowly.repository.MessageHead
import com.genflowly.repository.MessageSequenceIndex
import com.genflowly.repository.NEWEST_MESSAGES
import io.mockk.coEvery
import io.mockk.every
import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** Has this mocked repository answer every read of [conversationId] with [messages], as the table would. */
fun ConversationRepository.stores(conversationId: String, messages: List<Message>, bytesEach: Long = 100) {
    val repository = this
    opens(conversationId, messages)
    coEvery { repository.getStoredBytes(conversationId, any()) } answers { secondArg<List<String>>().size * bytesEach }
    val heads = messages.map { MessageHead.of(it, usageOf = "") }.sortedWith(ChatMap.ORDER)
    coEvery { repository.getConversationHead(any(), conversationId) } returns ConversationHead(null, emptyList(), emptyList())
    coEvery { repository.getNewestMessages(conversationId, any()) } returns heads.takeLast(NEWEST_MESSAGES)
    every { repository.messageHeads(conversationId, any(), any()) } answers { heads.filter { it.sequence >= (thirdArg<Int?>() ?: 0) }.asFlow() }
    every { repository.messageHeadPages(conversationId, any(), any()) } answers {
        val to = thirdArg<Int?>() ?: Int.MAX_VALUE
        val all = messages.map { MessageHead.of(it, usageOf = null) }.filter { it.sequence in (secondArg<Int?>() ?: 0)..to }.sortedWith(ChatMap.ORDER)
        flowOf(MessageSequenceIndex.Page(all, isInOrder = true, hasMore = false))
    }
    coEvery { repository.getMessageHead(conversationId, any(), any()) } answers { heads.firstOrNull { it.messageId == secondArg<String>() } }
    coEvery { repository.getMessageHeads(conversationId, any(), any()) } answers { heads.filter { it.messageId in secondArg<List<String>>() } }
    coEvery { repository.getMessage(conversationId, any()) } answers { messages.firstOrNull { it.messageId == secondArg<String>() } }
    coEvery { repository.getThreadMessage(conversationId, any()) } answers { messages.firstOrNull { it.messageId == secondArg<String>() }?.forThread() }
    coEvery { repository.getThreadIdsBefore(conversationId, any()) } answers {
        val child = secondArg<Message>()
        val near = heads.filter { it.sequence < (child.sequence ?: 0) }.takeLast(NEWEST_MESSAGES).associateBy { it.messageId }
        generateSequence(near[child.previousMessageId]) { near[it.previousMessageId] }.take(near.size).map { it.messageId }.toList()
    }
    coEvery { repository.getThreadMessages(conversationId, any()) } answers {
        messages.filter { it.messageId in secondArg<List<String>>() }.map { it.forThread() }
    }
    coEvery { repository.getThreadMessageBefore(conversationId, any()) } answers {
        val before = ChatParents(heads).before(MessageHead.of(secondArg<Message>(), usageOf = ""))
        messages.firstOrNull { it.messageId == before?.messageId }?.forThread()
    }
    coEvery { repository.getParentBefore(conversationId, any(), any()) } answers { ChatParents(heads.filter(thirdArg<(MessageHead) -> Boolean>())).before(secondArg<MessageHead>()) }
    coEvery { repository.getHeadsBefore(conversationId, any()) } answers { heads.filter { it.sequence < secondArg<Int>() } }
    coEvery { repository.findParent(conversationId, any(), any(), any(), any()) } answers { ChatParents(heads).before(secondArg(), thirdArg()) }
    coEvery { repository.getMessages(conversationId, any()) } answers {
        secondArg<List<String>>().mapNotNull { id -> messages.firstOrNull { it.messageId == id } }
    }
    coEvery { repository.forEachText(conversationId, any(), any()) } answers { messages.forEach { thirdArg<(String) -> Unit>()(it.text) } }
}

/** Has this mocked repository answer the read that opens [conversationId] with [messages]. */
fun ConversationRepository.opens(conversationId: String, messages: List<Message>) {
    val repository = this
    every { repository.reads } returns ConversationReads()
    every { repository.messagesToOpen(conversationId) } returns messages.asFlow()
}

/** Every message of the conversation as stored, by id. */
suspend fun ConversationRepository.storedMessages(conversationId: String): List<Message> =
    getMessages(conversationId, messageHeads(conversationId, usageOf = "").toList().map { it.messageId }).sortedBy { it.messageId }

/** What the whole conversation takes in the table. */
suspend fun ConversationRepository.storedBytes(conversationId: String): Long =
    getStoredBytes(conversationId, messageHeads(conversationId, usageOf = "").toList().map { it.messageId })

/** A stored log as a reader of the answer parses it: the server writes it without parsing it whole. */
fun JsonElement?.asRead(): JsonElement? = this?.let { Json.parseToJsonElement(it.toString()) }
