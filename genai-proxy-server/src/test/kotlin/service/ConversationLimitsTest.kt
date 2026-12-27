package com.genflowly.service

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
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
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
import io.mockk.every
import io.mockk.mockk
import java.time.Instant
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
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
        readHeapBytes = 3 * mib, storedBytes = 1 * mib, pullPageHeapBytes = 1 * mib, pullPageReadBytes = 2 * mib, forkBytesPerHour = 3 * mib,
    )

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ConversationLimitsTest")
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val fixture = AgentSpecFixture().also { f -> coEvery { f.graphRepo.listCustomerGraphRows(any()) } returns emptyList() }
    private var now: Instant = Instant.now()

    /** The services over the same tables with [limits], as one instance wires them. */
    private inner class Instance(val limits: ConversationLimits) {
        val reads = ConversationReads(limits)
        val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, reads)
        val service = ConversationService(
            conversations, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(listOf("forbiddenword"))
        )
        val management = ConversationManagementService(
            service, conversations, shares, projects, mockk(relaxed = true), mockk(relaxed = true) { coEvery { mayShareWith(any(), any()) } returns true },
            mockk(), mockk(), mockk(), mockk(), mockk(relaxed = true), ContentFilter(listOf("forbiddenword")), reads = reads,
        )
        val sync = BuildSyncService(
            conversations, projects, mockk(), management, fixture.graphRepo, fixture.graphService, fixture.specService, sequence,
            CodingAuditRepository(ddb, logger), clock = { now },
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
    fun `a public link to a conversation over the limit is refused with a code, and one of a few MB opens whole`() = runBlocking<Unit> {
        conversation("long", 20)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)

        read(limited, "long") { response ->
            assertEquals(HttpStatusCode.PayloadTooLarge, response.status)
            val body = Json.parseToJsonElement(response.bodyAsText()).jsonObject
            assertEquals("CONVERSATION_TOO_LARGE", body["code"]!!.jsonPrimitive.content)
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
        val counting = mockk<DynamoDbClient> { every { query(any<QueryRequest>()) } answers { ddb.query(firstArg<QueryRequest>()).also { pages += it.count() } } }
        val conversations = ConversationRepository(counting, logger, mockk(), reads = limited.reads)

        refusal(ConversationMessage.CONVERSATION_TOO_LARGE) { conversations.getMessagesForConversation("long") }
        assertTrue(pages.size in 2..4, "read $pages of 30")
        assertEquals(0L, limited.reads.inUse)

        val read = pages.size
        refusal(ConversationMessage.CONVERSATION_TOO_LARGE) { conversations.getMessagesForConversation("long") }
        assertEquals(read, pages.size, "asked again, it isn't read again")
    }

    // ─── Copying ──────────────────────────────────────────────────────────────

    @Test
    fun `a reader of a public link can't copy more than a conversation may hold, nor more than the hour's quota`() = runBlocking<Unit> {
        val ids = conversation("long", 12)
        shares.shareConversationWithCustomer("long", "PUBLIC", ada, ShareRole.VIEW)

        refusal(ConversationMessage.CONVERSATION_FULL) { limited.management.forkConversation("long", ids.last(), reader) }
        assertEquals(emptyList(), limited.conversations.getConversationsByCustomerPaginated(reader, pageSize = 10).conversations)

        val fork = limited.management.forkConversation("long", ids[4], reader)
        val copies = unlimited.conversations.getMessagesForConversation(fork.conversationId).sortedBy { it.sequence }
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

    // ─── Adding to it ─────────────────────────────────────────────────────────

    @Test
    fun `a conversation past its maximum takes no new turn, on any path, and a smaller one does`() = runBlocking<Unit> {
        conversation("full", 6)
        conversation("room", 4)

        refusal(ConversationMessage.CONVERSATION_FULL) { limited.service.resolveWritableConversationId(ada, "REACT_APP", "full", prompt = "hi") }
        refusal(ConversationMessage.CONVERSATION_FULL) { limited.service.requireRoomForTurn("full", ada) }
        limited.service.requireRoomForTurn("full", "CU-stranger")
        assertEquals("room", limited.service.resolveWritableConversationId(ada, "REACT_APP", "room", prompt = "hi"))
        limited.service.requireRoomForTurn("room", ada)
    }

    @Test
    fun `the size, the newest message and the next number are right without reading any text`() = runBlocking<Unit> {
        val ids = conversation("long", 12)
        val extent = limited.conversations.getExtent("long")
        assertEquals(ids.last() to 11, extent.latestMessageId to extent.latestSequence)
        assertTrue(extent.storedBytes in 12 * 200_000L..12 * 215_000L, "${extent.storedBytes}")
        val index = limited.conversations.getMessageIndex("long", sized = true)
        assertEquals(ids.toSet(), index.refs.map { it.messageId }.toSet())
        assertTrue(index.refs.sumOf { it.storedBytes } in 12 * 200_000L..12 * 201_000L, "${index.refs.sumOf { it.storedBytes }}")

        limited.service.addMessageInConversation(
            Message(messageId = "again", conversationId = "long", text = "again", client = "REACT_APP", role = "user", customerId = ada, sequence = 0,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = ids[0])
        )
        assertEquals(12, limited.conversations.getMessage("long", "again")?.sequence)
        assertNull(limited.conversations.getExtent("none").latestMessageId)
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

        val answers = limited.service.getTurnResponses("long", ids[2])
        assertEquals(setOf("zz-last", "00-first", ids[3]), answers.map { it.messageId }.toSet())
        assertTrue(answers.all { it.activityJson == null && it.systemPrompt.isEmpty() })
        assertEquals(setOf("zz-last", "00-first"), limited.conversations.getLearnedFactsNaming("long", "MEM#1").keys)
        assertEquals(emptySet(), limited.conversations.getLearnedFactsNaming("long", "MEM#2").keys)
        assertEquals(listOf("CLAUDE", "OPENAI"), limited.conversations.getConversationsByCustomerPaginated(ada, pageSize = 5).conversations.single().vendors)

        val tail = limited.service.getThreadTail("long", ids.last(), keep = 3, maxChars = 10)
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
            assertNotEquals(cursor, page.field("cursor"), "a page that doesn't move the cursor would come for ever")
            cursor = page.field("cursor")
            if (!page.field("hasMore").toBoolean()) break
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

    @Test
    fun `a push into a full conversation keeps those messages on the Mac with a code, and takes the rest`() = runBlocking<Unit> {
        val (full, other) = List(2) { UUID.randomUUID().toString() }
        val ids = List(8) { UUID.randomUUID().toString() }
        fun size(i: Int) = if (i == 7) 10 else 200_000
        val alone = UUID.randomUUID().toString()

        val result = limited.sync.push(
            ada, body(listOf(conversationRow(full), conversationRow(other)), ids.mapIndexed { i, id -> push(id, full, ids.getOrNull(i - 1), size(i), i) } + push(alone, other, null, 10))
        )

        assertEquals(ids.drop(5).map { it to SyncMessage.SYNC_CONVERSATION_FULL }, result.rejected.map { it.id to it.code }, "the last one would fit, but answers one that stayed")
        assertEquals(ids.take(5).toSet(), unlimited.conversations.getMessagesForConversation(full).map { it.messageId }.toSet())
        assertEquals(listOf(alone), unlimited.conversations.getMessagesForConversation(other).map { it.messageId })
        assertTrue(unlimited.conversations.getExtent(full).storedBytes <= limits.storedBytes + 8 * 1024)

        val again = limited.sync.push(ada, body(emptyList(), listOf(push(UUID.randomUUID().toString(), full, ids[4]))))
        assertEquals(listOf(SyncMessage.SYNC_CONVERSATION_FULL), again.rejected.map { it.code })
    }
}
