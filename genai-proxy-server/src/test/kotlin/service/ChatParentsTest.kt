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

    /** For a new prompt: the message it names, and the one it follows. */
    val next: List<Pair<String?, String>> = json.jsonObject.getValue("next").jsonArray.map { it.jsonArray[0].jsonPrimitive.contentOrNull to it.jsonArray[1].jsonPrimitive.content }

    fun messages(chat: String, customer: String): List<Message> = rows.map { row -> message(chat, customer, row) }

    private fun message(chat: String, customer: String, row: JsonArray): Message {
        val id = row[0].jsonPrimitive.content
        return Message(
            messageId = id, conversationId = chat, text = "text of $id", client = "REACT_APP", role = if (id.startsWith("u")) "user" else "assistant",
            customerId = customer, sequence = row[1].jsonPrimitive.int, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "m")),
            createdAt = Instant.EPOCH.plusSeconds(row[2].jsonPrimitive.long).toString(), previousMessageId = row[3].jsonPrimitive.contentOrNull,
        )
    }

    companion object {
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
                val heads = conversations.reads.gather(ada, tooLarge = ConversationRefusedException::tooLarge) { room -> threadHeads(conversations, chat, thread.last(), room) }
                assertEquals(thread, heads.reversed().map { it.messageId }, case.name)
                val last = messages.first { it.messageId == thread.last() }
                val window = ContextWindowBuilder(
                    loadMessage = { conversations.getThreadMessage(chat, it) }, loadBefore = { conversations.getThreadMessageBefore(chat, it) },
                ).build(last.previousMessageId, last, ContextSettings(enabled = false), ThreadRoom(null, null))
                assertEquals(thread, window.messages.map { it.messageId }, case.name)
            }
        }
    }

    @Test
    fun `a new prompt has no place yet, so nothing it could come before`() {
        for (case in ParentCase.all) {
            val parents = ChatParents(case.messages(chat, ada).map { MessageHead.of(it, usageOf = "") })
            assertEquals(case.next.last().second, parents.before(null)?.messageId, case.name)
        }
        assertEquals(null, ChatParents(emptyList()).before(null))
    }
}
