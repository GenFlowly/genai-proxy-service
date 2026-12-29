package com.genflowly.service

import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.retrieval.ConversationMessage as ThreadMessage
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.NEWEST_MESSAGES
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import io.mockk.mockk
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag

/**
 * The apps name the reply on the screen when they send the next prompt, also one that couldn't be
 * saved. The model then gets the chat as it is stored (UA-893), on DynamoDB Local.
 */
@Tag("contract")
class UnsavedReplyTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("UnsavedReplyTest")
    private val ada = "CU-ada"
    private val openai = AIConfig(AIVendor.OPENAI, "m")

    private val reads = ConversationReads()
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), reads = reads)
    private val service = ConversationService(
        conversations, ShareRepository(ddb, logger), CustomerProfileRepository(ddb, logger), ProjectRepository(ddb, logger),
        CustomerBlockRepository(ddb, logger), ContentFilter(emptyList()),
    )
    private val management = ConversationManagementService(
        service, conversations, ShareRepository(ddb, logger), ProjectRepository(ddb, logger), mockk(relaxed = true), mockk(relaxed = true), mockk(),
        mockk(), mockk(relaxed = true), mockk(), mockk(relaxed = true), ContentFilter(emptyList()), reads = reads,
    )
    private val threads = CopyOnWriteArrayList<List<ThreadMessage>>()

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE, CONTEXT_SNAPSHOTS_TABLE,
    )

    private fun message(chat: String, id: String, role: String, text: String, number: Int, previous: String?, second: Int = number) = Message(
        messageId = id, conversationId = chat, text = text, client = "REACT_APP", role = role, customerId = ada, sequence = number, systemPrompt = "",
        aiConfig = listOf(openai), previousMessageId = previous, createdAt = Instant.EPOCH.plusSeconds(second.toLong()).toString(),
    )

    /** A chat whose second reply couldn't be saved. */
    private suspend fun chat(id: String, name: String = "Ada", more: List<Message> = emptyList()) {
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP"))
        val stored = listOf(
            message(id, "$id-p1", "user", "My name is $name", 0, null), message(id, "$id-r1", "assistant", "Hello $name", 1, "$id-p1"),
            message(id, "$id-p2", "user", "Tell me a joke", 2, "$id-r1"),
        )
        (stored + more).forEach { conversations.createMessage(it, preserveCreatedAt = true) }
    }

    private suspend fun stream(
        chat: String, after: String?, vendors: List<AIVendor> = listOf(AIVendor.OPENAI), snapshots: Boolean = true, prompt: String = "What is my name?", regenerate: String? = null,
    ) = coroutineScope {
        val orchestrator = orchestratorOver(service, conversations, reads, runMs = 0, snapshots = snapshots) { threads += it }
        vendors.map { vendor ->
            async(Dispatchers.Default) {
                orchestrator.processTextGenerateStreamRequest(
                    listOf(AIConfig(vendor, "m")), "", "", prompt, chat, after, "REACT_APP", ada, regenerateMessageId = regenerate,
                ).flow.toList()
            }
        }.awaitAll()
    }

    private fun sent() = threads.map { thread -> thread.map { it.content } }.also { threads.clear() }

    private suspend fun prompts(chat: String, text: String) = conversations.storedMessages(chat).filter { it.role == "user" && it.text == text }

    @Test
    fun `a stored chat is read by the same rule as the engine reads it`() = runBlocking<Unit> {
        for ((n, case) in ParentCase.all.withIndex()) {
            suspend fun store(chat: String): String {
                conversations.createConversation(Conversation(conversationId = chat, customerId = ada, client = "REACT_APP"))
                case.messages(chat, ada).forEach { conversations.createMessage(it, preserveCreatedAt = true) }
                return chat
            }
            suspend fun thread(chat: String, last: Message) =
                service.getThread(chat, last.previousMessageId, last, ThreadRoom(null, null)).messages.map { it.messageId }

            val chat = store("chat$n")
            for (thread in case.threads) {
                assertEquals(thread, thread(chat, conversations.getMessage(chat, thread.last())!!), case.name)
                assertEquals(thread.size, service.getThreadTail(chat, thread.last(), ada, keep = 1, maxChars = 10).size, case.name)

                val fork = management.forkConversation(chat, thread.last(), ada).conversationId
                val copies = conversations.storedMessages(fork)
                val sourceOf = copies.associate { it.messageId to it.forkedFromMessageId }
                assertEquals(
                    thread.filter { it in sourceOf.values },
                    thread(fork, copies.first { it.forkedFromMessageId == thread.last() }).map { sourceOf[it] }.takeLast(thread.size), case.name,
                )
            }
            for ((i, next) in case.next.withIndex()) {
                val asked = store("chat$n-$i")
                val text = next.repeats?.let(ParentCase::textOf) ?: "What is my name?"
                stream(asked, after = next.names, prompt = text)
                val new = prompts(asked, text).filter { it.messageId != next.repeats }
                assertEquals(listOf(next.follows), new.map { it.previousMessageId }, "${case.name}, naming ${next.names}")
            }
        }
    }

    @Test
    fun `the prompt whose reply is missing is found however long the chat is`() = runBlocking<Unit> {
        val lost = MessageIds.responseMessageId("c-p2", AIVendor.OPENAI)
        val between = (3..NEWEST_MESSAGES + 10).map { message("c", "c-m$it", if (it % 2 == 0) "user" else "assistant", "Turn $it", it, "c-m${it - 1}") }
        val next = between.size + 3
        chat("c", more = between + message("c", "c-old", "user", "Another", next, lost))
        val old = conversations.getMessage("c", "c-old")!!
        assertEquals(listOf("c-p1", "c-r1", "c-p2", "c-old"), service.getThread("c", lost, old, ThreadRoom(null, null)).messages.map { it.messageId })
        stream("c", after = lost)
        assertEquals("c-p2", prompts("c", "What is my name?").single().previousMessageId)
        assertEquals(listOf(history + "What is my name?"), sent())
    }

    private val history = listOf("My name is Ada", "Hello Ada", "Tell me a joke")

    @Test
    fun `the next prompt follows the chat's newest message, whichever way it is sent`() = runBlocking<Unit> {
        for (snapshots in listOf(true, false)) {
            chat("streamed$snapshots")
            stream("streamed$snapshots", after = "not stored", snapshots = snapshots)
            assertEquals(listOf(history + "What is my name?"), sent())
            assertEquals(listOf("streamed$snapshots-p2" to 3), prompts("streamed$snapshots", "What is my name?").map { it.previousMessageId to it.sequence })
        }
        chat("whole")
        orchestratorOver(service, conversations, reads, runMs = 0) { threads += it }
            .processTextGenerateRequest(listOf(openai), "", "", "What is my name?", "whole", "not stored", "REACT_APP", ada)
        assertEquals(listOf(history + "What is my name?"), sent())
        assertEquals(listOf<Pair<String?, Int?>>("whole-p2" to 3), prompts("whole", "What is my name?").map { it.previousMessageId to it.sequence })
        // One that names a stored message follows it, however old it is.
        stream("whole", after = "whole-r1", prompt = "And then?")
        assertEquals(listOf(listOf("My name is Ada", "Hello Ada", "And then?")), sent())
    }

    @Test
    fun `the models of one prompt get the same thread, at once and one after the other's reply`() = runBlocking<Unit> {
        chat("c")
        val vendors = listOf(AIVendor.OPENAI, AIVendor.CLAUDE, AIVendor.GEMINI)
        stream("c", after = "not stored", vendors = vendors)
        assertEquals(List(3) { history + "What is my name?" }, sent())
        val prompt = prompts("c", "What is my name?").single()
        service.addMessageInConversation(message("c", "c-r3", "assistant", "Ada", 0, prompt.messageId))

        stream("c", after = "not stored", vendors = listOf(AIVendor.of("xai")))

        assertEquals(listOf(history + "What is my name?"), sent())
        assertEquals("c-p2", prompts("c", "What is my name?").single().previousMessageId)
    }

    @Test
    fun `a message of another chat brings nothing of that chat`() = runBlocking<Unit> {
        chat("c")
        chat("other", name = "Grace")
        stream("c", after = "other-r1")
        assertEquals(listOf(history + "What is my name?"), sent())
        assertEquals("c-p2", prompts("c", "What is my name?").single().previousMessageId)
        assertEquals(3, conversations.storedMessages("other").size)
    }

    @Test
    fun `a later turn is sent what was before the reply that wasn't saved, and a prompt after it can be answered again`() = runBlocking<Unit> {
        // As it is stored now, and as an earlier release stored it: without a number.
        for (number in listOf(3, 0)) {
            val chat = "c$number"
            chat(chat, more = listOf(
                message(chat, "$chat-p3", "user", "Another", number, "not stored", second = 3), message(chat, "$chat-r3", "assistant", "A second joke", 4, "$chat-p3"),
            ))
            for (snapshots in listOf(true, false)) {
                stream(chat, after = "$chat-r3", snapshots = snapshots, prompt = "Snapshots $snapshots")
                assertEquals(listOf(history + listOf("Another", "A second joke", "Snapshots $snapshots")), sent())
                stream(chat, after = null, snapshots = snapshots, prompt = "Another", regenerate = "$chat-p3")
                assertEquals(listOf(history + "Another"), sent())
            }
            assertEquals(5, service.getThreadTail(chat, "$chat-r3", ada, keep = 2, maxChars = 100).size)
        }
    }

    @Test
    fun `a prompt that an earlier release stored after such a reply keeps its place when it is sent again`() = runBlocking<Unit> {
        val id = MessageIds.userMessageId("c", "What is my name?", "not stored", emptyList(), emptyList())
        chat("c", more = listOf(message("c", id, "user", "What is my name?", 0, "not stored", second = 3), message("c", "c-r3", "assistant", "Ada", 3, id, second = 4)))
        stream("c", after = "not stored")
        assertEquals(listOf(history + "What is my name?"), sent())
        assertEquals("c-p2", prompts("c", "What is my name?").single().previousMessageId)
    }
}
