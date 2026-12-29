package com.genflowly.heap

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.contract.LocalDatabase
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import io.mockk.mockk
import java.time.Instant
import java.util.concurrent.TimeUnit
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.TestInstance
import org.junit.jupiter.api.Timeout

/** Tests that store whole long chats: in a database of the class's own, closed after it, and none for longer than [MINUTES]. */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
@Timeout(MINUTES, unit = TimeUnit.MINUTES)
abstract class HeapTests {
    protected val database = HeapDatabase()

    /** `-PheapServerOptions=-Dunlimited=true` runs a test against a server without its limits, which must run out of memory. */
    protected val heapServerOptions: Array<String> = System.getProperty("heapServerOptions")?.split(' ')?.toTypedArray() ?: emptyArray()

    /** Holds however fast the machine is: the server goes on, answers at least one of [what], and turns the others away only as it may. */
    protected fun assertNeverOutOfMemory(server: HeapServer, what: String, statuses: Map<Int, Int>, refusals: Set<Int> = setOf(503)) {
        assertNull(server.exitCode(), "out of memory with $what: $statuses")
        assertTrue(200 in statuses && (refusals + 200).containsAll(statuses.keys), "$what: $statuses")
    }

    @AfterAll
    fun closeDatabase() = database.close()
}

/**
 * A DynamoDB with its tables on disk and the same memory on every machine: a chat of tens of megabytes and its copies neither
 * depend on what a machine has free nor take it from the database that the other tests share.
 */
class HeapDatabase : LocalDatabase(storage = listOf("-dbPath", "/home/dynamodblocal"), memoryMb = 1_536), AutoCloseable {
    private val logger = KotlinLogging.logger("HeapDatabase")
    private val shares get() = ShareRepository(client, logger)
    private val conversations get() = ConversationRepository(client, logger, mockk(relaxed = true))

    fun recreateTables() = recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE,
        CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE, CONTEXT_SNAPSHOTS_TABLE, CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_USAGE_TABLE,
    )

    /** Stores a conversation of about [bytes] of [content] that anyone with the link may read, 200 KB a message (400 KB a log). */
    fun store(id: String, content: Content, bytes: Int) = runBlocking {
        val conversations = conversations
        conversations.createConversation(Conversation(conversationId = id, customerId = "CU-ada", client = "REACT_APP"))
        shares.shareConversationWithCustomer(id, "PUBLIC", "CU-ada", ShareRole.VIEW)
        val size = minOf(bytes, content.messageBytes)
        for (i in 0 until maxOf(1, bytes / size) * (if (content.isLog) 2 else 1)) {
            val user = i % 2 == 0
            conversations.createMessage(
                Message(
                    messageId = "m%05d".format(i), conversationId = id, text = if (content.isLog) "ok" else content.make(size), client = "REACT_APP",
                    role = if (user) "user" else "assistant", customerId = "CU-ada", sequence = i, systemPrompt = "",
                    aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude")), previousMessageId = null,
                    activityJson = if (content.isLog && !user) content.make(size) else null, createdAt = Instant.now().toString(),
                ),
                // A copy counts no usage: the mock that would count it keeps every message it is given.
                preserveCreatedAt = true,
            )
        }
    }

    /** A chat of [messages] of 200 KB in one line, that CU-0 up to CU-[editors] may write in. */
    fun storeThread(id: String, messages: Int, editors: Int, content: Content = Content.LATIN, idOf: (Int) -> String = { "m%05d".format(it) }) = runBlocking {
        val conversations = conversations
        val text = content.make(200_000)
        conversations.createConversation(Conversation(conversationId = id, customerId = "CU-ada", client = "REACT_APP"))
        repeat(editors) { shares.shareConversationWithCustomer(id, "CU-$it", "CU-ada", ShareRole.EDIT) }
        repeat(messages) { i ->
            conversations.createMessage(
                Message(
                    messageId = idOf(i), conversationId = id, text = text, client = "REACT_APP", role = if (i % 2 == 0) "user" else "assistant",
                    customerId = "CU-ada", sequence = i, systemPrompt = "", aiConfig = emptyList(), previousMessageId = if (i == 0) null else idOf(i - 1),
                    createdAt = Instant.now().toString(),
                ),
                preserveCreatedAt = true,
            )
        }
    }

    /** Runs [test] against a [HeapServer] over these tables; a failure says what the server wrote last. */
    fun <T> served(vararg options: String, test: (HeapServer) -> T): T = HeapServer(endpoint, *options).use { server ->
        try {
            test(server)
        } catch (e: Throwable) {
            throw AssertionError("${e.message ?: e}\n${server.lastOutput()}", e)
        }
    }

    override fun close() = stop()
}

private const val MINUTES = 10L

/** What a conversation's messages are full of; each kind costs the heap something else for the same stored bytes. */
enum class Content(private val attribute: String, val make: (Int) -> String) {
    LATIN("text", { "The quick brown fox jumps over the lazy dog. ".repeat(it / 45 + 1).take(it) }),
    /** Nothing but overhead: the objects around each message. */
    TINY("text", { "ok" }),
    /** One character past Latin-1 in 39 doubles the whole string. */
    TEXT("text", { "The quick brown fox — jumps over it. ".repeat(it / 37 + 1).take(it) }),
    CONTROL("text", { "\u0001".repeat(it) }),
    /** A long reply's activity log: searches with their results. */
    LOG("activity", { size ->
        val excerpt = "The quick brown fox jumps over the lazy dog. ".repeat(5)
        generateSequence(0) { it + 1 }.map { i ->
            """{"type":"tool","id":"call_$i","name":"web_search","status":"done","at":179835$i,"ms":812,"args":{"query":"weather $i"},"results":[""" +
                """{"title":"Result $i","url":"https://example.com/$i","origin":"web","excerpt":"$excerpt"},""" +
                """{"title":"Second $i","url":"https://example.org/$i","origin":"web","excerpt":"$excerpt"}]}"""
        }.take(size / 700 + 1).joinToString(",", "[", "]")
    }),
    /** Logs written to parse into as many objects as their size allows. */
    DENSE_LOG("activity", { "[" + "0,".repeat(it / 2) + "0]" }),
    DENSE_OBJECTS("activity", { "[" + "{\"a\":0},".repeat(it / 8) + "0]" });

    val isLog: Boolean get() = attribute == "activity"

    /** How much one message stores of it: what a row can hold, and little where it is the messages that cost. */
    val messageBytes: Int get() = when (this) { LOG, DENSE_LOG, DENSE_OBJECTS -> 380_000; CONTROL -> 190_000; TINY -> 400; else -> 200_000 }
}
