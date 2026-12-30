package com.genflowly.service

import com.genflowly.DynamoDBConstants.BUILD_SYNC_SEQ_KEY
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
import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.config.configureRequestErrors
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.LARGEST_ROW_BYTES
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.SequenceClock
import com.genflowly.repository.ShareRepository
import com.genflowly.utils.HeapWeight
import io.ktor.client.request.get
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.time.Instant
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

/**
 * Conversations past what an instance reads at once, on DynamoDB Local through the real routes,
 * services and repositories: opened without an account, copied, added to and synced to a Mac. The
 * limits are small so the tests are quick; `heap/ConversationHeapTest` runs the real ones (UA-799).
 */
@Tag("contract")
class ConversationLimitsTest {

    private val mib = 1024L * 1024
    private val limits = ConversationLimits(
        readHeapBytes = 11 * mib, messages = 10, pullPageHeapBytes = 1 * mib, pullPageReadBytes = 2 * mib, forkBytesPerHour = 3 * mib,
    )

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ConversationLimitsTest")
    private val sequence = BuildSyncSequenceRepository(ddb, logger, now = SequenceClock())
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val fixture = AgentSpecFixture()
    private var now: Instant = Instant.now()

    /** The services over the same tables with [limits], as one instance wires them. */
    private inner class Instance(val limits: ConversationLimits, client: DynamoDbClient = ddb, watched: Boolean = false) {
        val reads = ConversationReads(limits)
        val conversations = ConversationRepository(client, logger, mockk(relaxed = true), sequence, reads).let { if (watched) spyk(it) else it }
        val deletions = mockk<ContentDeletionService>(relaxed = true)
        val service = ConversationService(
            conversations, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(listOf("forbiddenword"))
        )
        val management = ConversationManagementService(
            service, conversations, shares, projects, mockk(relaxed = true), mockk(relaxed = true) { coEvery { mayShareWith(any(), any()) } returns true },
            mockk(), mockk(), deletions, mockk(), mockk(relaxed = true), ContentFilter(listOf("forbiddenword")), reads = reads,
        )
        val sync = BuildSyncService(
            conversations, projects, mockk(), management, fixture.graphRepo, fixture.graphService, fixture.specService, sequence,
            CodingAuditRepository(ddb, logger, { _, _ -> null }), clock = { now },
        )
    }

    private val unlimited = Instance(ConversationLimits())
    private val limited = Instance(limits)
    private val ada = "CU-ada"
    private val reader = "CU-reader"

