package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.repository.ChatParents
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MessageHead
import io.mockk.mockk
import java.io.File
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/** A chat of the cases that say what a message follows; the engine's test_chat_parents.py reads the same file. */
class ParentCase(json: JsonElement) {
    val name = json.jsonObject.getValue("name").jsonPrimitive.content
    private val rows = json.jsonObject.getValue("messages").jsonArray.map { it.jsonArray }

    /** Branches by their last message, oldest first. */
    val threads: List<List<String>> = json.jsonObject.getValue("threads").jsonArray.map { thread -> thread.jsonArray.map { it.jsonPrimitive.content } }

    /** A new prompt: the message it [names], the one it [follows], and the stored prompt whose text it [repeats]. */
    class Next(row: JsonArray) {
        val names = idOf(row[0].jsonPrimitive.contentOrNull)
        val follows = row[1].jsonPrimitive.content
        val repeats = row.getOrNull(2)?.jsonPrimitive?.content
    }

    val next: List<Next> = json.jsonObject.getValue("next").jsonArray.map { Next(it.jsonArray) }

    fun messages(chat: String, customer: String): List<Message> = rows.map { row -> message(chat, customer, row) }

    private fun message(chat: String, customer: String, row: JsonArray): Message {
        val id = row[0].jsonPrimitive.content
        val vendor = row.getOrNull(4)?.jsonPrimitive?.content?.let(AIVendor::of) ?: AIVendor.OPENAI
        return Message(
            messageId = id, conversationId = chat, text = textOf(id), client = "REACT_APP", role = if (id.startsWith("u")) "user" else "assistant",
            customerId = customer, sequence = row[1].jsonPrimitive.int, systemPrompt = "", aiConfig = listOf(AIConfig(vendor, "m")),
            createdAt = Instant.EPOCH.plusSeconds(row[2].jsonPrimitive.long).toString(), previousMessageId = idOf(row[3].jsonPrimitive.contentOrNull),
        )
    }

    companion object {
        private const val REPLY_TO = " reply to "

        fun textOf(id: String) = "text of $id"

        /** The id that a case means by [name]. */
        private fun idOf(name: String?): String? =
            if (name == null || REPLY_TO !in name) name
            else MessageIds.responseMessageId(name.substringAfter(REPLY_TO), AIVendor.of(name.substringBefore(REPLY_TO)))

        val all: List<ParentCase> = Json.parseToJsonElement(File("../genai-engine/tests/fixtures/chat_parents.json").readText())
            .jsonObject.getValue("cases").jsonArray.map(::ParentCase)
    }
}

class ChatParentsTest {

    private val chat = "c1"
    private val ada = "CU-ada"

    @Test
    fun `a branch and what a model is sent of it, from its last message`() = runTest {
        assertTrue(ParentCase.all.size >= 10)
        for (case in ParentCase.all) {
            val messages = case.messages(chat, ada)
            val conversations = mockk<ConversationRepository>().also { it.stores(chat, messages.shuffled(java.util.Random(1))) }
            for (thread in case.threads) {
                val heads = mutableListOf<MessageHead>()
                conversations.reads.gather(ada, tooLarge = ConversationRefusedException::tooLarge) { room -> walkThread(conversations, chat, thread.last(), room) { heads += it } }
                assertEquals(thread, heads.reversed().map { it.messageId }, case.name)
                val last = messages.first { it.messageId == thread.last() }
                val window = ContextWindowBuilder(
                    loadMessage = ThreadReader(conversations, chat)::message, loadBefore = { conversations.getThreadMessageBefore(chat, it) },
                ).build(last.previousMessageId, last, ContextSettings(enabled = false), ThreadRoom(null, null))
                assertEquals(thread, window.messages.map { it.messageId }, case.name)
            }
        }
    }

    @Test
    fun `a new prompt that names no message follows the prompt which that would answer, else the newest`() {
        for (case in ParentCase.all) {
            val heads = case.messages(chat, ada).map { MessageHead.of(it, usageOf = "") }
            for (next in case.next.filter { next -> heads.none { it.messageId == next.names } }) {
                assertEquals(next.follows, ChatParents(heads.shuffled(java.util.Random(1))).before(null, next.names)?.messageId, "${case.name}, naming ${next.names}")
            }
        }
        assertEquals(null, ChatParents(emptyList()).before(null))
    }
}
