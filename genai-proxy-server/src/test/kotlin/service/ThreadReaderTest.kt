package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ContextSettings
import com.genflowly.models.Message
import com.genflowly.repository.ConversationRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest

class ThreadReaderTest {

    private val chat = "c1"

    private fun message(number: Int, parent: String?, id: String = "m$number") = Message(
        messageId = id, conversationId = chat, text = "text of $id", client = "REACT_APP", role = if (number % 2 == 1) "user" else "assistant",
        customerId = "CU-ada", sequence = number, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "m")),
        createdAt = Instant.EPOCH.plusSeconds(number.toLong()).toString(), previousMessageId = parent,
    )

    private fun chain(count: Int) = (1..count).map { message(it, if (it == 1) null else "m${it - 1}") }

    private fun stored(messages: List<Message>) = mockk<ConversationRepository>().also { it.stores(chat, messages) }

    private suspend fun ConversationRepository.thread(last: String, hasRoom: (Message) -> Boolean = { true }): List<String> = ContextWindowBuilder(
        loadMessage = ThreadReader(this, chat)::message, hasRoom = hasRoom, loadBefore = { getThreadMessageBefore(chat, it) },
    ).build(last, null, ContextSettings(enabled = false), ThreadRoom.UNKNOWN).messages.map { it.messageId }

    @Test
    fun `a long thread comes whole and in order, ten messages a read and few of them singly`() = runTest {
        val messages = chain(1_000)
        val conversations = stored(messages)

        assertEquals(messages.map { it.messageId }, conversations.thread("m1000"))

        coVerify(exactly = 3) { conversations.getThreadMessage(chat, any()) }
        coVerify(atMost = 1_000 / 51 + 1) { conversations.getThreadIdsBefore(chat, any()) }
        coVerify(atMost = 120) { conversations.getThreadMessages(chat, match { it.size <= READ_BATCH }) }
        coVerify(exactly = 0) { conversations.getThreadMessages(chat, match { it.size > READ_BATCH }) }
    }

    @Test
    fun `a short thread asks the index nothing`() = runTest {
        val conversations = stored(chain(3))
        assertEquals(listOf("m1", "m2", "m3"), conversations.thread("m3"))
        coVerify(exactly = 0) { conversations.getThreadIdsBefore(chat, any()) }
    }

    @Test
    fun `only the branch is read, over a parent far back`() = runTest {
        val trunk = chain(40)
        val other = (41..140).map { message(it, if (it == 41) "m40" else "other${it - 1}", "other$it") }
        val branch = (141..160).map { message(it, if (it == 141) "m40" else "m${it - 1}") }
        val conversations = stored(trunk + other + branch)

        assertEquals((trunk + branch).map { it.messageId }, conversations.thread("m160"))

        coVerify(exactly = 0) { conversations.getThreadMessages(chat, match { ids -> ids.any { it.startsWith("other") } }) }
    }

    @Test
    fun `a message the batch doesn't bring is read by itself`() = runTest {
        val messages = chain(60)
        val conversations = stored(messages)
        coEvery { conversations.getThreadMessages(chat, any()) } answers { messages.filter { it.messageId in secondArg<List<String>>() && it.messageId != "m30" } }
        assertEquals(messages.map { it.messageId }, conversations.thread("m60"))
    }

    @Test
    fun `a thread goes on past a message that isn't stored`() = runTest {
        val messages = chain(60)
        val conversations = stored(messages.filter { it.messageId != "m30" })
        assertEquals(messages.map { it.messageId } - "m30", conversations.thread("m60"))
    }

    @Test
    fun `a walk that ends for want of room has read one batch more at most`() = runTest {
        val read = mutableListOf<String>()
        val messages = chain(200)
        val conversations = stored(messages)
        coEvery { conversations.getThreadMessages(chat, any()) } answers { secondArg<List<String>>().let { ids -> read += ids; messages.filter { it.messageId in ids } } }
        var left = 50
        conversations.thread("m200") { left-- > 0 }
        assertTrue(read.size in 47..47 + READ_BATCH, "${read.size} read ahead")
    }
}