    @BeforeEach
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
        CUSTOMER_PREFERENCES_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE, CONTEXT_SNAPSHOTS_TABLE, CUSTOMER_MEMORY_TABLE,
        ENTITY_VERSIONS_TABLE, CUSTOMER_USAGE_TABLE,
    )

    private fun text(i: Int, size: Int = 200_000) = "$i — " + "x".repeat(size)

    /** A conversation of [messages] messages of 200 KB, a chain of turns whose ids sort in no useful order. */
    private suspend fun conversation(id: String, messages: Int, space: Space = Space.CHAT, size: Int = 200_000, last: String? = null): List<String> {
        val conversations = unlimited.conversations
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP", space = space))
        val ids = List(messages) { UUID.randomUUID().toString() }
        ids.forEachIndexed { i, messageId ->
            conversations.createMessage(
                Message(
                    messageId = messageId, conversationId = id, text = if (i == messages - 1 && last != null) last else text(i, size), client = "REACT_APP",
                    role = if (i % 2 == 0) "user" else "assistant", customerId = ada, sequence = i, systemPrompt = "", aiConfig = emptyList(),
                    previousMessageId = ids.getOrNull(i - 1), createdAt = Instant.now().toString(),
                ),
                // A copy counts no usage: the mock that would count it keeps every message it is given.
                preserveCreatedAt = true,
            )
        }
        return ids
    }

    private fun read(instance: Instance, conversationId: String, check: suspend (HttpResponse) -> Unit) = testApplication {
        application { configureRequestErrors() }
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerGetConversationRoutes(mockk(relaxed = true), instance.service, instance.reads) }
        check(client.get("/api/v1/chat?conversationId=$conversationId"))
        assertEquals(0L, instance.reads.inUse, "nothing stays held")
    }

    private fun refusal(message: ConversationMessage, block: suspend () -> Unit) {
        val e = assertFailsWith<ConversationRefusedException> { runBlocking { block() } }
        assertEquals(message, e.serverMessage)
    }

    // ─── Opening ──────────────────────────────────────────────────────────────

    @Test
    fun `a public link to a conversation over the limit opens its newest turns that fit, and one of a few MB opens whole`() = runBlocking<Unit> {
        conversation("long", 20)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)

        read(limited, "long") { response ->
            assertEquals(HttpStatusCode.OK, response.status)
            val body = Json.parseToJsonElement(response.bodyAsText()).jsonObject
            val before = body["older"]!!.jsonObject["turns"]!!.jsonPrimitive.content.toInt()
            assertTrue(before in 1..9, "$before turns left out")
            assertEquals((before * 2 until 20 step 2).map { text(it) }, body["promptAndResponseList"]!!.jsonArray.map { it.jsonObject["prompt"]!!.jsonObject["prompt"]!!.jsonPrimitive.content })
        }
        read(unlimited, "long") { response ->
            assertEquals(HttpStatusCode.OK, response.status)
            val pairs = Json.parseToJsonElement(response.bodyAsText()).jsonObject["promptAndResponseList"]!!.jsonArray.map { it.jsonObject }
            assertEquals((0 until 20 step 2).map { text(it) }, pairs.map { it["prompt"]!!.jsonObject["prompt"]!!.jsonPrimitive.content })
            assertEquals((1 until 20 step 2).map { text(it) }, pairs.map { it["responses"]!!.jsonArray.single().jsonObject["text"]!!.jsonPrimitive.content })
        }
    }

    @Test
    fun `an over-long conversation stops being read at the limit, not at its end`() = runBlocking<Unit> {
        conversation("long", 30)
        val pages = mutableListOf<Int>()
        val counting = spyk(ddb)
        every { counting.query(any<QueryRequest>()) } answers {
            ddb.query(firstArg<QueryRequest>()).also { if (firstArg<QueryRequest>().tableName() == MESSAGE_TABLE && firstArg<QueryRequest>().indexName() == null) pages += it.count() }
        }
        val conversations = ConversationRepository(counting, logger, mockk(), reads = limited.reads)
        val service = ConversationService(conversations, shares, mockk(relaxed = true), projects, mockk(relaxed = true), ContentFilter(emptyList()))

        assertNotNull(service.getConversationHistory("long", ada).older)
        assertTrue(pages.size in 3..5, "read $pages of 30")
        assertEquals(0L, limited.reads.inUse)

        val read = pages.size
        assertNotNull(service.getConversationHistory("long", ada).older)
        assertEquals(read, pages.size, "asked again, it isn't read whole again")
    }

    // ─── Copying ──────────────────────────────────────────────────────────────

    @Test
    fun `a reader of a public link can't copy more than a conversation may hold, nor more than the hour's quota`() = runBlocking<Unit> {
        val ids = conversation("long", 12)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)

        refusal(ConversationMessage.CONVERSATION_FORK_TOO_LARGE) { limited.management.forkConversation("long", ids.last(), reader) }
        assertEquals(emptyList(), limited.conversations.getConversationsByCustomerPaginated(reader, pageSize = 10).conversations)

        val fork = limited.management.forkConversation("long", ids[4], reader)
        val copies = unlimited.conversations.storedMessages(fork.conversationId).sortedBy { it.sequence }
        assertEquals((0..4).map { text(it) }, copies.map { it.text })
        assertEquals(ids.take(5), copies.map { it.forkedFromMessageId })
        assertEquals(listOf("") + copies.dropLast(1).map { it.messageId }, copies.map { it.previousMessageId })

        limited.management.forkConversation("long", ids[4], reader)
        refusal(ConversationMessage.CONVERSATION_FORK_LIMIT) { limited.management.forkConversation("long", ids[4], reader) }
        limited.management.forkConversation("long", ids[4], ada)
        assertEquals(0L, limited.reads.inUse)

        repeat(12) { runCatching { limited.management.forkConversation("long", ids.last(), "CU-prober") } }
        refusal(ConversationMessage.CONVERSATION_FORK_LIMIT) { limited.management.forkConversation("long", ids.last(), "CU-prober") }
    }

    @Test
    fun `a chat larger than the hour's quota is too large to copy, however long one waits, and a part of it isn't`() = runBlocking<Unit> {
        val ids = conversation("long", 9)
        val instance = Instance(limits.copy(forkBytesPerHour = 3 * mib / 2))
        assertEquals("CONVERSATION_FORK_TOO_LARGE", instance.forks(ids.last(), ada))
        val anHourLater = Instance(limits.copy(forkBytesPerHour = 3 * mib / 2))
        assertEquals("forked", anHourLater.forks(ids[3], ada))
    }

    @Test
    fun `a try reads only what it would copy, no more than may be copied, and tries that are refused end too`() = runBlocking<Unit> {
        val ids = conversation("long", 60, size = 100_000)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)
        val instance = Instance(limits.copy(messages = 100), watched = true)
        val sized = mutableListOf<List<String>>()
        coEvery { instance.conversations.getStoredBytes("long", capture(sized)) } coAnswers { unlimited.conversations.getStoredBytes("long", secondArg()) }

        assertEquals("forked", instance.forks(ids[2], ada))
        assertEquals(listOf(ids.take(3)), sized)

        sized.clear()
        // 60 messages take 6 MB, 25 of them 2.5, and an hour's copies 3.
        assertEquals(List(2) { "CONVERSATION_FORK_TOO_LARGE" } + List(4) { "CONVERSATION_FORK_LIMIT" }, List(6) { instance.forks(ids.last(), reader) })
        assertEquals(List(2) { listOf(ids.take(25), ids.subList(25, 50)) }.flatten(), sized)
        coVerify(exactly = 1) { instance.conversations.createForkedConversation(any(), any(), any(), any(), any()) }
        coVerify(exactly = 1) { instance.conversations.getMessages("long", any()) }
    }

    @Test
    fun `what a fork keeps of its source while it copies is counted`() = runBlocking<Unit> {
        val ids = conversation("long", 9, size = 1_000)
        val instance = Instance(limits, watched = true)
        var held = 0L
        coEvery { instance.conversations.createCopies(any(), any()) } coAnswers { held = instance.reads.inUse; unlimited.conversations.createCopies(firstArg(), secondArg()) }
        assertEquals("forked", instance.forks(ids[2], ada))
        val listed = unlimited.conversations.messageHeads("long", usageOf = "").toList()
        assertEquals(9, listed.size)
        assertEquals(ConversationReads.PAGE_HEAP_BYTES + listed.sumOf(HeapWeight::ofHead) + 3 * 400, held)
        assertEquals(0L, instance.reads.inUse)
    }

    private suspend fun Instance.forks(at: String, customer: String): String =
        try { management.forkConversation("long", at, customer); "forked" } catch (e: ConversationRefusedException) { e.serverMessage.name }

    @Test
    fun `a fork refused for want of room leaves no chat, and counts only for what it read`() = runBlocking<Unit> {
        val ids = conversation("long", 5)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)
        val instance = Instance(limits.copy(forkBytesPerHour = 5 * mib / 2, wait = 20.milliseconds), watched = true)
        /** Runs [block] while another request of the reader's holds all of their share. */
        suspend fun crowded(block: suspend () -> Unit) {
            val held = CompletableDeferred<Unit>()
            val done = CompletableDeferred<Unit>()
            val another = launch { instance.reads.leased(reader) { instance.reads.current()!!.hold(instance.reads.limits.clientBudgetBytes - instance.reads.inUse); held.complete(Unit); done.await() } }
            held.await()
            block()
            done.complete(Unit)
            another.join()
        }
        crowded { repeat(10) { assertEquals("SERVER_BUSY", instance.forks(ids.last(), reader)) } }
        // The share is taken between the index and the copy.
        repeat(2) {
            val indexed = CompletableDeferred<Unit>()
            val go = CompletableDeferred<Unit>()
            coEvery { instance.conversations.getStoredBytes("long", any()) } coAnswers { unlimited.conversations.getStoredBytes("long", secondArg()).also { indexed.complete(Unit); go.await() } }
            val fork = async { instance.forks(ids.last(), reader) }
            indexed.await()
            crowded { go.complete(Unit); assertEquals("SERVER_BUSY", fork.await()) }
        }
        coVerify(exactly = 0) { instance.conversations.createForkedConversation(any(), any(), any(), any(), any()) }

        assertEquals(emptyList(), instance.conversations.getConversationsByCustomerPaginated(reader, pageSize = 10).conversations)
        assertEquals("forked", instance.forks(ids.last(), reader))
        assertEquals("CONVERSATION_FORK_LIMIT", instance.forks(ids.last(), reader), "one copy was made, and it counts")
    }

    @Test
    fun `a fork that fails before it writes is deleted, and counts only for what it read`() = runBlocking<Unit> {
        val ids = conversation("long", 5)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)
        val failing = spyk(ddb)
        val instance = Instance(limits.copy(forkBytesPerHour = 3 * mib), failing)
        every { failing.batchGetItem(match<BatchGetItemRequest> { it.requestItems().getValue(MESSAGE_TABLE).projectionExpression() == null }) } throws IllegalStateException("the table is gone")
        val deleted = mutableListOf<String>()
        coEvery { instance.deletions.requestConversationDeletion(reader, capture(deleted), "long") } returns Unit

        repeat(3) { assertFailsWith<IllegalStateException> { instance.management.forkConversation("long", ids.last(), reader) } }

        assertEquals(deleted.toSet(), unlimited.conversations.getConversationsByCustomerPaginated(reader, pageSize = 10).conversations.map { it.conversationId }.toSet(), "each half-made chat")
        assertEquals(3, deleted.size)
        assertEquals(0L, instance.reads.inUse)

        every { failing.batchGetItem(any<BatchGetItemRequest>()) } answers { ddb.batchGetItem(firstArg<BatchGetItemRequest>()) }
        assertEquals("forked", instance.forks(ids.last(), reader), "three whole copies would have used the hour's 3 MB up")
    }

    @Test
    fun `tries that fail on the way end with the quota, since each counts for what it wrote and measured`() = runBlocking<Unit> {
        // 50 messages of 100 KiB, as DynamoDB counts them, in two batches; one of the second is deleted while they are copied.
        val ids = conversation("long", 50, size = 100_000)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)
        // A try counts for 256 KiB, the first batch and a quarter of both, 4006 KiB: with nothing given back only one would go in the first
        // case, and with the quarter given back three in the second.
        for (quota in listOf(19 * mib / 2, 11 * mib)) {
            val instance = Instance(limits.copy(messages = 100, forkBytesPerHour = quota), watched = true)
            var written = 0
            coEvery { instance.conversations.getMessages("long", any()) } coAnswers { unlimited.conversations.getMessages("long", secondArg()).filter { it.messageId != ids[25] } }
            coEvery { instance.conversations.createCopies(any(), any()) } coAnswers { written += secondArg<List<Message>>().size }
            assertEquals(List(2) { "SERVER_BUSY" } + List(4) { "CONVERSATION_FORK_LIMIT" }, List(6) { instance.forks(ids.last(), reader) }, "$quota")
            assertEquals(2 * 25, written)
        }
    }

    @Test
    fun `a write that fails counts, since it may have stored a part`() = runBlocking<Unit> {
        val ids = conversation("long", 5)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)
        val instance = Instance(limits.copy(forkBytesPerHour = 2 * mib), watched = true)
        coEvery { instance.conversations.createCopies(any(), any()) } throws IllegalStateException("the table is gone")
        assertFailsWith<IllegalStateException> { instance.forks(ids.last(), reader) }
        assertEquals("CONVERSATION_FORK_LIMIT", instance.forks(ids.last(), reader))
    }

    @Test
    fun `a chat whose messages fill their rows can be copied, and only those copies don't name their source`() = runBlocking<Unit> {
        for (space in Space.entries) {
            val chat = UUID.randomUUID().toString()
            unlimited.conversations.createConversation(Conversation(conversationId = chat, customerId = ada, client = "REACT_APP", space = space))
            suspend fun insert(sequence: Int, role: String, text: String, previous: String) = Message(
                messageId = UUID.randomUUID().toString(), conversationId = chat, text = text, client = "MAC_APP", role = role, customerId = ada, sequence = sequence,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = previous, createdAt = "2026-01-01T00:00:00Z",
            ).let { assertTrue(unlimited.conversations.insertSyncedMessage(ada, it, space)); it.messageId }
            /** A message of a Mac with the longest text DynamoDB takes. */
            suspend fun full(sequence: Int, role: String, previous: String): String {
                for (size in 409_300 downTo 409_000) return try { insert(sequence, role, "x".repeat(size), previous) } catch (e: DynamoDbException) { continue }
                error("DynamoDB took none of them")
            }
            val small = insert(0, "user", "hello", "")
            val reply = full(1, "assistant", small)
            val prompt = full(2, "user", reply)

            val fork = unlimited.management.forkConversation(chat, prompt, ada).conversationId
            val copies = unlimited.conversations.storedMessages(fork).sortedBy { it.sequence }
            val source = unlimited.conversations.storedMessages(chat).sortedBy { it.sequence }
            assertEquals(listOf(small, reply, prompt), source.map { it.messageId }, "$space")
            assertEquals(source.map { it.text }, copies.map { it.text }, "$space")
            assertEquals(listOf(small, null, null), copies.map { it.forkedFromMessageId }, "$space")
            assertEquals(listOf("") + copies.dropLast(1).map { it.messageId }, copies.map { it.previousMessageId }, "$space")
            if (space == Space.BUILD) assertEquals(1, copies.map { it.syncSeq }.distinct().size, "numbered together, for the Mac's next pull")
            // And a copy can be copied.
            val again = unlimited.management.forkConversation(fork, copies.last().messageId, ada).conversationId
            assertEquals(source.map { it.text.length }, unlimited.conversations.storedMessages(again).sortedBy { it.sequence }.map { it.text.length })
        }
    }

    @Test
    fun `a build chat's copies get their number in the sync, however little their rows have left`() = runBlocking<Unit> {
        suspend fun chat() = UUID.randomUUID().toString().also {
            unlimited.conversations.createConversation(Conversation(conversationId = it, customerId = ada, client = "MAC_APP", space = Space.BUILD))
        }
        suspend fun insert(conversationId: String, sequence: Int): String = UUID.randomUUID().toString().also { id ->
            assertTrue(unlimited.conversations.insertSyncedMessage(ada, Message(
                messageId = id, conversationId = conversationId, text = "", client = "MAC_APP", role = "user", customerId = ada, sequence = sequence,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = "", createdAt = "2026-01-01T00:00:00Z",
            )))
        }
        /** Two rows with texts of the same length are equally long: the time a row was saved at, which has from 20 to 30 characters, gets all of them. */
        fun fill(conversationId: String, id: String, size: Int) {
            ddb.updateItem {
                it.tableName(MESSAGE_TABLE).key(mapOf("conversationId" to AttributeValue.fromS(conversationId), "messageId" to AttributeValue.fromS(id)))
                    .updateExpression("SET #text = :text, #saved = :saved").expressionAttributeNames(mapOf("#text" to "text", "#saved" to "updatedAt"))
                    .expressionAttributeValues(mapOf(":text" to AttributeValue.fromS("x".repeat(size)), ":saved" to AttributeValue.fromS("2026-01-01T00:00:00.123456789Z")))
            }
        }
        val probes = chat()
        val probe = insert(probes, 0)
        var longest = 409_000
        var tooLong = LARGEST_ROW_BYTES.toInt()
        while (tooLong - longest > 1) {
            val size = (longest + tooLong) / 2
            try { fill(probes, probe, size); longest = size } catch (e: DynamoDbException) { tooLong = size }
        }
        // A copy that names its source is 55 bytes longer, and a number of ten digits 5 bytes longer than one of one digit.
        val chat = chat()
        val ids = listOf(0, 54, 55, 56, 57, 58, 60, 200).mapIndexed { i, shorter -> insert(chat, i).also { fill(chat, it, longest - shorter) } }
        val number = 9_000_000_000
        ddb.updateItem {
            it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf("customerId" to AttributeValue.fromS(ada))).updateExpression("SET $BUILD_SYNC_SEQ_KEY = :n")
                .expressionAttributeValues(mapOf(":n" to AttributeValue.fromN("$number")))
        }

        val fork = unlimited.management.forkConversation(chat, ids.last(), ada).conversationId
        val copies = unlimited.conversations.storedMessages(fork).sortedBy { it.sequence }
        assertEquals(8, copies.size)
        assertTrue(copies.all { (it.syncSeq ?: 0) > number }, "${copies.map { it.syncSeq }}")
        assertEquals(ids.last(), copies.last().forkedFromMessageId)
    }

    // ─── Whose share a read takes ─────────────────────────────────────────────

    @Test
    fun `every read of a conversation's content takes its reader's share, whichever conversation it is`() = runBlocking<Unit> {
        val ids = conversation("a", 2)
        conversation("b", 2)
        val instance = Instance(limits.copy(wait = 20.milliseconds))
        val reads = mapOf<String, suspend (String) -> Unit>(
            "a turn's replies" to { instance.service.getTurnResponses("a", ids[0], it) },
            "the replies that learned a memory" to { instance.service.removeLearnedFact("b", "MEM#1", it) },
            "the check before a share" to { instance.conversations.forEachText("b", it) {} },
        )
        val held = CompletableDeferred<Unit>()
        val done = CompletableDeferred<Unit>()
        val holder = launch { instance.reads.leased(ada) { instance.reads.current()!!.hold(instance.reads.limits.clientBudgetBytes); held.complete(Unit); done.await() } }
        held.await()
        for ((name, read) in reads) {
            assertEquals(GeneralMessage.SERVER_BUSY, assertFailsWith<ConversationRefusedException>(name) { read(ada) }.serverMessage)
            read(reader)
        }
        done.complete(Unit)
        holder.join()
        for (read in reads.values) read(ada)
        assertEquals(0L, instance.reads.inUse)
    }

    // ─── Adding to it ─────────────────────────────────────────────────────────

    @Test
    fun `a conversation past its maximum takes no new turn, on any path, and a smaller one does`() = runBlocking<Unit> {
        conversation("full", 10, size = 10)
        conversation("room", 9, size = 200_000)

        refusal(ConversationMessage.CONVERSATION_FULL) { limited.service.resolveWritableConversationId(ada, "REACT_APP", "full", prompt = "hi") }
        refusal(ConversationMessage.CONVERSATION_FULL) { limited.service.mayEngineRunTurn("full", ada, toStoredPrompt = false) }
        // Someone who may not write to it hears the same of either.
        for (id in listOf("full", "room")) assertEquals(
            ConversationMessage.CONVERSATION_WRITE_FORBIDDEN,
            assertFailsWith<ConversationAccessDeniedException> { limited.service.mayEngineRunTurn(id, "CU-stranger", toStoredPrompt = false) }.serverMessage,
        )
        assertEquals("room", limited.service.resolveWritableConversationId(ada, "REACT_APP", "room", prompt = "hi"), "whatever it stores")
        assertFalse(limited.service.mayEngineRunTurn("room", ada, toStoredPrompt = false), "which is more than the engine may read")
        conversation("small", 9, size = 10)
        assertTrue(limited.service.mayEngineRunTurn("small", ada, toStoredPrompt = false))
    }

    @Test
    fun `the sizes, the newest message and the next number are right without reading any text`() = runBlocking<Unit> {
        val ids = conversation("long", 12)
        assertEquals(ids.last(), limited.service.getLatestMessageId("long", ada))
        assertEquals(ids.last(), limited.service.getLatestMessageId("long", reader), "for who it was shared with too")
        assertTrue(limited.conversations.getStoredBytes("long", ids.take(3)) in 3 * 200_000L..3 * 210_000L)
        assertTrue(limited.conversations.storesMoreThan("long", 12 * 200_000L))
        assertFalse(limited.conversations.storesMoreThan("long", 12 * 215_000L))

        limited.service.addMessageInConversation(
            Message(messageId = "again", conversationId = "long", text = "again", client = "REACT_APP", role = "user", customerId = ada, sequence = 0,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = ids[0])
        )
        assertEquals(12, limited.conversations.getMessage("long", "again")?.sequence)
        limited.service.addMessageInConversation(
            Message(messageId = "lost", conversationId = "long", text = "lost", client = "REACT_APP", role = "user", customerId = ada, sequence = 0,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = "gone")
        )
        assertEquals(13, limited.conversations.getMessage("long", "lost")?.sequence, "one that answers no message there is comes last all the same")
        assertNull(limited.service.getLatestMessageId("none", ada))
    }

    @Test
    fun `what needs a part of the messages finds it on every page`() = runBlocking<Unit> {
        val ids = conversation("long", 12)
        val conversations = unlimited.conversations
        suspend fun reply(id: String, vendor: AIVendor) = conversations.createMessage(
            Message(messageId = id, conversationId = "long", text = "answer $id", client = "REACT_APP", role = "assistant", customerId = ada, sequence = 20,
                systemPrompt = "secret", aiConfig = listOf(AIConfig(vendor, "m")), previousMessageId = ids[2], activityJson = "[]", learnedFactsJson = "[{\"memoryId\":\"MEM#1\"}]")
        )
        reply("zz-last", AIVendor.CLAUDE)
        reply("00-first", AIVendor.OPENAI)

        val answers = limited.service.getTurnResponses("long", ids[2], ada)
        assertEquals(setOf("zz-last", "00-first", ids[3]), answers.map { it.messageId }.toSet())
        assertTrue(answers.all { it.activityJson == null && it.systemPrompt.isEmpty() })
        assertEquals(setOf("zz-last", "00-first"), limited.conversations.getLearnedFactsNaming("long", "MEM#1", ada).keys)
        assertEquals(emptySet(), limited.conversations.getLearnedFactsNaming("long", "MEM#2", ada).keys)
        assertEquals(listOf("CLAUDE", "OPENAI"), limited.conversations.getConversationsByCustomerPaginated(ada, pageSize = 5).conversations.single().vendors)

        val tail = limited.service.getThreadTail("long", ids.last(), ada, keep = 3, maxChars = 10)
        assertEquals(12 to ids.takeLast(3), tail.size to tail.messages.map { it.messageId })
        assertEquals(listOf(9, 10, 11).map { text(it).take(10) }, tail.messages.map { it.text })
        assertEquals(0L, limited.reads.inUse)
    }

    @Test
    fun `sharing checks the text of the last page too`() = runBlocking<Unit> {
        conversation("clean", 12)
        conversation("bad", 12, last = "forbiddenword")
        limited.management.shareConversation("clean", reader, ada, ShareRole.VIEW)
        assertFailsWith<ContentBlockedException> { limited.management.shareConversation("bad", reader, ada, ShareRole.VIEW) }
    }

    // ─── A Mac's sync ─────────────────────────────────────────────────────────

    private fun JsonObject.rows(table: String) = this[table]!!.jsonArray.map { it.jsonObject }
    private fun JsonObject.field(name: String) = this[name]!!.jsonPrimitive.content

    /** Every page from [since] as an installed Mac pulls: on from each cursor until there is no more, a message kept the first time it comes. */
    private suspend fun pullAll(since: String? = null, between: suspend (Map<String, Int>) -> Unit = {}): Pair<Map<String, List<JsonObject>>, String> {
        val byConversation = linkedMapOf<String, LinkedHashMap<String, JsonObject>>()
        var cursor = since
        var pages = 0
        while (true) {
            val page = limited.reads.leased("mac") { limited.sync.pull(ada, cursor, 200, spaces = setOf(Space.BUILD, Space.CHAT)) }
            assertEquals(0L, limited.reads.inUse)
            assertTrue(page.toString().length < 3 * mib, "a page of ${page.toString().length}")
            page.rows("conversations").forEach { byConversation.getOrPut(it.field("id")) { linkedMapOf() } }
            page.rows("messages").forEach { m -> byConversation.getValue(m.field("conversationId")).putIfAbsent(m.field("id"), m) }
            val before = cursor
            cursor = page.field("cursor")
            if (!page.field("hasMore").toBoolean()) break
            assertNotEquals(before, cursor, "a page that doesn't move the cursor would come for ever")
            assertTrue(++pages < 200, "still pulling")
            between(byConversation.mapValues { it.value.size })
        }
        return byConversation.mapValues { it.value.values.toList() } to cursor!!
    }

    private fun assertWhole(expected: List<String>, pulled: List<JsonObject>?) {
        val messages = pulled.orEmpty().sortedBy { it.field("sequence").toInt() }
        assertEquals(expected, messages.map { it.field("id") })
        assertEquals(expected.indices.map { text(it) }, messages.map { it.field("text") })
    }

    @Test
    fun `a Mac's first pull gets conversations of any size whole, over several pages, and the ones around them`() = runBlocking<Unit> {
        val build = conversation("build-long", 20, Space.BUILD)
        val chat = conversation("chat-long", 20)
        val small = conversation("chat-small", 2)
        val smallBuild = conversation("build-small", 2, Space.BUILD)

        val (pulled, _) = pullAll()

        assertEquals(setOf("build-long", "chat-long", "chat-small", "build-small"), pulled.keys)
        assertWhole(build, pulled["build-long"])
        assertWhole(chat, pulled["chat-long"])
        assertWhole(small, pulled["chat-small"])
        assertWhole(smallBuild, pulled["build-small"])
    }

    @Test
    fun `a conversation written to while it is being pulled still comes whole`() = runBlocking<Unit> {
        val chat = conversation("chat-long", 20)
        val build = conversation("build-long", 20, Space.BUILD)
        // Newer than the long ones: the pull is past them when a long one, written to, moves ahead of them.
        conversation("build-newer", 2, Space.BUILD)
        conversation("chat-newer", 2)
        // Far enough on that the changes after the history bring no old message again.
        now = Instant.now().plusSeconds(3600)
        val touched = mutableSetOf<String>()
        val (pulled, _) = pullAll { got ->
            for (id in listOf("chat-long", "build-long")) if ((got[id] ?: 0) in 5..15 && touched.add(id)) unlimited.conversations.touchConversation(ada, id)
        }
        assertEquals(setOf("chat-long", "build-long"), touched)
        assertWhole(chat, pulled["chat-long"])
        assertWhole(build, pulled["build-long"])
    }

    private fun push(id: String, conversationId: String, parent: String?, size: Int = 200_000, i: Int = 0) =
        """{"id":"$id","conversationId":"$conversationId","role":"user","text":"${text(i, size)}","previousMessageId":${parent?.let { "\"$it\"" } ?: "null"},"createdAt":"${Instant.now()}"}"""

    private fun conversationRow(id: String) = """{"id":"$id","title":"T","createdAt":"${Instant.now()}","updatedAt":"${Instant.now()}"}"""

    private fun body(conversations: List<String>, messages: List<String>) =
        Json.parseToJsonElement("""{"conversations":[${conversations.joinToString(",")}],"messages":[${messages.joinToString(",")}]}""").jsonObject

    /**
     * Two conversations changed, one's messages numbered before the other's row: the page that ends
     * between them must not take the lower number for read.
     */
    @Test
    fun `a later pull carries every changed message, whatever page its conversation falls on`() = runBlocking<Unit> {
        val (a, b) = List(2) { UUID.randomUUID().toString() }
        unlimited.sync.push(ada, body(listOf(conversationRow(a), conversationRow(b)), emptyList()))
        val (_, cursor) = pullAll()

        val early = List(4) { UUID.randomUUID().toString() }
        val between = List(6) { UUID.randomUUID().toString() }
        val late = UUID.randomUUID().toString()
        unlimited.sync.push(ada, body(emptyList(), early.mapIndexed { i, id -> push(id, b, early.getOrNull(i - 1), i = i) }))
        unlimited.sync.push(ada, body(emptyList(), between.mapIndexed { i, id -> push(id, a, between.getOrNull(i - 1), i = i) }))
        unlimited.sync.push(ada, body(emptyList(), listOf(push(late, b, early.last(), i = 4))))

        val (pulled, _) = pullAll(cursor)

        assertWhole(between, pulled[a])
        assertWhole(early + late, pulled[b])
    }

    /** A message id that sorts at [place] among those of [conversation]. */
    private fun idAt(place: String) = place + UUID.randomUUID().toString().drop(place.length)

    /**
     * The page stopped inside the conversation, by message id: one added since can sort before that
     * place, and the cursor passes its number with the rest (UA-799).
     */
    @Test
    fun `a message added between two pages of its conversation's changes is not passed over`() = runBlocking<Unit> {
        val c = UUID.randomUUID().toString()
        unlimited.sync.push(ada, body(listOf(conversationRow(c)), emptyList()))
        val (_, cursor) = pullAll()
        val ids = List(12) { idAt("%02x".format(it + 16)) }
        unlimited.sync.push(ada, body(emptyList(), ids.mapIndexed { i, id -> push(id, c, ids.getOrNull(i - 1), i = i) }))

        val added = mutableListOf<String>()
        val (pulled, after) = pullAll(cursor) { got ->
            // On every page but the last few, one that sorts before it all and one that sorts after.
            if (added.size < 6) for (place in listOf("00", "ff")) {
                val id = idAt(place)
                assertEquals(emptyList(), unlimited.sync.push(ada, body(emptyList(), listOf(push(id, c, added.lastOrNull() ?: ids.last(), 20, 12 + added.size)))).rejected)
                added += id
            }
            assertTrue(got.isNotEmpty())
        }
        assertEquals(6, added.size)
        assertEquals((ids + added).toSet(), pulled.getValue(c).map { it.field("id") }.toSet())
        assertEquals(emptyMap(), pullAll(after).first, "and nothing comes twice in a later pull")
    }

    @Test
    fun `a Chat message added between two pages of its conversation's changes is not passed over`() = runBlocking<Unit> {
        conversation("chat", 2)
        now = Instant.now()
        val (_, cursor) = pullAll()
        val conversations = unlimited.conversations
        suspend fun add(id: String, i: Int, size: Int = 200_000) {
            conversations.createMessage(Message(messageId = id, conversationId = "chat", text = text(i, size), client = "REACT_APP", role = "user", customerId = ada, sequence = i,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = null, createdAt = Instant.now().toString()), preserveCreatedAt = true)
            conversations.touchConversation(ada, "chat")
        }
        val ids = List(12) { idAt("%02x".format(it + 16)) }
        ids.forEachIndexed { i, id -> add(id, i + 2) }

        val added = mutableListOf<String>()
        val (pulled, after) = pullAll(cursor) { if (added.size < 2) { val id = idAt("00"); add(id, 20 + added.size, 20); added += id; now = Instant.now().plusSeconds(3600) } }

        assertEquals(2, added.size)
        assertTrue(pulled.getValue("chat").map { it.field("id") }.containsAll(ids + added), "missing ${(ids + added) - pulled.getValue("chat").map { it.field("id") }.toSet()}")
        assertEquals(emptyMap(), pullAll(after).first, "the watermark is past all of it")
    }

    @Test
    fun `a push into a full conversation keeps those messages on the Mac with a code, and takes the rest`() = runBlocking<Unit> {
        val (full, other) = List(2) { UUID.randomUUID().toString() }
        val ids = List(12) { UUID.randomUUID().toString() }
        val alone = UUID.randomUUID().toString()

        val result = limited.sync.push(
            ada, body(listOf(conversationRow(full), conversationRow(other)), ids.mapIndexed { i, id -> push(id, full, ids.getOrNull(i - 1), 200_000, i) } + push(alone, other, null, 10))
        )

        // The first has the number 1.
        assertEquals(ids.drop(9).map { it to SyncMessage.SYNC_CONVERSATION_FULL }, result.rejected.map { it.id to it.code })
        assertEquals(ids.take(9).toSet(), unlimited.conversations.storedMessages(full).map { it.messageId }.toSet())
        assertEquals(listOf(alone), unlimited.conversations.storedMessages(other).map { it.messageId })

        val again = limited.sync.push(ada, body(emptyList(), listOf(push(UUID.randomUUID().toString(), full, ids[4]))))
        assertEquals(listOf(SyncMessage.SYNC_CONVERSATION_FULL), again.rejected.map { it.code })
    }
}
