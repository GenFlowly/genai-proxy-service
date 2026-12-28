package com.genflowly.service

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_SEQUENCE_GSI_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.activity.conversation.registerGetConversationRoutes
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.config.configureRequestErrors
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.refusal
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.ConversationOutlineResponse
import com.genflowly.models.api.GetConversationResponse
import com.genflowly.models.api.PromptAndResponse
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlock
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.RecentMessage
import com.genflowly.repository.ShareRepository
import com.genflowly.utils.HeapWeight
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.time.Instant
import java.util.Base64
import kotlin.random.Random
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.DescribeTableRequest
import software.amazon.awssdk.services.dynamodb.model.DescribeTableResponse
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GlobalSecondaryIndexDescription
import software.amazon.awssdk.services.dynamodb.model.IndexStatus
import software.amazon.awssdk.services.dynamodb.model.PutRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/** GET /api/v1/chat in pages and as an outline (UA-817), over HTTP on DynamoDB Local. */
@Tag("contract")
class ConversationPagesTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("ConversationPagesTest")
    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val shares = ShareRepository(ddb, logger)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val blocks = CustomerBlockRepository(ddb, logger)

    private val ada = "CU-ada"
    private val ben = "CU-ben"
    private val stranger = "CU-stranger"
    private val anyone = "PUBLIC"
    private val chat = "chat-1"
    private val macApp = "Mozilla/5.0 GenflowlyDesktop/1.0.0 runner/8a2f0c1e-6d3b-4c57-9a7e-2f1b0c9d8e7f"

    private val mib = 1024L * 1024

    /** The services over the same tables, as one instance of the server wires them. */
    private inner class Instance(client: DynamoDbClient = ddb, limits: ConversationLimits = ConversationLimits()) {
        val reads = ConversationReads(limits)
        val conversations = ConversationRepository(client, logger, mockk(relaxed = true), sequence, reads)
        val service = ConversationService(conversations, shares, CustomerProfileRepository(ddb, logger), projects, blocks, ContentFilter(emptyList()))
        val management = ConversationManagementService(
            service, conversations, shares, projects, mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), mockk(relaxed = true), mockk(),
            mockk(relaxed = true), ContentFilter(emptyList()), reads = reads,
        )
    }

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(
        CONVERSATION_TABLE, MESSAGE_TABLE, SHARED_CONVERSATIONS_TABLE, CUSTOMER_PROFILE_TABLE, CUSTOMER_BLOCKS_TABLE, CUSTOMER_PROJECTS_TABLE,
        CUSTOMER_PREFERENCES_TABLE,
    )

    // ─── Over HTTP ────────────────────────────────────────────────────────────

    private class Answer(val status: Int, val body: String) {
        val chat get() = json.decodeFromString<GetConversationResponse>(body)
        val outline get() = json.decodeFromString<ConversationOutlineResponse>(body).turns
        val code get() = json.parseToJsonElement(body).jsonObject["code"]?.jsonPrimitive?.content
        val refusal get() = status to code
    }

    /** The route as the apps call it, for a signed-in customer or, without one, whoever has the link. */
    private inner class Api(private val test: ApplicationTestBuilder, private val instance: Instance) {
        suspend fun get(viewer: String = ada, conversationId: String = chat, limit: Any? = null, cursor: String? = null, view: String? = null, userAgent: String = macApp): Answer {
            val response = test.client.get("/api/v1/chat") {
                parameter("conversationId", conversationId)
                parameter("limit", limit)
                parameter("cursor", cursor)
                parameter("view", view)
                if (viewer != anyone) bearerAuth(viewer)
                header(HttpHeaders.UserAgent, userAgent)
            }
            return Answer(response.status.value, response.bodyAsText()).also { assertEquals(0L, instance.reads.inUse, "nothing stays held") }
        }

        /** Every page from the newest to the first, as an app that scrolls up gets them. */
        suspend fun walk(viewer: String = ada, conversationId: String = chat, limit: () -> Int = { 50 }): List<GetConversationResponse> = buildList {
            var cursor: String? = null
            do {
                val answer = get(viewer, conversationId, limit(), cursor)
                assertEquals(200, answer.status, answer.body)
                add(answer.chat)
                cursor = last().older?.cursor
                check(size < 2_000) { "still not at the start" }
            } while (cursor != null)
        }
    }

    private fun serve(instance: Instance = Instance(), block: suspend Api.() -> Unit) = testApplication {
        application { configureRequestErrors() }
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { JWTPrincipal(JWT.decode(JWT.create().withClaim("sub", it.token).sign(Algorithm.none()))) } }
            bearer("apiKey") { authenticate { null } }
        }
        val profiles = mockk<CustomerProfileService> { coEvery { getCustomerIdForToken(any(), any()) } answers { firstArg() } }
        routing { registerGetConversationRoutes(profiles, instance.service, instance.reads) }
        Api(this, instance).block()
    }

    // ─── Rows ─────────────────────────────────────────────────────────────────

    private fun s(value: String) = AttributeValue.fromS(value)
    private fun n(value: Number) = AttributeValue.fromN(value.toString())

    private suspend fun conversation(id: String = chat, space: Space = Space.CHAT) =
        Instance().conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "REACT_APP", space = space))

    private fun row(id: String, role: String, sequence: Int?, text: String, author: String = ada, conversationId: String = chat, previous: String? = null): Map<String, AttributeValue> =
        mapOf(
            "conversationId" to s(conversationId), "messageId" to s(id), "role" to s(role), "text" to s(text), "client" to s("REACT_APP"),
            "customerId" to s(author), "systemPrompt" to s("the owner's instruction"), "createdAt" to s(Instant.EPOCH.plusSeconds((sequence ?: 0) * 10L).toString()),
            "aiConfig" to AttributeValue.fromL(emptyList()),
        ) + listOfNotNull(sequence?.let { "sequence" to n(it) }, previous?.let { "previousMessageId" to s(it) })

    private fun store(rows: List<Map<String, AttributeValue>>) = rows.chunked(25).forEach { batch ->
        ddb.batchWriteItem { it.requestItems(mapOf(MESSAGE_TABLE to batch.map { row -> WriteRequest.builder().putRequest(PutRequest.builder().item(row).build()).build() })) }
    }

    private fun rows(conversationId: String): List<Map<String, AttributeValue>> = ddb.queryPaginator {
        it.tableName(MESSAGE_TABLE).keyConditionExpression("conversationId = :c").expressionAttributeValues(mapOf(":c" to s(conversationId)))
    }.items().toList()

    /** A plain chat of [turns] turns: a prompt of the owner's and its reply, of [size] characters each. */
    private suspend fun plainChat(turns: Int, id: String = chat, space: Space = Space.CHAT, size: Int = 20) {
        conversation(id, space)
        store((0 until turns).flatMap { t ->
            listOf(
                row("$id-p$t", "user", 2 * t, "question $t ".padEnd(size, '.'), conversationId = id, previous = if (t == 0) null else "$id-r${t - 1}"),
                row("$id-r$t", "assistant", 2 * t + 1, "answer $t ".padEnd(size, '.'), conversationId = id, previous = "$id-p$t"),
            )
        })
    }

    private fun promptIds(page: GetConversationResponse) = page.promptAndResponseList.map { it.promptMessageId }
    private fun prompts(turns: IntRange, id: String = chat) = turns.map { "$id-p$it" }

    // ─── The same chat, whole and by page ─────────────────────────────────────

    /**
     * A chat as years of versions left them: prompts sent to several vendors at once as copies or as one, regenerated replies, the
     * same prompt asked again, two writers, numbers given twice or not at all, rows without `aiConfig` or with it as text, times
     * that are missing or equal, replies without usage or with a share per model, rows nobody knows the role of.
     */
    private fun randomChat(random: Random): List<Map<String, AttributeValue>> {
        val rows = mutableListOf<Map<String, AttributeValue>>()
        val vendors = listOf("OPENAI", "CLAUDE", "GEMINI", "xai")
        var sequence = 0
        var time = Instant.parse("2025-11-03T10:00:00Z")
        val prompts = mutableListOf<String>()
        val ids = generateSequence { "%08x-m".format(random.nextInt()) }.iterator()

        fun save(role: String, author: String, text: String, previous: String?, more: Map<String, AttributeValue>): String {
            val id = ids.next()
            time = time.plusMillis(random.nextLong(0, 3) * 700)
            sequence += if (random.nextInt(5) == 0) 0 else 1
            val config = when (random.nextInt(12)) {
                0 -> null
                1 -> s("""[{"aiVendor":"OPENAI","model":"gpt-4o"}]""")
                2 -> AttributeValue.fromL(emptyList())
                else -> AttributeValue.fromL(listOf(AttributeValue.fromM(mapOf("aiVendor" to s(vendors.random(random)), "model" to s("model-${random.nextInt(3)}")))))
            }
            rows += row(id, role, sequence, text, author, previous = previous) - "aiConfig" - "createdAt" + more +
                listOfNotNull(config?.let { "aiConfig" to it }, if (random.nextInt(15) == 0) null else "createdAt" to s(time.toString())).toMap() -
                (if (random.nextInt(25) == 0) setOf("sequence") else emptySet())
            return id
        }

        fun reply(author: String, previous: String): String = save(
            "assistant", author, "reply ${random.nextInt()}", previous,
            buildMap {
                if (random.nextInt(4) > 0) {
                    put("inputTokens", n(random.nextInt(1000))); put("outputTokens", n(random.nextInt(1000))); put("totalTokens", n(random.nextInt(2000)))
                    if (random.nextBoolean()) put("tokensReadFromCache", n(random.nextInt(100)))
                    if (random.nextBoolean()) put("costUsd", n(random.nextInt(1, 5000) / 10_000.0))
                    if (random.nextInt(3) == 0) { put("reasoningTokens", n(random.nextInt(50))); put("reasoningCostUsd", n(0.0001)) }
                    if (random.nextInt(4) == 0) {
                        put("usageByModelJson", s(List(random.nextInt(1, 4)) { """{"aiVendor":"${vendors.random(random)}","model":"m","inputTokens":${random.nextInt(99)},"outputTokens":7,"costUsd":0.0${random.nextInt(1, 9)}}""" }.toString()))
                    }
                }
                if (random.nextInt(4) == 0) put("activityJson", s("""[{"type":"memory","facts":["$author likes tea"]}]"""))
                if (random.nextInt(4) == 0) put("learnedFactsJson", s("""[{"memoryId":"MEM#1","text":"$author likes tea"}]"""))
                if (random.nextInt(6) == 0) put("stopReason", s("stopped"))
            },
        )

        var latest: String? = null
        if (random.nextInt(4) == 0) latest = reply(ada, "nothing")
        repeat(random.nextInt(1, 45)) {
            val author = if (random.nextInt(3) == 0) ben else ada
            val text = "question ${random.nextInt(4)}"
            val instruction = if (random.nextInt(5) == 0) mapOf("instructionId" to s("INS-$author-${random.nextInt(3)}"), "instructionVersion" to s("${random.nextInt(1, 4)}")) else emptyMap()
            val previous = when (random.nextInt(6)) { 0 -> prompts.randomOrNull(random); 1 -> null; else -> latest }
            var prompt = save("user", author, text, previous, instruction)
            prompts += prompt
            repeat(random.nextInt(0, 4)) {
                latest = reply(author, prompt)
                when (random.nextInt(5)) {
                    // The copy a second vendor's request left, or one that only looks like it.
                    0 -> prompt = save("user", author, if (random.nextInt(3) == 0) "$text!" else text, prompt, instruction).also { prompts += it }
                    1 -> if (random.nextInt(4) == 0) save("system", author, "a note", prompt, emptyMap())
                }
            }
        }
        return rows
    }

    private fun joined(pages: List<GetConversationResponse>): List<PromptAndResponse> = pages.asReversed().flatMap { it.promptAndResponseList }

    private fun assertSameNumbers(expected: Map<String, List<Double>>, actual: Map<String, List<Double>>, where: String) {
        assertEquals(expected.keys, actual.keys, where)
        for ((vendor, numbers) in expected) numbers.zip(actual.getValue(vendor)).forEach { (a, b) -> assertEquals(a, b, 1e-6, "$vendor $where") }
    }

    /** RANDOM_CHATS says how many; each has its own seed, which a failure names. */
    @Test
    fun `the pages of any chat put together are the chat as it always came, for its writers and for a guest`() {
        val chats = System.getenv("RANDOM_CHATS")?.toInt() ?: 20
        val seed = System.currentTimeMillis()
        val stored = Instance().conversations
        var turns = 0
        var pagesWalked = 0
        repeat(chats) { c -> serve {
            val random = Random(seed + c)
            val id = "random-$c"
            conversation(id)
            store(randomChat(random).map { it + ("conversationId" to s(id)) }.distinctBy { it["messageId"] })
            shares.shareConversationWithCustomer(id, ben, ada, ShareRole.EDIT)
            shares.shareConversationWithCustomer(id, anyone, ada, ShareRole.VIEW)
            val messages = stored.messagesToOpen(id).toList()

            for (viewer in listOf(ada, ben, anyone)) {
                val where = "seed ${seed + c}, $viewer"
                val before = WholeChat(id, messages, viewer)
                val whole = get(viewer, id).chat
                assertEquals(before.turns, whole.promptAndResponseList, "whole, $where")
                assertEquals(before.vendorTotals, whole.vendorTotals, where)
                assertNull(whole.older, where)

                val pages = walk(viewer, id) { listOf(1, 2, 3, 7, 50).random(random) }
                assertEquals(before.turns, joined(pages), "by page, $where")
                assertEquals(before.vendorTotals, pages.first().vendorTotals, where)
                var first = before.turns.size
                for (page in pages) {
                    first -= page.promptAndResponseList.size
                    assertEquals(first, page.older?.turns ?: 0, where)
                    assertSameNumbers(
                        before.counted(first),
                        page.older?.usage.orEmpty().associate { it.aiVendor to listOf(it.inputTokens, it.outputTokens, it.totalTokens, it.tokensReadFromCache, it.costUsd ?: 0).map(Number::toDouble) },
                        where,
                    )
                    assertEquals(before.instruction(first), page.older?.instruction, where)
                }
                val outline = get(viewer, id, view = "outline").outline
                assertEquals(before.turns.map { it.promptMessageId }, outline.map { it.promptMessageId }, where)
                assertEquals(before.turns.map { t -> t.responses!!.map { it.messageId } }, outline.map { it.responseMessageIds }, where)
                assertEquals(before.turns.map { it.prompt.prompt }, outline.map { it.preview }, where)
                assertEquals(before.turns.map { it.sender }, outline.map { it.sender }, where)
                turns += before.turns.size
                pagesWalked += pages.size
            }
        } }
        println("$chats chats from seed $seed: $turns turns read on $pagesWalked pages")
        assertTrue(turns > chats * 15 && pagesWalked > chats * 5, "$turns turns on $pagesWalked pages")
    }

    // ─── How much a page holds ────────────────────────────────────────────────

    @Test
    fun `a page ends at 50 messages, and a smaller limit ends it sooner, at least one turn long`() {
        runBlocking { plainChat(60) }
        serve {
            val newest = get(limit = 50).chat
            assertEquals(prompts(35..59), promptIds(newest))
            assertEquals(35, newest.older!!.turns)
            assertEquals(prompts(10..34), promptIds(get(limit = 50, cursor = newest.older!!.cursor).chat))
            assertEquals(listOf(25, 25, 10), walk().map { it.promptAndResponseList.size })
            assertEquals(prompts(35..59), promptIds(get(limit = 5000).chat), "more than 50 can't be asked for")
            assertEquals(prompts(35..59), promptIds(get(limit = "many").chat))
            assertEquals(prompts(10..34), promptIds(get(cursor = newest.older!!.cursor).chat), "a cursor alone is a page too")
            assertEquals(prompts(57..59), promptIds(get(limit = 7).chat))
            for (least in listOf(1, 0, -3)) assertEquals(prompts(59..59), promptIds(get(limit = least).chat))
        }
    }

    @Test
    fun `a page ends at 1 MB of stored text, and a turn that is larger alone comes as a page of its own`() {
        runBlocking {
            conversation()
            store((0 until 12).flatMap { t ->
                // Turn 5 has eight replies of 300 KB.
                listOf(row("$chat-p$t", "user", t * 20, "question $t")) +
                    (1..if (t == 5) 8 else 1).map { r -> row("$chat-r$t-$r", "assistant", t * 20 + r, "x".repeat(300_000), previous = "$chat-p$t") }
            })
        }
        val read = mutableListOf<Int>()
        val counting = spyk(ddb)
        every { counting.batchGetItem(any<BatchGetItemRequest>()) } answers { ddb.batchGetItem(firstArg<BatchGetItemRequest>()).also { read += it.responses().values.sumOf { rows -> rows.size } } }
        serve(Instance(counting)) {
            assertEquals(listOf(9..11, 6..8, 5..5, 2..4, 0..1).map { prompts(it) }, walk().map(::promptIds))
            assertEquals(8, walk()[2].promptAndResponseList.single().responses!!.size)
            read.clear()
            get(limit = 50)
            assertTrue(read.sum() <= 20, "read $read of 31 messages")
        }
    }

    @Test
    fun `a turn of more than 50 messages comes whole`() {
        runBlocking {
            plainChat(3)
            store((0 until 70).map { row("again-%02d".format(it), "assistant", 6 + it, "again $it", previous = "$chat-p2") })
        }
        serve {
            val newest = get(limit = 50).chat
            assertEquals(71, newest.promptAndResponseList.single().responses!!.size)
            assertEquals(prompts(0..1), promptIds(get(limit = 50, cursor = newest.older!!.cursor).chat))
        }
    }

    @Test
    fun `a turn larger than one read comes with its prompt, its newest replies, and a note in place of the others`() {
        runBlocking {
            conversation()
            shares.shareConversationWithCustomer(chat, ben, ada, ShareRole.VIEW)
            store(listOf(row("p0", "user", 0, "hello"), row("r0", "assistant", 1, "hi", previous = "p0"), row("big", "user", 2, "question", previous = "r0")))
            store((0 until 40).map {
                row("a$it", "assistant", 3 + it, "$it ".padEnd(200_000, '.'), previous = "big") + mapOf("inputTokens" to n(10), "outputTokens" to n(1), "totalTokens" to n(11))
            })
            store(listOf(row("p2", "user", 50, "next", previous = "a39"), row("r2", "assistant", 51, "yes", previous = "p2")))
        }
        serve(Instance(limits = ConversationLimits(readHeapBytes = 11 * mib))) {
            for (viewer in listOf(ada, ben)) {
                val pages = walk(viewer)
                assertEquals(listOf(listOf("p2"), listOf("big"), listOf("p0")), pages.map { page -> promptIds(page) }, "what lies before it can be reached")
                val big = pages[1].promptAndResponseList.single()
                assertEquals("question", big.prompt.prompt)
                val replies = big.responses!!
                assertEquals((0 until 40).map { "a$it" }, replies.map { it.messageId })
                val (shown, left) = replies.partition { it.error == null }
                assertTrue(shown.size in 5..35, "${shown.size} shown")
                assertEquals((40 - shown.size until 40).map { "$it" }, shown.map { it.text!!.substringBefore(' ') })
                assertTrue(left.all { it.text == "" && it.error!!.jsonObject["code"]!!.jsonPrimitive.content == "CONVERSATION_REPLY_TOO_LARGE" })
                assertEquals(if (viewer == ada) 40 * 10 else 0, replies.sumOf { it.inputTokens ?: 0 }, "and nobody's usage is lost, or shown to a guest")
            }
            assertEquals(listOf<String?>("p2"), promptIds(get().chat), "asked for whole, too")
        }
    }

    @Test
    fun `a page reads its own messages and none of the others' text`() {
        runBlocking { plainChat(400, size = 5_000) }
        val texts = mutableListOf<Int>()
        val queried = mutableListOf<QueryRequest>()
        val watching = spyk(ddb)
        every { watching.batchGetItem(any<BatchGetItemRequest>()) } answers { ddb.batchGetItem(firstArg<BatchGetItemRequest>()).also { texts += it.responses().values.sumOf { rows -> rows.size } } }
        every { watching.query(any<QueryRequest>()) } answers { queried += firstArg<QueryRequest>(); ddb.query(firstArg<QueryRequest>()) }
        serve(Instance(watching)) {
            val newest = get(limit = 50)
            assertEquals(375, newest.chat.older!!.turns)
            assertEquals(50, texts.sum())
            assertTrue(newest.body.length < 400_000, "${newest.body.length}")
            assertEquals(setOf<String?>(MESSAGE_SEQUENCE_GSI_KEY), queried.filter { it.tableName() == MESSAGE_TABLE }.map { it.indexName() }.toSet())
        }
    }

    // ─── Apps that don't know pages ───────────────────────────────────────────

    @Test
    fun `without a limit a chat comes whole while it fits, and a longer one as its newest turns that do`() {
        val limits = ConversationLimits(readHeapBytes = 11 * mib)
        runBlocking {
            plainChat(4, "short")
            plainChat(15, "long", size = 390_000)
        }
        serve(Instance(limits = limits)) {
            val short = get(conversationId = "short")
            assertEquals(prompts(0..3, "short"), promptIds(short.chat))
            assertFalse("older" in json.parseToJsonElement(short.body).jsonObject.filterValues { it.toString() != "null" }, "as it always came")

            // The second time it is known to be too long.
            val (long, again) = List(2) { get(conversationId = "long").chat }
            assertEquals(long, again)
            val first = long.older!!.turns
            assertEquals(prompts(first..14, "long"), promptIds(long))
            assertTrue(first in 1..12, "$first turns left out")
            assertEquals(prompts(first - 1..first - 1, "long"), promptIds(get(conversationId = "long", limit = 50, cursor = long.older!!.cursor).chat))
        }
    }

    // ─── While the index isn't there ──────────────────────────────────────────

    /** A client that says of the index what [status] and [backfilling] say, null for no index, and hides from it the rows [hides]. */
    private fun seeing(status: IndexStatus?, backfilling: Boolean = false, hides: (Map<String, AttributeValue>) -> Boolean = { false }): DynamoDbClient = spyk(ddb).also { client ->
        every { client.describeTable(any<java.util.function.Consumer<DescribeTableRequest.Builder>>()) } answers {
            val index = status?.let { GlobalSecondaryIndexDescription.builder().indexName(MESSAGE_SEQUENCE_GSI_KEY).indexStatus(it).backfilling(backfilling).build() }
            DescribeTableResponse.builder().table { it.globalSecondaryIndexes(listOfNotNull(index)) }.build()
        }
        every { client.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            val page = ddb.query(request)
            if (request.indexName() == MESSAGE_SEQUENCE_GSI_KEY) page.toBuilder().items(page.items().filterNot(hides)).build() else page
        }
    }

    @Test
    fun `while the index is missing or being filled the pages come from the table, whole`() {
        runBlocking { plainChat(60) }
        // What a half filled index would list.
        val half = { row: Map<String, AttributeValue> -> row.getValue("sequence").n().toInt() < 80 }
        val clients = mapOf(
            "none" to seeing(null, hides = half), "creating" to seeing(IndexStatus.CREATING, hides = half),
            "filling" to seeing(IndexStatus.CREATING, backfilling = true, hides = half), "active, still filling" to seeing(IndexStatus.ACTIVE, backfilling = true, hides = half),
            "deleting" to seeing(IndexStatus.DELETING, hides = half),
            "unknown" to spyk(seeing(IndexStatus.ACTIVE, hides = half)).also { every { it.describeTable(any<java.util.function.Consumer<DescribeTableRequest.Builder>>()) } throws IllegalStateException("denied") },
        )
        for ((name, client) in clients) serve(Instance(client)) {
            assertEquals(prompts(0..59), joined(walk()).map { it.promptMessageId }, name)
        }
        serve(Instance(seeing(IndexStatus.UPDATING))) { assertEquals(35, get(limit = 50).chat.older!!.turns) }
    }

    @Test
    fun `an index that goes away between two questions about it is noticed by the query`() {
        runBlocking { plainChat(60) }
        ddb.updateTable { it.tableName(MESSAGE_TABLE).globalSecondaryIndexUpdates({ u -> u.delete { d -> d.indexName(MESSAGE_SEQUENCE_GSI_KEY) } }) }
        serve(Instance(seeing(IndexStatus.ACTIVE))) { assertEquals(prompts(0..59), joined(walk()).map { it.promptMessageId }) }
    }

    /** A client whose index works as DescribeTable says, but whose queries of it fail with [code] from the [from]th on. */
    private fun failingIndex(code: String, from: Int = 1): DynamoDbClient = spyk(ddb).also { client ->
        var asked = 0
        every { client.query(any<QueryRequest>()) } answers {
            val request = firstArg<QueryRequest>()
            if (request.indexName() != MESSAGE_SEQUENCE_GSI_KEY) return@answers ddb.query(request)
            if (++asked >= from) throw DynamoDbException.builder().message(code).awsErrorDetails(AwsErrorDetails.builder().errorCode(code).build()).build()
            // More pages than one.
            ddb.query(request.toBuilder().limit(10).build())
        }
    }

    @Test
    fun `while the index can't be queried the chat comes from the table, and a long one is asked for again later`() {
        runBlocking { plainChat(60); plainChat(30, "long", size = 200_000) }
        val limits = ConversationLimits(readHeapBytes = 11 * mib)
        for (code in listOf("ThrottlingException", "InternalServerError")) {
            serve(Instance(failingIndex(code), limits)) {
                assertEquals(prompts(0..59), joined(walk()).map { it.promptMessageId }, code)
                assertEquals(prompts(0..59), get(view = "outline").outline.map { it.promptMessageId }, code)
                assertEquals(503 to "SERVER_BUSY", get(conversationId = "long", limit = 50).refusal, "$code: it isn't too long")
            }
            // What was read before it is passed on already.
            serve(Instance(failingIndex(code, from = 3), limits)) { assertEquals(503 to "SERVER_BUSY", get(limit = 50).refusal, code) }
        }
        val service = Instance(failingIndex("ThrottlingException"), limits).service
        runBlocking {
            service.addMessageInConversation(message("new", "user", "And now?", "$chat-r59"))
            assertEquals("new", service.getLatestMessageId(chat, ada))
            assertEquals(503, assertFailsWith<ConversationRefusedException> { service.getLatestMessageId("long", ada) }.status.value)
        }
    }

    @Test
    fun `an index that doesn't answer in time isn't followed by the table, which would take as long again`() {
        runBlocking { plainChat(3) }
        val ofTable = AtomicInteger()
        val silent = spyk(ddb).also { client ->
            every { client.query(any<QueryRequest>()) } answers {
                val request = firstArg<QueryRequest>()
                if (request.indexName() == MESSAGE_SEQUENCE_GSI_KEY) throw ApiCallTimeoutException.create(15_000)
                if (request.tableName() == MESSAGE_TABLE) ofTable.incrementAndGet()
                ddb.query(request)
            }
        }
        val service = Instance(silent).service
        runBlocking {
            for (read in listOf<suspend () -> Any?>({ service.getConversationPage(chat, ada) }, { service.getConversationOutline(chat, ada) }, { service.getLatestMessageId(chat, ada) })) {
                assertEquals(503 to 5L, assertFailsWith<ApiCallTimeoutException> { read() }.refusal()?.let { it.status.value to it.retryAfterSeconds })
            }
        }
        assertEquals(0, ofTable.get())
    }

    @Test
    fun `the row, and the table while there is no index, are read as they are now`() {
        runBlocking { plainChat(3) }
        val asked = mutableListOf<Pair<String, Boolean?>>()
        val watching = seeing(null)
        every { watching.getItem(any<GetItemRequest>()) } answers { firstArg<GetItemRequest>().let { asked += it.tableName() + it.projectionExpression() to it.consistentRead(); ddb.getItem(it) } }
        every { watching.query(any<QueryRequest>()) } answers { firstArg<QueryRequest>().let { if (it.tableName() == MESSAGE_TABLE) asked += it.projectionExpression() to it.consistentRead(); ddb.query(it) } }
        val conversations = Instance(watching).conversations
        runBlocking {
            conversations.getConversationHead(ada, chat)
            conversations.messageHeads(chat, usageOf = ada).toList()
            conversations.getNewestMessages(chat, emptyList())
        }
        assertEquals(3, asked.size)
        assertEquals(setOf<Boolean?>(true), asked.map { it.second }.toSet(), "$asked")
    }

    @Test
    fun `without the index a chat past today's limit is refused, never cut without a word`() {
        runBlocking { plainChat(30, size = 200_000) }
        serve(Instance(seeing(null), ConversationLimits(readHeapBytes = 11 * mib))) {
            for (limit in listOf(null, 50)) assertEquals(413 to "CONVERSATION_TOO_LARGE", get(limit = limit).refusal)
        }
    }

    // ─── What was saved a moment ago ──────────────────────────────────────────

    private fun message(id: String, role: String, text: String, previous: String? = null) = Message(
        messageId = id, conversationId = chat, text = text, client = "REACT_APP", role = role, customerId = ada, sequence = 0, systemPrompt = "",
        aiConfig = if (role == "user") emptyList() else listOf(AIConfig(AIVendor.OPENAI, "m")), previousMessageId = previous,
    )

    @Test
    fun `a prompt and a reply the index doesn't list yet are on the newest page, and numbered on every other`() {
        runBlocking { plainChat(30) }
        val lagging = Instance(seeing(IndexStatus.ACTIVE, hides = { row -> !row.getValue("messageId").s().startsWith(chat) }))
        val run = PendingRun("new-r", "run-1", "OPENAI", "m")
        serve(lagging) {
            lagging.service.addMessageInConversation(message("new-p", "user", "And now?", "$chat-r29"))
            lagging.conversations.addPendingRun(ada, chat, run)

            val sent = get(limit = 2).chat
            assertEquals(listOf<String?>("new-p"), promptIds(sent))
            assertEquals("run-1" to listOf("new-r" to true), sent.pendingRunId to sent.promptAndResponseList.single().responses!!.map { it.messageId to it.inFlight })
            val before = get(limit = 2, cursor = sent.older!!.cursor).chat
            assertEquals(prompts(29..29), promptIds(before))
            assertTrue(before.pendingRunId == null && before.vendorTotals.isEmpty() && before.promptAndResponseList.single().responses!!.none { it.inFlight })

            // It is stopped: what it had written is saved, and its run ends.
            lagging.service.addMessageInConversation(message("new-r", "assistant", "Half an ans", "new-p"))
            lagging.conversations.removePendingRun(ada, chat, run)
            val stopped = get(limit = 2).chat
            assertEquals(listOf("Half an ans" to false), stopped.promptAndResponseList.single().responses!!.map { it.text to it.inFlight })
            assertNull(stopped.pendingRunId)
            assertEquals(31, joined(walk()).size)
            assertEquals("new-p", get(view = "outline").outline.last().promptMessageId)
        }
    }

    @Test
    fun `a page of turns that were deleted while the index still lists them goes on to the ones before`() {
        runBlocking { plainChat(5) }
        val gone = setOf("$chat-p3", "$chat-r3", "$chat-p4", "$chat-r4")
        val deleted = rows(chat).filter { it.getValue("messageId").s() in gone }
        gone.forEach { id -> ddb.deleteItem { it.tableName(MESSAGE_TABLE).key(mapOf("conversationId" to s(chat), "messageId" to s(id))) } }
        val lagging = spyk(seeing(IndexStatus.ACTIVE))
        every { lagging.query(any<QueryRequest>()) } answers {
            val page = ddb.query(firstArg<QueryRequest>())
            if (firstArg<QueryRequest>().indexName() == MESSAGE_SEQUENCE_GSI_KEY) page.toBuilder().items(page.items() + deleted).build() else page
        }
        serve(Instance(lagging)) {
            val newest = get(limit = 2).chat
            assertEquals(prompts(2..2) to 2, promptIds(newest) to newest.older!!.turns)
        }
    }

    @Test
    fun `the row keeps the newest messages it names, and no more than it needs`() = runBlocking<Unit> {
        conversation()
        val instance = Instance()
        repeat(70) { i -> instance.service.addMessageInConversation(message("m%02d".format(i), if (i % 2 == 0) "user" else "assistant", "text $i")) }
        val named = instance.conversations.getConversationHead(ada, chat).recentMessageIds
        assertTrue(named.containsAll((54..69).map { "m%02d".format(it) }), "$named")

        // An hour later.
        fun renamed(entries: List<String>) = ddb.updateItem { u ->
            u.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to s(ada), "conversationId" to s(chat)))
                .updateExpression("SET recentMessages = :r").expressionAttributeValues(mapOf(":r" to AttributeValue.fromSs(entries)))
        }
        val hourAgo = System.currentTimeMillis() - 3_600_000
        renamed((0..69).map { RecentMessage(hourAgo + it, "m%02d".format(it)).encode() })
        instance.service.addMessageInConversation(message("m70", "user", "text 70"))
        assertEquals((55..70).map { "m%02d".format(it) }, instance.conversations.getConversationHead(ada, chat).recentMessageIds.sorted())
    }

    @Test
    fun `a row drops the names that are old, those it can't read, and never holds more than 200`() {
        val now = 1_766_800_000_000
        fun names(count: Int, age: Long) = List(count) { RecentMessage(now - age - it, "$age-$it").encode() }
        fun left(entries: List<String>) = (entries - RecentMessage.surplus(entries, now).toSet()).map { RecentMessage.decode(it)?.messageId }
        assertEquals(32, left(names(32, 60_000)).size)
        assertEquals((0..15).map { "60000-$it" }, left(names(33, 60_000)))
        assertEquals((0..19).map { "0-$it" }, left(names(20, 0) + names(30, 60_000)))
        assertEquals((0..9).map { "0-$it" } + (0..5).map { "60000-$it" }, left(names(10, 0) + names(30, 60_000) + "nonsense"))
        assertEquals((0..199).map { "0-$it" }, left(names(500, 0)))
    }

    @Test
    fun `what a Mac pushed is on the newest page before the index lists it`() {
        runBlocking { plainChat(2) }
        // The index lists each only some seconds after it was saved.
        val savedAt = mutableMapOf<String, Long>()
        val lagging = Instance(seeing(IndexStatus.ACTIVE, hides = { row -> savedAt[row.getValue("messageId").s()]?.let { System.currentTimeMillis() - it < 9_000 } ?: false }))
        serve(lagging) {
            suspend fun push(numbers: IntRange) = numbers.forEach { i ->
                savedAt["m$i"] = System.currentTimeMillis()
                val sent = message("m$i", if (i % 2 == 0) "user" else "assistant", "text $i", if (i == 4) "$chat-r1" else "m${i - 1}").copy(sequence = i)
                assertTrue(lagging.conversations.insertSyncedMessage(ada, sent, Space.CHAT))
            }
            push(4..7)
            assertEquals(listOf<String?>("m4", "m6"), promptIds(get(limit = 4).chat))
            push(8..60)
            val all = joined(walk())
            assertEquals(prompts(0..1) + (4..60 step 2).map { "m$it" }, all.map { it.promptMessageId }, "all of a burst")
            assertEquals((5..59 step 2).map { "m$it" }, all.drop(2).flatMap { turn -> turn.responses!!.map { it.messageId } })
        }
    }

    @Test
    fun `a fork opens whole at once`() = runBlocking<Unit> {
        plainChat(20)
        // The index lists the fork's last copies only a while after they are asked for.
        var askedAt: Long? = null
        val lagging = Instance(seeing(IndexStatus.ACTIVE, hides = { row ->
            !row.getValue("messageId").s().startsWith(chat) && row.getValue("sequence").n().toInt() > 20 &&
                System.nanoTime() - (askedAt ?: System.nanoTime().also { askedAt = it }) < 300_000_000
        }))
        val fork = lagging.management.forkConversation(chat, "$chat-r19", ada).conversationId
        serve(lagging) { assertEquals(20, joined(walk(conversationId = fork)).size) }
    }

    @Test
    fun `what follows a fork comes after its copies, however late the index lists them`() = runBlocking<Unit> {
        plainChat(60)
        val lagging = Instance(seeing(IndexStatus.ACTIVE, hides = { row -> !row.getValue("messageId").s().startsWith(chat) && row.getValue("sequence").n().toInt() >= 100 }))
        val fork = lagging.management.forkConversation(chat, "$chat-r59", ada).conversationId
        val last = lagging.service.getLatestMessageId(fork, ada)!!
        assertEquals("$chat-r59", lagging.conversations.getMessage(fork, last)?.forkedFromMessageId)
        lagging.service.addMessageInConversation(message("next", "user", "And then?", last).copy(conversationId = fork))
        assertEquals(120, lagging.conversations.getMessage(fork, "next")?.sequence)
    }

    @Test
    fun `a fork that was made is answered even when nobody can say what the index lists of it`() = runBlocking<Unit> {
        plainChat(3)
        val broken = seeing(IndexStatus.ACTIVE)
        every { broken.query(match<QueryRequest> { r -> r.tableName() == MESSAGE_TABLE && r.expressionAttributeValues()[":cid"]?.s() != chat }) } throws IllegalStateException("no connection")
        val fork = Instance(broken).management.forkConversation(chat, "$chat-r2", ada).conversationId
        serve { assertEquals(3, joined(walk(conversationId = fork)).size) }
    }

    // ─── Who may read ─────────────────────────────────────────────────────────

    @Test
    fun `a stranger gets neither a page nor an outline, with a cursor or without, as for a chat that isn't there`() {
        runBlocking { plainChat(60) }
        serve {
            val cursor = get(limit = 50).chat.older!!.cursor
            val unknown = get(conversationId = "none", limit = 50).refusal
            assertEquals(403 to "ACCESS_DENIED", unknown)
            for (viewer in listOf(stranger, anyone)) {
                assertEquals(unknown, get(viewer, limit = 50).refusal)
                assertEquals(unknown, get(viewer, limit = 50, cursor = cursor).refusal)
                assertEquals(unknown, get(viewer, limit = 50, cursor = "nonsense").refusal, "a cursor is looked at after the reader")
                assertEquals(unknown, get(viewer, view = "outline").refusal)
                assertEquals(unknown, get(viewer).refusal)
            }
        }
    }

    @Test
    fun `access that ends between two pages ends them`() {
        runBlocking { plainChat(60) }
        serve {
            suspend fun endsBy(viewer: String, share: String, end: suspend () -> Unit) {
                shares.shareConversationWithCustomer(chat, share, ada, ShareRole.VIEW)
                val cursor = get(viewer, limit = 50).chat.older!!.cursor
                assertEquals(200, get(viewer, limit = 50, cursor = cursor).status)
                end()
                assertEquals(403 to "ACCESS_DENIED", get(viewer, limit = 50, cursor = cursor).refusal)
                assertEquals(403 to "ACCESS_DENIED", get(viewer, view = "outline").refusal)
            }
            endsBy(ben, ben) { shares.unshareConversationWithCustomer(chat, ben) }
            endsBy(anyone, anyone) { shares.unshareConversationWithCustomer(chat, anyone) }
            endsBy(stranger, anyone) { blocks.block(CustomerBlock(ada, stranger, null, null, Instant.now().toString())) }
            shares.unshareConversationWithCustomer(chat, anyone)
        }
    }

    @Test
    fun `a chat that is deleted between two pages is gone`() {
        runBlocking { plainChat(60) }
        serve {
            val cursor = get(limit = 50).chat.older!!.cursor
            ddb.deleteItem { it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to s(ada), "conversationId" to s(chat))) }
            assertEquals(403 to "ACCESS_DENIED", get(limit = 50, cursor = cursor).refusal)
            assertEquals(403 to "ACCESS_DENIED", get(view = "outline").refusal)
        }
    }

    @Test
    fun `what a deleted chat leaves behind names none of its messages, and is read like a chat there never was`() {
        val instance = Instance()
        runBlocking {
            conversation()
            listOf("user", "assistant", "user", "assistant").forEachIndexed { i, role -> instance.service.addMessageInConversation(message("m$i", role, "text $i", if (i == 0) null else "m${i - 1}")) }
        }
        serve(instance) {
            val cursor = get(limit = 1).chat.older!!.cursor
            val purge = PurgeRepository(ddb, logger)
            purge.deleteConversationRow(ada, chat)
            purge.deleteMessages(chat)
            assertEquals(emptyList(), instance.conversations.getConversationHead(ada, chat).recentMessageIds)
            assertNotNull(instance.conversations.getConversationRow(ada, chat), "its row stays, marked as deleted")
            val never = get(conversationId = "never").refusal
            assertEquals(403 to "ACCESS_DENIED", never)
            for (answer in listOf(get(), get(limit = 50), get(limit = 1, cursor = cursor), get(view = "outline"))) assertEquals(never, answer.refusal)
        }
    }

    @Test
    fun `a cursor of another chat, a changed one and one that names no turn are refused`() {
        runBlocking { plainChat(60); plainChat(60, "chat-2") }
        fun cursor(vararg values: Pair<String, String>) =
            Base64.getUrlEncoder().withoutPadding().encodeToString(values.joinToString(",", "{", "}") { (k, v) -> "\"$k\":\"$v\"" }.toByteArray())
        serve {
            val mine = get(limit = 50).chat.older!!.cursor
            assertEquals(mine, cursor("conversationId" to chat, "before" to "$chat-p35"))
            val bad = mapOf(
                "another chat's" to get(conversationId = "chat-2", limit = 50).chat.older!!.cursor, "cut" to mine.dropLast(3), "garbage" to "%%%",
                "of another chat's turn" to cursor("conversationId" to chat, "before" to "chat-2-p35"), "of a reply" to cursor("conversationId" to chat, "before" to "$chat-r35"),
                "of no turn" to cursor("conversationId" to chat), "of no chat" to cursor("before" to "$chat-p35"),
            )
            for ((name, value) in bad) assertEquals(400 to "CONVERSATION_CURSOR_INVALID", get(limit = 50, cursor = value).refusal, name)
            assertEquals(prompts(35..59), promptIds(get(limit = 50, cursor = "").chat), "an empty one is none")
        }
    }

    @Test
    fun `outside the Mac app a build chat's pages carry no message and its outline is refused`() {
        runBlocking {
            plainChat(60, space = Space.BUILD)
            shares.shareConversationWithCustomer(chat, anyone, ada, ShareRole.VIEW)
        }
        serve {
            val cursor = get(limit = 50).chat.older!!.cursor
            for (viewer in listOf(ada, stranger, anyone)) {
                for (page in listOf(null, cursor)) {
                    val answer = get(viewer, limit = 50, cursor = page, userAgent = "Mozilla/5.0")
                    assertTrue(answer.chat.contentWithheld && answer.chat.promptAndResponseList.isEmpty() && answer.chat.older == null, answer.body)
                    assertFalse("question" in answer.body)
                }
                assertEquals(403 to "CONVERSATION_OPENS_IN_MAC_APP", get(viewer, view = "outline", userAgent = "Mozilla/5.0").refusal)
            }
            assertEquals(60, get(view = "outline").outline.size)
        }
    }

    @Test
    fun `a guest's older pages and outline name nobody's account, spending or instruction`() {
        runBlocking {
            conversation()
            store((0 until 40).flatMap { t ->
                val author = if (t in 10..14) ben else ada
                listOf(
                    row("p$t", "user", 2 * t, "question $t", author) + mapOf(
                        "instructionId" to s("INS-$author"), "instructionVersion" to s("7"),
                        "attachments" to AttributeValue.fromL(listOf(AttributeValue.fromM(mapOf("attachmentId" to s("att"), "s3Key" to s("customers/$author/attachments/att"), "mediaType" to s("image/png"))))),
                    ),
                    row("r$t", "assistant", 2 * t + 1, "answer $t", author) + mapOf(
                        "costUsd" to n(0.123), "inputTokens" to n(4567), "learnedFactsJson" to s("""[{"text":"a secret"}]"""),
                    ),
                )
            })
            shares.shareConversationWithCustomer(chat, ben, ada, ShareRole.EDIT)
            shares.shareConversationWithCustomer(chat, stranger, ada, ShareRole.VIEW)
            shares.shareConversationWithCustomer(chat, anyone, ada, ShareRole.VIEW)
        }
        serve {
            for (viewer in listOf(stranger, anyone)) {
                val answers = mutableListOf(get(viewer, view = "outline"), get(viewer, limit = 10))
                while (answers.last().chat.older != null) answers += get(viewer, limit = 10, cursor = answers.last().chat.older!!.cursor)
                assertEquals(9, answers.size)
                for (answer in answers) for (secret in listOf(ada, ben, "INS-", "4567", "0.123", "a secret", "customers/")) assertFalse(secret in answer.body, "$viewer: $secret in ${answer.body.take(300)}")
                for (page in answers.drop(1)) assertTrue(page.chat.older?.usage.orEmpty().isEmpty() && page.chat.older?.instruction == null && page.chat.vendorTotals.isEmpty())
                val names = answers.first().outline.map { it.sender.customerId }
                assertEquals(List(40) { if (it in 10..14) "participant-2" else "participant-1" }, names, "by who came first in the whole chat")
                assertEquals(names, joined(answers.drop(1).map { it.chat }).map { it.sender!!.customerId }, "the same on every page")
            }
            // Ben sees his own numbers and instruction, and none of Ada's.
            val his = get(ben, limit = 50).chat.older!!
            assertEquals(listOf(5 * 4567), his.usage.map { it.inputTokens })
            assertEquals("INS-$ben", his.instruction!!.instructionId)
        }
    }

    @Test
    fun `nobody but the person gets the email address that is their profile name, whole, by page or in the outline (UA-808)`() {
        runBlocking {
            plainChat(3)
            store(listOf(row("his", "user", 6, "ben's question", ben, previous = "$chat-r2")))
            for ((customer, name) in listOf(ada to "ada@example.com", ben to "Ben Baker")) ddb.putItem {
                it.tableName(CUSTOMER_PROFILE_TABLE).item(mapOf("sub" to s("auth0|$customer"), "client" to s("REACT_APP"), "customerId" to s(customer), "username" to s(customer), "name" to s(name)))
            }
            shares.shareConversationWithCustomer(chat, ben, ada, ShareRole.EDIT)
            shares.shareConversationWithCustomer(chat, anyone, ada, ShareRole.VIEW)
        }
        serve {
            for (viewer in listOf(ada, ben, stranger, anyone)) {
                val names = List(3) { "ada@example.com".takeIf { viewer == ada } } + "Ben Baker"
                val answers = listOf(get(viewer), get(viewer, view = "outline"))
                assertEquals(names, answers[0].chat.promptAndResponseList.map { it.sender!!.name }, viewer)
                assertEquals(names, answers[1].outline.map { it.sender.name }, viewer)
                assertEquals(names, joined(walk(viewer) { 1 }).map { it.sender!!.name }, viewer)
                assertEquals(viewer == ada, answers.any { "ada@example.com" in it.body }, viewer)
            }
        }
    }

    // ─── Copies of a prompt ───────────────────────────────────────────────────

    /** [turns] turns as an old app left them: the prompt once more for each of the other vendors, each copy in answer to the one before, and a reply to each. */
    private suspend fun chatOfCopies(turns: Int, copies: Int, size: Int = 20) {
        conversation()
        var sequence = 0
        var last: String? = null
        store((0 until turns).flatMap { t ->
            (0..copies).flatMap { c ->
                val prompt = row("p$t-$c", "user", sequence++, "question $t ".padEnd(size, '.'), previous = if (c == 0) last else "p$t-${c - 1}")
                val reply = row("r$t-$c", "assistant", sequence++, "answer $t from $c", previous = "p$t-$c")
                last = "r$t-$c"
                listOf(prompt, reply)
            }
        })
    }

    /** Counts what the message table is asked for; what a read of the whole chat took is multiplied by [cost], and [hidden] isn't in it. */
    private inner class Counting(cost: Double = 1.0, hidden: String? = null) {
        var byId = 0
        var passes = 0
        val client: DynamoDbClient = spyk(ddb).also { client ->
            every { client.batchGetItem(any<BatchGetItemRequest>()) } answers { byId++; ddb.batchGetItem(firstArg<BatchGetItemRequest>()) }
            every { client.query(any<QueryRequest>()) } answers {
                val request = firstArg<QueryRequest>()
                if (request.tableName() != MESSAGE_TABLE || request.indexName() != null) return@answers ddb.query(request)
                passes++
                // A page at a time, so an end can come between two.
                val page = ddb.query(request.toBuilder().limit(200).build())
                page.toBuilder().items(page.items().filterNot { it["messageId"]?.s() == hidden })
                    .consumedCapacity(page.consumedCapacity().toBuilder().capacityUnits(page.consumedCapacity().capacityUnits() * cost).build()).build()
            }
        }
    }

    @Test
    fun `a chat with a copy of every prompt per vendor is read through once for them, not asked for ten at a time`() {
        runBlocking { chatOfCopies(turns = 120, copies = 3) }
        // The newest copy is too new for the replica that is read through.
        val counting = Counting(hidden = "p119-3")
        serve(Instance(counting.client)) {
            val page = get(limit = 50)
            assertEquals((114..119).map { "p$it-0" }, promptIds(page.chat))
            assertEquals(List(6) { 4 }, page.chat.promptAndResponseList.map { it.responses!!.size })
            assertEquals(114, page.chat.older!!.turns)
            assertTrue(counting.byId <= 10 && counting.passes <= 6, "${counting.byId} requests by id, ${counting.passes} pages read through")
        }
        serve { assertEquals((0..119).map { "p$it-0" }, joined(walk()).map { it.promptMessageId }) }
    }

    @Test
    fun `reading through for copies ends, and the prompts it didn't reach count as different ones`() {
        runBlocking { chatOfCopies(turns = 120, copies = 3) }
        val dear = Counting(cost = 1_000.0)
        serve(Instance(dear.client)) {
            val turns = get(view = "outline").outline
            assertTrue(turns.size in 200..470, "${turns.size} turns of 480 prompts")
            assertEquals(480, turns.sumOf { it.responseMessageIds.size })
        }
        assertTrue(dear.passes <= 6, "${dear.passes} pages read through, of 5 for each of two whole passes")
    }

    @Test
    fun `no more than 8 MB of prompts are compared`() {
        // 21 of these are 8 MB.
        runBlocking { conversation(); store((0 until 24).map { row("p%02d".format(it), "user", it, "x".repeat(390_000), previous = if (it == 0) null else "p%02d".format(it - 1)) }) }
        serve { assertEquals(listOf("p00", "p21", "p22", "p23"), get(view = "outline").outline.map { it.promptMessageId }) }
    }

    // ─── What a read may hold ─────────────────────────────────────────────────

    @Test
    fun `everything an outline and a page's map keep is counted, however small each is`() {
        val turns = 1_500
        runBlocking { plainChat(turns, size = PREVIEW) }
        val heads = runBlocking { Instance().conversations.messageHeads(chat, usageOf = ada).toList() }.sumOf { HeapWeight.ofHead(it) }
        val outline = turns * (HeapWeight.ofOutlineTurn(1) + HeapWeight.ofText("x".repeat(PREVIEW), parsed = false))
        serve(Instance(limits = ConversationLimits(readHeapBytes = heads + outline))) { assertEquals(turns, get(view = "outline").outline.size) }
        // Any of the three left out would leave room.
        serve(Instance(limits = ConversationLimits(readHeapBytes = heads + outline - 1))) { assertEquals(413 to "CONVERSATION_TOO_LARGE", get(view = "outline").refusal) }
        serve(Instance(limits = ConversationLimits(readHeapBytes = heads - 1))) { assertEquals(413 to "CONVERSATION_TOO_LARGE", get(limit = 1).refusal) }
    }

    @Test
    fun `what a read by id doesn't bring is asked for again, one by one`() {
        runBlocking { plainChat(20) }
        val missing = spyk(ddb)
        every { missing.batchGetItem(any<BatchGetItemRequest>()) } answers {
            val answer = ddb.batchGetItem(firstArg<BatchGetItemRequest>())
            answer.toBuilder().responses(answer.responses().mapValues { it.value.drop(1) }).build()
        }
        serve(Instance(missing)) {
            val pages = joined(walk { 10 })
            assertEquals(prompts(0..19), pages.map { it.promptMessageId })
            assertEquals((0..19).map { listOf("$chat-r$it") }, pages.map { turn -> turn.responses!!.map { it.messageId } })
        }
    }

    // ─── The outline ──────────────────────────────────────────────────────────

    @Test
    fun `a prompt without its app or its text is a turn on its page as in the outline`() {
        runBlocking {
            conversation()
            store(listOf(
                row("p0", "user", 0, "first"), row("r0", "assistant", 1, "one", previous = "p0"),
                row("p1", "user", 2, "no app", previous = "r0") - "client", row("r1", "assistant", 3, "two", previous = "p1") - "client",
                row("p2", "user", 4, "", previous = "r1") - "text", row("r2", "assistant", 5, "three", previous = "p2"),
            ))
        }
        serve {
            val turns = get(view = "outline").outline
            assertEquals(listOf("p0" to listOf("r0"), "p1" to listOf("r1"), "p2" to listOf("r2")), turns.map { it.promptMessageId to it.responseMessageIds })
            assertEquals(turns.map { it.promptMessageId }, joined(walk()).map { it.promptMessageId })
            assertEquals(turns.map { it.promptMessageId }, promptIds(get().chat))
        }
    }

    @Test
    fun `the outline has the start of every prompt, and never half a character`() {
        runBlocking {
            conversation()
            store(listOf("short", "x".repeat(119) + "😀 and more", "y".repeat(118) + "😀 and more", "z".repeat(120), "").mapIndexed { i, text -> row("p$i", "user", i * 2, text) })
        }
        serve {
            assertEquals(listOf("short", "x".repeat(119), "y".repeat(118) + "😀", "z".repeat(120), ""), get(view = "outline").outline.map { it.preview })
            assertEquals(promptIds(get(view = "summary").chat), promptIds(get().chat), "a view nobody knows is none")
        }
    }

    @Test
    fun `an outline of many turns reads through the chat instead of asking for every prompt`() {
        val turns = PROMPTS_BY_ID + 100
        runBlocking { plainChat(turns) }
        var asked = 0
        val watching = spyk(ddb)
        every { watching.batchGetItem(any<BatchGetItemRequest>()) } answers { asked++; ddb.batchGetItem(firstArg<BatchGetItemRequest>()) }
        every { watching.query(any<QueryRequest>()) } answers {
            val page = ddb.query(firstArg<QueryRequest>())
            // The newest prompt is too new for the replica that is read through.
            if (firstArg<QueryRequest>().let { it.tableName() != MESSAGE_TABLE || it.indexName() != null }) page
            else page.toBuilder().items(page.items().filterNot { it["messageId"]?.s() == "$chat-p${turns - 1}" }).build()
        }
        serve(Instance(watching)) {
            assertEquals((0 until turns).map { "question $it ".padEnd(20, '.') }, get(view = "outline").outline.map { it.preview })
            assertEquals(1, asked, "for the newest prompt alone")
        }
    }

    @Test
    fun `an outline that has read enough leaves the oldest turns without a preview`() {
        runBlocking { plainChat(30) }
        val costly = spyk(ddb)
        every { costly.batchGetItem(any<BatchGetItemRequest>()) } answers {
            ddb.batchGetItem(firstArg<BatchGetItemRequest>()).toBuilder().consumedCapacity({ it.tableName(MESSAGE_TABLE).capacityUnits(10_000.0) }).build()
        }
        serve(Instance(costly)) {
            val outline = get(view = "outline").outline
            assertEquals(prompts(0..29), outline.map { it.promptMessageId })
            assertEquals(List(20) { true } + List(10) { false }, outline.map { it.preview.isEmpty() })
        }
    }

    @Test
    fun `a page's turn numbers count what the pages before it hold`() {
        runBlocking { plainChat(12) }
        serve {
            val pages = walk { 6 }
            assertEquals(listOf(9, 6, 3, null), pages.map { it.older?.turns })
            assertTrue(pages.all { it.role == ShareRole.OWNER && it.space == Space.CHAT })
        }
    }

    private companion object {
        val json = Json { ignoreUnknownKeys = true }
        /** A prompt that is its own preview. */
        const val PREVIEW = 100
    }
}
