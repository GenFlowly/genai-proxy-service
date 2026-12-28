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
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import io.mockk.mockk
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging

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

    /** Stores a conversation of about [bytes] that anyone with the link may read, 200 KB a message (400 KB a log). */
    fun store(id: String, bytes: Int) = runBlocking {
        val logger = KotlinLogging.logger("HeapServer")
        val conversations = ConversationRepository(DynamoDbLocal.client, logger, mockk(relaxed = true))
        conversations.createConversation(Conversation(conversationId = id, customerId = "CU-ada", client = "REACT_APP"))
        ShareRepository(DynamoDbLocal.client, logger).shareConversationWithCustomer(id, "PUBLIC", "CU-ada", ShareRole.VIEW)
        val log = attribute == "activity"
        val size = minOf(bytes, when (this@Content) { LOG, DENSE_LOG, DENSE_OBJECTS -> 380_000; CONTROL -> 190_000; TINY -> 400; else -> 200_000 })
        for (i in 0 until maxOf(1, bytes / size) * (if (log) 2 else 1)) {
            val user = i % 2 == 0
            conversations.createMessage(
                Message(
                    messageId = "m%05d".format(i), conversationId = id, text = if (log) "ok" else make(size), client = "REACT_APP",
                    role = if (user) "user" else "assistant", customerId = "CU-ada", sequence = i, systemPrompt = "",
                    aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude")), previousMessageId = null,
                    activityJson = if (log && !user) make(size) else null, createdAt = Instant.now().toString(),
                ),
                // A copy counts no usage: the mock that would count it keeps every message it is given.
                preserveCreatedAt = true,
            )
        }
    }
}

/** [ConversationHeapServer] in a JVM as production starts it: its heap (Dockerfile), and the collector it gets on one CPU. */
class HeapServer(vararg options: String) : AutoCloseable {
    private val process = ProcessBuilder(
        listOf(
            "${System.getProperty("java.home")}/bin/java", "-Xmx512m", "-Xms256m", "-XX:+UseSerialGC", "-XX:ActiveProcessorCount=1",
            "-XX:+ExitOnOutOfMemoryError", *options, "-cp", System.getProperty("java.class.path"), "com.genflowly.heap.ConversationHeapServerKt",
            DynamoDbLocal.client.serviceClientConfiguration().endpointOverride().get().toString(),
        )
    ).redirectErrorStream(true).start()
    private val output = process.inputStream.bufferedReader()
    private val port: Int = generateSequence { output.readLine() }.first { it.startsWith("PORT ") }.removePrefix("PORT ").toInt()
    private val http: HttpClient = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()

    init {
        // Drained, or the child would stop at a full pipe.
        Thread { runCatching { output.forEachLine { } } }.apply { isDaemon = true }.start()
    }

    /** Null while it runs; 3 once it ran out of memory. */
    fun exitCode(): Int? = if (process.waitFor(1, TimeUnit.SECONDS)) process.exitValue() else null

    fun number(path: String): Long =
        http.send(HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path")).build(), HttpResponse.BodyHandlers.ofString()).body().toLong()

    fun read(conversationId: String, holdMs: Long = 0, customerId: String = "CU-reader"): Int =
        get("chat?conversationId=$conversationId", holdMs, customerId)

    /**
     * One GET by a phone on a slow network, signed out without a [customerId]: it takes the headers,
     * nothing for [holdMs], then the rest. The status, or 0 when the server went away.
     */
    fun get(path: String, holdMs: Long, customerId: String?): Int = try {
        Socket().use { socket ->
            socket.receiveBufferSize = 16 * 1024
            socket.connect(InetSocketAddress("127.0.0.1", port))
            socket.getOutputStream().write(("GET /api/v1/$path HTTP/1.1\r\nHost: h\r\n" +
                customerId?.let { "Authorization: Bearer $it\r\n" }.orEmpty() + "Connection: close\r\n\r\n").toByteArray())
            val input = socket.getInputStream()
            val buffer = ByteArray(64 * 1024)
            val first = input.read(buffer, 0, 1024)
            val status = if (first <= 0) 0 else String(buffer, 0, first).substringAfter(' ').take(3).toInt()
            Thread.sleep(holdMs)
            while (input.read(buffer) >= 0) Unit
            status
        }
    } catch (e: java.io.IOException) {
        0
    }

    /** A turn of [customerId] in [conversationId] after [after]: its status once it ran. */
    fun turn(conversationId: String, after: String, customerId: String): Int = get("turn?conversationId=$conversationId&after=$after", 0, customerId)

    /** [path] over a chat of [customerId]'s with [after] as its end: the answer's status and body. */
    fun ask(path: String, conversationId: String, after: String, customerId: String): Pair<Int, String> =
        http.send(
            HttpRequest.newBuilder(URI("http://127.0.0.1:$port/api/v1/$path?conversationId=$conversationId&after=$after")).header("Authorization", "Bearer $customerId").build(),
            HttpResponse.BodyHandlers.ofString(),
        ).let { it.statusCode() to it.body() }

    /** How many of [readers] customers' reads at once ended in each status. */
    fun readAtOnce(conversationId: String, readers: Int, holdMs: Long = 0): Map<Int, Int> = atOnce(readers) { read(conversationId, holdMs, "CU-$it") }

    /** How many of [readers] [request]s at once ended in each status. */
    fun atOnce(readers: Int, request: (Int) -> Int): Map<Int, Int> {
        val pool = Executors.newFixedThreadPool(readers)
        try {
            return (1..readers).map { pool.submit<Int> { request(it) } }.map { it.get() }.groupingBy { it }.eachCount()
        } finally {
            pool.shutdown()
        }
    }

    override fun close() {
        process.destroyForcibly().waitFor()
    }

    companion object {
        /** A chat of [messages] of 200 KB in one line, that CU-0 up to CU-[editors] may write in. */
        fun storeThread(id: String, messages: Int, editors: Int, idOf: (Int) -> String = { "m%05d".format(it) }) = runBlocking {
            val logger = KotlinLogging.logger("HeapServer")
            val conversations = ConversationRepository(DynamoDbLocal.client, logger, mockk(relaxed = true))
            conversations.createConversation(Conversation(conversationId = id, customerId = "CU-ada", client = "REACT_APP"))
            repeat(editors) { ShareRepository(DynamoDbLocal.client, logger).shareConversationWithCustomer(id, "CU-$it", "CU-ada", ShareRole.EDIT) }
            repeat(messages) { i ->
                conversations.createMessage(
                    Message(
                        messageId = idOf(i), conversationId = id, text = Content.LATIN.make(200_000), client = "REACT_APP", role = if (i % 2 == 0) "user" else "assistant",
                        customerId = "CU-ada", sequence = i, systemPrompt = "", aiConfig = emptyList(), previousMessageId = if (i == 0) null else idOf(i - 1),
                        createdAt = Instant.now().toString(),
                    ),
                    preserveCreatedAt = true,
                )
            }
        }

        fun recreateTables() = DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE,
            CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE, CONTEXT_SNAPSHOTS_TABLE, CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_USAGE_TABLE,
        )
    }
}
