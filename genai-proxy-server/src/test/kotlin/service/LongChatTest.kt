package com.genflowly.service

import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_SEQUENCE_GSI_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ToolResult
import com.genflowly.models.ShareRole
import com.genflowly.models.retrieval.ConversationMessage as ThreadMessage
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ChatTotalsRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.NEWEST_MESSAGES
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.function.Consumer
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.time.measureTimedValue
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemResponse
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemResponse
import software.amazon.awssdk.services.dynamodb.model.DescribeTableRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import software.amazon.awssdk.services.dynamodb.model.PutRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/** What is added to a chat costs the same however long the chat is (UA-818), on DynamoDB Local. */
@Tag("contract")
class LongChatTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("LongChatTest")
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val fixture = AgentSpecFixture()

    private val ada = "CU-ada"
    private val ben = "CU-ben"
    private val stranger = "CU-stranger"
    private val openai = listOf(AIConfig(AIVendor.OPENAI, "m"))
    private val small = ConversationLimits(readHeapBytes = 3_200_000)

    private val instructions = mockk<InstructionService>(relaxed = true)

    private inner class Instance(client: DynamoDbClient = ddb, limits: ConversationLimits = ConversationLimits()) {
        val reads = ConversationReads(limits)
        val conversations = ConversationRepository(client, logger, mockk(relaxed = true), sequence, reads)
        val service = ConversationService(
            conversations, shares, CustomerProfileRepository(ddb, logger), projects, CustomerBlockRepository(ddb, logger), ContentFilter(emptyList())
        )
        val management = ConversationManagementService(
            service, conversations, shares, projects, mockk(relaxed = true), mockk(), mockk(), mockk(relaxed = true), mockk(),
            mockk(relaxed = true), ContentFilter(emptyList()), reads = reads,
        )
        val sync = BuildSyncService(
            conversations, projects, mockk(), management, fixture.graphRepo, fixture.graphService, fixture.specService, sequence, CodingAuditRepository(ddb, logger, { _, _ -> null }),
        )
        val threads = CopyOnWriteArrayList<List<ThreadMessage>>()
        val orchestrator = orchestratorOver(service, conversations, reads, runMs = 0, snapshots = false, instructions = instructions) { threads += it }

        suspend fun turn(chat: String, after: String?, customer: String = ada, prompt: String = "And then?") =
            orchestrator.processTextGenerateRequest(openai, "", "", prompt, chat, after, "REACT_APP", customer).single()
    }

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
        CUSTOMER_PREFERENCES_TABLE, CONTEXT_SNAPSHOTS_TABLE,
    )

    private fun s(value: String) = AttributeValue.fromS(value)
    private fun n(value: Number) = AttributeValue.fromN(value.toString())

    private fun row(chat: String, id: String, role: String, sequence: Int, text: String, previous: String?) = mapOf(
        "conversationId" to s(chat), "messageId" to s(id), "role" to s(role), "text" to s(text), "client" to s("REACT_APP"), "customerId" to s(ada),
        "systemPrompt" to s(""), "createdAt" to s(Instant.EPOCH.plusSeconds(sequence * 10L).toString()), "sequence" to n(sequence),
        "aiConfig" to AttributeValue.fromL(if (role == "user") emptyList() else listOf(AttributeValue.fromM(mapOf("aiVendor" to s("OPENAI"), "model" to s("m"))))),
    ) + listOfNotNull(previous?.let { "previousMessageId" to s(it) })

    private suspend fun store(chat: String, rows: List<Map<String, AttributeValue>>) {
        Instance().conversations.createConversation(Conversation(conversationId = chat, customerId = ada, client = "REACT_APP"))
        rows.chunked(25).forEach { batch ->
            ddb.batchWriteItem { it.requestItems(mapOf(MESSAGE_TABLE to batch.map { row -> WriteRequest.builder().putRequest(PutRequest.builder().item(row).build()).build() })) }
        }
    }

    /** An id as the Mac app makes them, always the same for [name]; a push takes no others. */
    private fun uuid(name: String): String = UUID.nameUUIDFromBytes(name.toByteArray()).toString().replaceRange(14, 15, "4")

    /** The id of the message [name] of [chat]: `<chat>-<name>`, or a [uuid] in a chat that has one. */
    private fun id(chat: String, name: String) = "$chat-$name".let { if (chat.length == 36) uuid(it) else it }

    /** [turns] turns, whose messages are `p0`, `r0` and so on ([id]), each text of [size] characters. */
    private suspend fun chat(id: String, turns: Int, size: Int = 20): String {
        store(id, (0 until turns).flatMap { t ->
            listOf(
                row(id, id(id, "p$t"), "user", 2 * t, "question $t ".padEnd(size, '.'), if (t == 0) null else id(id, "r${t - 1}")),
                row(id, id(id, "r$t"), "assistant", 2 * t + 1, "answer $t ".padEnd(size, '.'), id(id, "p$t")),
            )
        })
        return id
    }

    /** One turn with [replies] replies of [size] characters after a small one. */
    private suspend fun wideTurn(id: String, replies: Int, size: Int = 20): String {
        store(id, listOf(row(id, id(id, "p0"), "user", 0, "hello", null), row(id, id(id, "r0"), "assistant", 1, "hi", id(id, "p0")), row(id, id(id, "p1"), "user", 2, "question", id(id, "r0"))) +
            List(replies) { row(id, id(id, "a$it"), "assistant", 3 + it, "x".repeat(size), id(id, "p1")) })
        return id
    }

    private fun message(chat: String, id: String, role: String, text: String, previous: String?, author: String = ada) = Message(
        messageId = id, conversationId = chat, text = text, client = "REACT_APP", role = role, customerId = author, sequence = 0, systemPrompt = "",
        aiConfig = if (role == "user") emptyList() else openai, previousMessageId = previous,
    )

    private suspend fun numbersOf(chat: String): Map<String, Int> = Instance().conversations.storedMessages(chat).associate { it.messageId to it.sequence!! }

    // ─── Rows read ────────────────────────────────────────────────────────────

    /** Counts the rows and the bytes of text of the message table that come back from it. */
    private class Counting(ddb: DynamoDbClient) {
        var rows = 0
        var text = 0
        private fun count(items: Collection<Map<String, AttributeValue>>) { rows += items.size; text += items.sumOf { it["text"]?.s()?.length ?: 0 } }
        val client: DynamoDbClient = spyk(ddb).also { client ->
            every { client.query(any<QueryRequest>()) } answers {
                ddb.query(firstArg<QueryRequest>()).also { if (firstArg<QueryRequest>().tableName() == MESSAGE_TABLE) { count(it.items()); rows += it.scannedCount() - it.items().size } }
            }
            every { client.batchGetItem(any<BatchGetItemRequest>()) } answers { ddb.batchGetItem(firstArg<BatchGetItemRequest>()).also { count(it.responses()[MESSAGE_TABLE].orEmpty()) } }
            every { client.getItem(any<GetItemRequest>()) } answers {
                ddb.getItem(firstArg<GetItemRequest>()).also { if (firstArg<GetItemRequest>().tableName() == MESSAGE_TABLE && it.hasItem()) count(listOf(it.item())) }
            }
        }
    }

    @Test
    fun `the rows read for a new message, a whole turn and a push don't grow with the chat`() = runBlocking<Unit> {
        suspend fun read(chat: String, turns: Int): List<Pair<Int, Int>> {
            chat(chat, turns, size = 400)
            shares.shareConversationWithCustomer(chat, ben, ada, ShareRole.EDIT)
            suspend fun of(block: suspend (Instance) -> Unit): Pair<Int, Int> = Counting(ddb).let { counting -> block(Instance(counting.client)); counting.rows to counting.text }
            val last = id(chat, "r${turns - 1}")
            return listOf(
                of { it.service.addMessageInConversation(message(chat, "$chat-new", "user", "And?", last)) },
                of { it.service.addMessageInConversation(message(chat, "$chat-new-reply", "assistant", "So.", "$chat-new")) },
                of { it.service.addMessageInConversation(message(chat, "$chat-ben", "user", "Hm?", "$chat-new-reply", author = ben)) },
                of { it.service.getLatestMessageId(chat, ada) },
                of { it.service.resolveWritableConversationId(ada, "REACT_APP", chat, prompt = "hi") },
                of { it.service.findActiveTurnUserMessage(chat, ada, "another") },
                of { assertEquals(emptyList(), it.sync.push(ada, pushed(chat, id(chat, "mac") to last)).rejected) },
            ).also { assertEquals(2 * turns + 4, numbersOf(chat).size) }
        }
        val short = read(uuid("short"), 40)
        val long = read(uuid("long"), 400)
        assertEquals(short, long)
        assertTrue(long.all { (rows, text) -> rows <= NEWEST_MESSAGES + 5 && text <= 2 * 400 }, "$long")
    }

    @Test
    fun `learning reads the end of a thread and counts the rest without its text`() = runBlocking<Unit> {
        chat("long", 300, size = 5_000)
        val counting = Counting(ddb)
        val tail = Instance(counting.client).service.getThreadTail("long", "long-r299", ada, keep = 6, maxChars = 100)
        assertEquals(600 to (297..299).flatMap { listOf("long-p$it", "long-r$it") }, tail.size to tail.messages.map { it.messageId })
        assertTrue(tail.messages.all { it.text.length == 100 })
        assertEquals(6 * 5_000, counting.text)
        assertEquals(0, Instance().service.getThreadTail("long", "nobody's", ada, keep = 6, maxChars = 100).size)
    }

    @Test
    fun `a turn without a snapshot is sent the newest turns that fit the model, and reads no others`() = runBlocking<Unit> {
        // A model of 1,000,000 tokens, less what the answer, tools and memories take: about 390 of these turns.
        chat("long", 1_000, size = 5_000)
        val counting = Counting(ddb)
        val instance = Instance(counting.client)
        instance.turn("long", "long-r999")
        val sent = instance.threads.single()
        assertEquals("user", sent.first().role)
        assertTrue(sent.first().content.startsWith(LeftOutNote.WITH_SEARCH + "\n\nquestion "), "the model is told that older turns are missing")
        val thread = listOf(sent.first().copy(content = sent.first().content.removePrefix(LeftOutNote.WITH_SEARCH + "\n\n"))) + sent.drop(1)
        assertEquals("And then?", thread.last().content)
        assertEquals("answer 999", thread[thread.size - 2].content.take(10))
        val first = thread.first().content.substringAfter("question ").substringBefore(' ').toInt()
        assertEquals((first..999).flatMap { listOf("question $it", "answer $it") }, thread.dropLast(1).map { it.content.substringBefore(" .") })
        assertTrue(first in 600..720, "from turn $first on")
        assertTrue(counting.text < 4_200_000, "${counting.text} of 10,000,000 characters read")
        assertEquals(0L, instance.reads.inUse)
    }

    // ─── Numbers ──────────────────────────────────────────────────────────────

    /** A client whose index lists only the messages that were there from the start. */
    private fun lagging(): DynamoDbClient = spyk(ddb).also { client ->
        every { client.query(any<QueryRequest>()) } answers {
            val page = ddb.query(firstArg<QueryRequest>())
            if (firstArg<QueryRequest>().indexName() != MESSAGE_SEQUENCE_GSI_KEY) page
            else page.toBuilder().items(page.items().filter { it.getValue("messageId").s().contains("-") }).build()
        }
    }

    @Test
    fun `messages the index doesn't list yet are counted, whoever writes`() = runBlocking<Unit> {
        chat("c", 60)
        shares.shareConversationWithCustomer("c", ben, ada, ShareRole.EDIT)
        val instance = Instance(lagging())
        var previous = "c-r59"
        for (i in 1..12) {
            val author = if (i % 4 < 2) ada else ben
            instance.service.addMessageInConversation(message("c", "new$i", if (i % 2 == 1) "user" else "assistant", "text $i", previous, author))
            previous = "new$i"
            assertEquals(previous to previous, instance.service.getLatestMessageId("c", ada) to instance.service.getLatestMessageId("c", ben))
        }
        assertEquals((1..12).associate { "new$it" to 119 + it }, numbersOf("c").filterKeys { it.startsWith("new") })
        instance.service.addMessageInConversation(message("c", "new13", "user", "same", "new12"))
        assertEquals("new13", instance.service.findActiveTurnUserMessage("c", ben, "same")?.messageId, "the second vendor's request of a turn joins it")
        assertNull(instance.service.findActiveTurnUserMessage("c", ben, "other"))
    }

    @Test
    fun `without the index a new message still gets the next number`() = runBlocking<Unit> {
        chat("c", 200)
        val none = spyk(ddb)
        every { none.describeTable(any<Consumer<DescribeTableRequest.Builder>>()) } throws IllegalStateException("denied")
        val instance = Instance(none)
        instance.service.addMessageInConversation(message("c", "new", "user", "And?", "c-r0"))
        assertEquals(400, numbersOf("c")["new"])
        assertEquals(NEWEST_MESSAGES, instance.conversations.getNewestMessages("c", emptyList()).size)
        assertEquals("new", instance.service.getLatestMessageId("c", ada))
    }

    @Test
    fun `a reply is saved with the next number even when nobody can read how the chat ends, and a prompt is told to wait`() = runBlocking<Unit> {
        chat("c", 20, size = 90_000)
        Instance().service.addMessageInConversation(message("c", "asked", "user", "And?", "c-r19"))
        val failing = spyk(ddb)
        every { failing.query(match<QueryRequest> { it.indexName() == MESSAGE_SEQUENCE_GSI_KEY }) } throws
            ProvisionedThroughputExceededException.builder().message("slow down").awsErrorDetails(AwsErrorDetails.builder().errorCode("ProvisionedThroughputExceededException").build()).build()
        val instance = Instance(failing, limits = small)

        val refused = assertFailsWith<ConversationRefusedException> { instance.service.addMessageInConversation(message("c", "prompt", "user", "And?", "asked")) }
        assertEquals(GeneralMessage.SERVER_BUSY, refused.serverMessage)
        instance.service.addMessageInConversation(message("c", "reply", "assistant", "So.", "asked"))
        assertEquals(mapOf("asked" to 40, "reply" to 41), numbersOf("c").filterKeys { !it.startsWith("c-") })

        // A row from before it named messages: the one it answers is all there is.
        ddb.updateItem { it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to s(ada), "conversationId" to s("c"))).updateExpression("REMOVE recentMessages") }
        instance.service.addMessageInConversation(message("c", "another", "assistant", "Or so.", "asked"))
        assertEquals(41, numbersOf("c")["another"])
    }

    @Test
    fun `replies saved at the same moment that get one number are in one order everywhere`() = runBlocking<Unit> {
        chat("c", 3)
        store("c", listOf("b" to 5, "a" to 5, "z" to 1).map { (id, second) -> row("c", id, "assistant", 6, id, "c-p2") + ("createdAt" to s(Instant.EPOCH.plusSeconds(second * 100L).toString())) })
        val instance = Instance()
        val order = listOf("z", "a", "b")
        assertEquals(order, instance.conversations.getNewestMessages("c", emptyList()).takeLast(3).map { it.messageId })
        assertEquals(order, instance.service.getTurnResponses("c", "c-p2", ada).map { it.messageId }.takeLast(3))
        assertEquals(order, instance.service.getConversationHistory("c", ada).promptAndResponseList.last().responses!!.map { it.messageId }.takeLast(3))
        assertEquals("b", instance.service.getLatestMessageId("c", ada))
    }

    // ─── The maximum ──────────────────────────────────────────────────────────

    @Test
    fun `a chat takes messages without end, whatever their number or size`() = runBlocking<Unit> {
        val instance = Instance(limits = small)
        chat("many", 20)
        // As a chat numbers its messages once it has had that many.
        store("many", listOf(row("many", "late-p", "user", 1_000_000, "Later?", "many-r19"), row("many", "late-r", "assistant", 1_000_001, "Later.", "late-p")))
        instance.turn("many", "late-r")
        assertEquals(44, numbersOf("many").size)
        assertTrue(numbersOf("many").values.max() > 1_000_001)
        assertTrue(instance.service.mayEngineRunTurn("many", ada))

        chat("large", 40, size = 100_000)
        // 8 MB.
        instance.turn("large", "large-r39")
        assertEquals(82, numbersOf("large").size)
    }

    /** [turns] turns, `p0`, `r0` and so on, each reply of one input token. */
    private suspend fun counted(chat: String, turns: Int) = store(chat, (0 until turns).flatMap { n ->
        listOf(
            row(chat, "$chat-p$n", "user", 2 * n + 1, "Ask $n", if (n == 0) null else "$chat-r${n - 1}"),
            row(chat, "$chat-r$n", "assistant", 2 * n + 2, "Say $n", "$chat-p$n") + ("inputTokens" to n(1)),
        )
    })

    private fun totalsOf(chat: String) = ddb.query {
        it.tableName(CONTEXT_SNAPSHOTS_TABLE).keyConditionExpression("conversationId = :c").expressionAttributeValues(mapOf(":c" to s(chat)))
    }.items().map { it.getValue("itemKey").s() }

    /** Room for about 4,500 messages without their content, of the 6,000 there are. */
    private val partOfIt = ConversationLimits(readHeapBytes = 4_500_000)

    @Test
    fun `a chat of more messages than one read may list opens, and its pages go back to its first turn`() = runBlocking<Unit> {
        counted("long", 3_000)
        val service = Instance(limits = partOfIt).service

        val newest = service.getConversationPage("long", ada)
        assertEquals(3_000L, newest.vendorTotals.single().inputTokens)
        assertEquals(2, totalsOf("long").size, "what the first reader counted is kept")

        val seen = mutableListOf<String>()
        var page = newest
        while (true) {
            seen += page.promptAndResponseList.asReversed().map { it.promptMessageId!! }
            val older = page.older ?: break
            assertEquals(3_000 - seen.size, older.turns)
            assertEquals(older.turns.toLong(), older.usage.single().inputTokens)
            page = service.getConversationPage("long", ada, cursor = older.cursor)
        }
        assertEquals((2_999 downTo 0).map { "long-p$it" }, seen)
        assertEquals(2, totalsOf("long").size, "a page back finds the same ones")
    }

    @Test
    fun `the outline of a chat of more messages than one read may list comes in pages, back to its first turn`() = runBlocking<Unit> {
        counted("long", 3_000)
        val service = Instance(limits = partOfIt).service
        assertFailsWith<ConversationAccessDeniedException> { service.getConversationOutlinePage("long", stranger) }

        val seen = mutableListOf<Pair<String, String>>()
        var cursor: String? = null
        do {
            val page = service.getConversationOutlinePage("long", ada, cursor = cursor)
            assertTrue(page.turns.size <= OUTLINE_PAGE_TURNS)
            seen += page.turns.asReversed().map { it.promptMessageId to it.preview }
            assertEquals(3_000 - seen.size, page.older?.turns ?: 0)
            cursor = page.older?.cursor
        } while (cursor != null)
        assertEquals((2_999 downTo 0).map { "long-p$it" to "Ask $it" }, seen)
    }

    @Test
    fun `a chat of more messages than one read may list is forked whole, and its thread is counted back to its start`() = runBlocking<Unit> {
        counted("long", 3_000)
        val instance = Instance(limits = ConversationLimits(readHeapBytes = 2_500_000))
        val tail = instance.service.getThreadTail("long", "long-r2999", ada, keep = 2, maxChars = 100)
        assertEquals(6_000 to listOf("Ask 2999", "Say 2999"), tail.size to tail.messages.map { it.text })

        val fork = instance.management.forkConversation("long", "long-r2999", ada)
        val copies = Instance().conversations.storedMessages(fork.conversationId)
        assertEquals((0 until 3_000).flatMap { listOf("long-p$it", "long-r$it") }, copies.sortedBy { it.sequence }.map { it.forkedFromMessageId })
        val page = Instance(limits = partOfIt).service.getConversationPage(fork.conversationId, ada)
        assertEquals("Ask 2999" to 2_975, page.promptAndResponseList.last().prompt.prompt to page.older!!.turns)
    }

    @Test
    fun `a chat of 80,000 messages is used like any other within production's limits`() = runBlocking<Unit> {
        counted("long", 40_000)
        val instance = Instance()
        suspend fun <T> timed(what: String, block: suspend () -> T): T = measureTimedValue { block() }.let { (value, took) -> logger.info("80,000 messages: $what took $took"); value }

        val newest = timed("the first opening") { instance.service.getConversationPage("long", ada) }
        assertEquals("Ask 39999" to 39_975, newest.promptAndResponseList.last().prompt.prompt to newest.older!!.turns)
        assertEquals(40_000L, newest.vendorTotals.single().inputTokens)
        timed("the second opening") { instance.service.getConversationPage("long", ada) }
        val before = timed("the page before") { instance.service.getConversationPage("long", ada, cursor = newest.older!!.cursor) }
        assertEquals("Ask 39974" to 39_950, before.promptAndResponseList.last().prompt.prompt to before.older!!.turns)
        val outline = timed("a page of the outline") { instance.service.getConversationOutlinePage("long", ada) }
        assertEquals("Ask 39999" to 39_800, outline.turns.last().preview to outline.older!!.turns)

        timed("a new turn") { instance.turn("long", "long-r39999") }
        assertEquals(40_001, instance.service.getConversationPage("long", ada).let { it.older!!.turns + it.promptAndResponseList.size })

        val fork = timed("a fork") { instance.management.forkConversation("long", "long-r39999", ada) }
        val forked = instance.service.getConversationPage(fork.conversationId, ada)
        assertEquals("Ask 39999" to 39_975, forked.promptAndResponseList.last().prompt.prompt to forked.older!!.turns)
        assertEquals(0L, instance.reads.inUse)
    }

    @Test
    fun `an old reply that is generated again is counted once`() = runBlocking<Unit> {
        counted("long", 3_000)
        val instance = Instance(limits = partOfIt)
        instance.service.getConversationPage("long", ada)

        instance.service.addMessageInConversation(message("long", "long-r5", "assistant", "Again.", "long-p5").copy(inputTokens = 1))
        repeat(2) { assertEquals(3_000L, instance.service.getConversationPage("long", ada).vendorTotals.single().inputTokens) }
    }

    @Test
    fun `another reader of a long chat gets none of its owner's usage`() = runBlocking<Unit> {
        counted("long", 3_000)
        val service = Instance(limits = partOfIt).service
        service.getConversationPage("long", ada)
        assertFailsWith<ConversationAccessDeniedException> { service.getConversationPage("long", stranger) }

        shares.shareConversationWithCustomer("long", ben, ada, ShareRole.VIEW)
        val page = service.getConversationPage("long", ben)
        assertEquals(emptyList(), page.vendorTotals)
        assertEquals(emptyList(), page.older!!.usage)
        assertNull(page.older!!.instruction)
    }

    @Test
    fun `nothing is kept of a chat that is being deleted`() = runBlocking<Unit> {
        counted("long", 3_000)
        val conversations = Instance().conversations
        ddb.updateItem {
            it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to s(ada), "conversationId" to s("long"))).updateExpression("SET archivedAt = :now")
                .expressionAttributeValues(mapOf(":now" to s(Instant.now().toString())))
        }
        conversations.chatTotals.save(ada, "long", "", ChatTotalsRepository.Saved(7, "{}"))
        assertEquals(emptyList(), totalsOf("long"))
    }

    private suspend fun GenerationOrchestrator.regenerate(chat: String, prompt: String) =
        processTextGenerateStreamRequest(openai, "", "", "", chat, null, "REACT_APP", ada, regenerateMessageId = prompt).flow.toList()

    @Test
    fun `one question takes replies without end, on every path, and the chat opens`() = runBlocking<Unit> {
        val instance = Instance(limits = small)
        val many = wideTurn(uuid("replies"), 120)
        val heavy = wideTurn(uuid("bytes"), 8, size = 390_000)
        for (chat in listOf(many, heavy)) {
            val prompt = id(chat, "p1")
            val before = numbersOf(chat).size
            instance.service.mayEngineRunTurn(chat, ada)
            instance.orchestrator.regenerate(chat, prompt)
            // The same prompt in answer to itself joins the turn.
            instance.turn(chat, prompt, prompt = "question")
            val pushed = instance.sync.push(ada, Json.parseToJsonElement(
                """{"conversations":[],"messages":[${pushedMessage(chat, uuid("$chat-mac"), prompt, "assistant")}]}"""
            ).jsonObject)
            assertEquals(emptyList(), pushed.rejected)
            assertTrue(uuid("$chat-mac") in numbersOf(chat))
            assertTrue(numbersOf(chat).size > before + 1)

            val page = instance.service.getConversationPage(chat, ada)
            val replies = page.promptAndResponseList.last().responses!!
            assertEquals(prompt, page.promptAndResponseList.last().promptMessageId)
            assertTrue(replies.size > if (chat == many) 120 else 8, "every reply has its place: ${replies.size}")
            assertTrue(replies.any { it.messageId == uuid("$chat-mac") && it.error == null }, "and the newest say what they said")
            assertEquals(chat == heavy, replies.any { "CONVERSATION_REPLY_TOO_LARGE" in it.error.toString() }, "$chat")
            val older = page.older?.let { instance.service.getConversationPage(chat, ada, cursor = it.cursor) }
            assertEquals(id(chat, "p0"), (older ?: page).promptAndResponseList.first().promptMessageId)
        }
    }

    @Test
    fun `a pushed message that names one the server doesn't have is told so`() = runBlocking<Unit> {
        val chat = wideTurn(uuid("open"), 60)
        val pushed = Instance(limits = small).sync.push(ada, Json.parseToJsonElement(
            """{"conversations":[],"messages":[${pushedMessage(chat, uuid("early"), uuid("not yet"), "user")}]}"""
        ).jsonObject)
        assertEquals(listOf(uuid("early") to SyncMessage.SYNC_UNKNOWN_PARENT), pushed.rejected.map { it.id to it.code })
    }

    private fun pushedMessage(chat: String, id: String, parent: String, role: String) =
        """{"id":"$id","conversationId":"$chat","role":"$role","text":"from the Mac","previousMessageId":"$parent","createdAt":"${Instant.now()}"}"""

    private fun pushed(chat: String, vararg messages: Pair<String, String>) = Json.parseToJsonElement(
        """{"conversations":[],"messages":[${messages.joinToString(",") { (id, parent) -> pushedMessage(chat, id, parent, "user") }}]}"""
    ).jsonObject

    @Test
    fun `a chat that is written to by many at once numbers nothing before what was there`() = runBlocking<Unit> {
        chat("c", 30)
        val instance = Instance()
        List(8) { i -> async { instance.service.addMessageInConversation(message("c", "m$i", "assistant", "answer $i", "c-p29")) } }.awaitAll()
        val numbers = numbersOf("c").filterKeys { it.startsWith("m") }
        assertTrue(numbers.size == 8 && numbers.values.all { it in 60..67 }, "$numbers")
    }

    // ─── A message too long for its row (UA-868) ──────────────────────────────

    private fun tooLong(what: String, block: suspend () -> Unit) {
        val e = assertFailsWith<InvalidInputException>(what) { runBlocking { block() } }
        assertEquals(GenerationMessage.GENERATION_MESSAGE_TOO_LONG, e.serverMessage, what)
    }

    /** Asks for a first message, or one in [chat], on both ways a reply is made. */
    private fun Instance.asks(prompt: String, chat: String? = null, instructionId: String = "", results: List<ToolResult> = emptyList(), regenerate: String? = null): Map<String, suspend () -> Unit> = mapOf(
        "streamed" to {
            orchestrator.processTextGenerateStreamRequest(openai, instructionId, "1", prompt, chat, null, "REACT_APP", ada, toolResults = results, regenerateMessageId = regenerate).flow.toList()
        },
        "at once" to { orchestrator.processTextGenerateRequest(openai, instructionId, "1", prompt, chat, null, "REACT_APP", ada, toolResults = results) },
    )

    @Test
    fun `a message too long for its row is refused before anything is made, and leaves no empty chat`() = runBlocking<Unit> {
        val instance = Instance()
        chat("c", 2)
        val before = numbersOf("c")
        for ((way, ask) in instance.asks("x".repeat(400 * 1024)) + instance.asks("é".repeat(200 * 1024)).mapKeys { "${it.key}, two bytes a character" } +
            instance.asks("x".repeat(400 * 1024), chat = "c").mapKeys { "${it.key}, in a chat" }) tooLong(way) { ask() }
        for (chat in listOf(null, "c")) tooLong("generated again, with no stored prompt in $chat") { instance.asks("x".repeat(400 * 1024), chat, regenerate = "gone").getValue("streamed")() }
        assertEquals(listOf("c"), instance.conversations.getConversationsByCustomerPaginated(ada, pageSize = 10).conversations.map { it.conversationId })
        assertEquals(before, numbersOf("c"))
        assertEquals(emptyList(), instance.threads.toList(), "nor is a model asked")
        tooLong("whoever saves it") { instance.service.addMessageInConversation(message("c", "new", "user", "x".repeat(400 * 1024), "c-r1")) }
    }

    @Test
    fun `what is stored beside the text counts too`() = runBlocking<Unit> {
        val persona = "p".repeat(150 * 1024)
        coEvery { instructions.getInstructionVersion(ada, "INS-1", 1) } returns mockk(relaxed = true) { every { instruction } returns persona; every { id } returns "INS-1"; every { version } returns 1 }
        val instance = Instance()
        val text = "x".repeat(250 * 1024)
        for ((way, ask) in instance.asks(text, instructionId = "INS-1")) tooLong("$way, with a persona") { ask() }
        for ((way, ask) in instance.asks("", results = listOf(ToolResult("call", "y".repeat(400 * 1024))))) tooLong("$way, a tool's answer") { ask() }
        assertEquals(emptyList(), instance.conversations.getConversationsByCustomerPaginated(ada, pageSize = 10).conversations)
        for (ask in instance.asks(text).values) ask()
        assertEquals(2, instance.conversations.getConversationsByCustomerPaginated(ada, pageSize = 10).conversations.size)
    }

    private suspend fun Instance.newestPrompt(chat: String) = conversations.storedMessages(chat).filter { it.role == "user" }.maxBy { it.sequence!! }

    @Test
    fun `the longest message that isn't refused can be stored, and asked again`() = runBlocking<Unit> {
        val instance = Instance()
        // How many digits its times have differs.
        val empty = instance.conversations.storedBytes(message("c", UUID.randomUUID().toString(), "user", "", null).copy(aiConfig = openai))
        val most = (396 * 1024 - empty).toInt() - 20
        chat("c", 1)
        for ((way, ask) in instance.asks("x".repeat(most), chat = "c")) {
            ask()
            assertEquals(most, instance.newestPrompt("c").text.length, way)
        }
        val long = instance.newestPrompt("c").messageId
        for ((way, ask) in instance.asks("x".repeat(most + 40), chat = "c")) tooLong(way) { ask() }
        // What a first message gets with its new chat doesn't refuse it once the chat is there.
        for (ask in instance.asks("x".repeat(most)).values) ask()
        val chats = instance.conversations.getConversationsByCustomerPaginated(ada, pageSize = 10).conversations.map { it.conversationId } - "c"
        assertEquals(2, chats.size)
        for (chat in chats) assertEquals(most, instance.conversations.storedMessages(chat).single { it.role == "user" }.text.length)
        // A regenerated reply stores no prompt again.
        instance.asks("x".repeat(400 * 1024), chat = "c", regenerate = long).getValue("streamed")()
    }

    // ─── Whose messages ───────────────────────────────────────────────────────

    @Test
    fun `reads by id and of the newest messages keep to their conversation, and a stranger's requests are refused before them`() = runBlocking<Unit> {
        chat("ada", 3)
        chat("other", 3)
        val synced = chat(uuid("synced"), 3)
        val instance = Instance()
        val conversations = instance.conversations
        assertTrue(conversations.getNewestMessages("ada", listOf("other-p0", "other-r2")).all { it.messageId.startsWith("ada-") })
        assertEquals(emptyList(), conversations.getMessagesToLearn("ada", listOf("other-p0")))
        assertEquals(0L, conversations.getStoredBytes("ada", listOf("other-p0")))
        assertFalse(conversations.storesMoreThan("nobody's", 0))

        val counting = Counting(ddb)
        val watched = Instance(counting.client)
        assertFailsWith<ConversationAccessDeniedException> { watched.turn("ada", "ada-r2", stranger) }
        assertFailsWith<ConversationAccessDeniedException> { watched.orchestrator.processTextGenerateStreamRequest(openai, "", "", "", "ada", null, "REACT_APP", stranger, regenerateMessageId = "ada-p2") }
        assertFailsWith<ConversationAccessDeniedException> { watched.management.forkConversation("ada", "ada-r2", stranger) }
        assertEquals(listOf(SyncMessage.SYNC_UNKNOWN_CONVERSATION), watched.sync.push(stranger, pushed(synced, uuid("x") to id(synced, "r2"))).rejected.map { it.code })
        assertFailsWith<ConversationAccessDeniedException> { watched.service.mayEngineRunTurn("ada", stranger) }
        assertEquals(0, counting.rows, "none of it is read")
    }

    // ─── A fork ───────────────────────────────────────────────────────────────

    @Test
    fun `a fork is written in batches, and what DynamoDB puts off is written again`() = runBlocking<Unit> {
        chat("c", 45, size = 1_000)
        val slow = spyk(ddb)
        val sizes = mutableListOf<Int>()
        var asked = 0
        every { slow.batchWriteItem(any<BatchWriteItemRequest>()) } answers {
            val writes = firstArg<BatchWriteItemRequest>().requestItems().getValue(MESSAGE_TABLE)
            sizes += writes.size
            when (++asked % 3) {
                1 -> throw ProvisionedThroughputExceededException.builder().message("slow down").awsErrorDetails(AwsErrorDetails.builder().errorCode("ProvisionedThroughputExceededException").build()).build()
                2 -> {
                    ddb.batchWriteItem(firstArg<BatchWriteItemRequest>().toBuilder().requestItems(mapOf(MESSAGE_TABLE to writes.take(10))).build())
                    BatchWriteItemResponse.builder().unprocessedItems(mapOf(MESSAGE_TABLE to writes.drop(10))).build()
                }
                else -> ddb.batchWriteItem(firstArg<BatchWriteItemRequest>())
            }
        }
        // Nor does it always have the capacity for every key it was asked for.
        val current = mutableSetOf<Boolean?>()
        every { slow.batchGetItem(any<BatchGetItemRequest>()) } answers {
            val asked = firstArg<BatchGetItemRequest>().requestItems().getValue(MESSAGE_TABLE)
            if (asked.projectionExpression() == null) current += asked.consistentRead()
            fun of(keys: List<Map<String, AttributeValue>>) = mapOf(MESSAGE_TABLE to asked.toBuilder().keys(keys).build())
            val answered = if (asked.keys().size == 1) BatchGetItemResponse.builder().responses(emptyMap()).build()
                else ddb.batchGetItem(firstArg<BatchGetItemRequest>().toBuilder().requestItems(of(asked.keys().drop(1))).build())
            answered.toBuilder().unprocessedKeys(of(asked.keys().take(1))).build()
        }
        val fork = Instance(slow).management.forkConversation("c", "c-r44", ada).conversationId
        val copies = Instance().conversations.storedMessages(fork).sortedBy { it.sequence }
        assertEquals((0 until 45).flatMap { listOf("c-p$it", "c-r$it") }, copies.map { it.forkedFromMessageId })
        assertEquals((0 until 90).toList(), copies.map { it.sequence })
        assertEquals(listOf("") + copies.dropLast(1).map { it.messageId }, copies.map { it.previousMessageId })
        assertTrue(sizes.max() == 25, "$sizes")
        assertEquals(setOf<Boolean?>(true), current, "what is copied is what the messages are now")
    }
}
