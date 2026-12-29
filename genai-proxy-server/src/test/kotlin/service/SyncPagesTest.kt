package com.genflowly.service

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_CUSTOMER_UPDATED_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_SYNC_GSI_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_HELPERS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.MEMORY_ITEM_PREFIX
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.VERSION_KEY
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.DatabaseBusyException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.refusal
import com.genflowly.models.Conversation
import com.genflowly.models.Instruction
import com.genflowly.models.Message
import com.genflowly.models.Part
import com.genflowly.models.PartBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.SyncKind
import com.genflowly.models.api.Helper
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.repository.MemoryOp
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.SequenceClock
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.utils.HeapWeight
import io.mockk.every
import io.mockk.mockk
import io.mockk.spyk
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.time.Instant
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.core.exception.ApiCallTimeoutException
import software.amazon.awssdk.core.exception.SdkClientException
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemResponse
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable

/** What a Mac's pull carries beside the conversations, when there is more of it than one page holds. */
@Tag("contract")
class SyncPagesTest {
    private val mib = 1024L * 1024
    private val limits = ConversationLimits(readHeapBytes = 16 * mib, pullPageHeapBytes = 1 * mib, pullPageReadBytes = 4 * mib)
    /** What another instance writes just after the counter, or a listing by [listing], was next read. */
    @Volatile private var afterCounter: (suspend () -> Unit)? = null
    @Volatile private var afterListing: (suspend () -> Unit)? = null
    @Volatile private var listing = CONVERSATION_SYNC_GSI_KEY
    /** What happens the moment a message is stored. */
    @Volatile private var afterMessage: (() -> Unit)? = null
    /** The conversations and agents no index shows yet, as for a moment after they were written. */
    @Volatile private var unlisted = emptySet<String>()
    /** The numbers at which an index still shows these agents. */
    @Volatile private var outdated = emptyMap<String, Long>()
    /** The messages a read doesn't show yet, though their numbers are counted: a transaction's rows become readable one by one. */
    @Volatile private var unread = emptySet<String>()
    /** The table no read gets an answer from within its limit. */
    @Volatile private var silent: String? = null
    /** The table every read by key fails from. */
    @Volatile private var failing: String? = null
    /** The key no batch read has the capacity for. */
    @Volatile private var putOff: String? = null
    /** While it is set, no number is taken. */
    @Volatile private var refusing = false
    private val queries = ConcurrentLinkedQueue<QueryRequest>()
    private val ddb = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { proxy, method, args ->
        // A paginator reads its pages through the client it was made with.
        if (method.name == "queryPaginator") return@newProxyInstance QueryIterable(proxy as DynamoDbClient, args!!.first() as QueryRequest)
        if (refusing && (args?.firstOrNull() as? TransactWriteItemsRequest)?.takesNumber() == true) throw DynamoDbException.builder().message("unavailable").statusCode(503).build()
        if (silent != null && (args?.firstOrNull() as? GetItemRequest)?.tableName() == silent) throw ApiCallTimeoutException.create(15_000)
        if (failing != null && (args?.firstOrNull() as? GetItemRequest)?.tableName() == failing) throw DynamoDbException.builder().message("internal").statusCode(500).build()
        (args?.firstOrNull() as? BatchGetItemRequest)?.let { batch -> putOff?.let { return@newProxyInstance partial(batch, without = it) } }
        val answer = try { method.invoke(DynamoDbLocal.client, *args.orEmpty()) } catch (e: InvocationTargetException) { throw e.targetException }
        when (val request = args?.firstOrNull()) {
            is GetItemRequest -> if (request.tableName() == CUSTOMER_PREFERENCES_TABLE) afterCounter?.let { write -> afterCounter = null; runBlocking { write() } }
            is TransactWriteItemsRequest -> if (request.storesMessage()) afterMessage?.let { ends -> afterMessage = null; ends() }
            is QueryRequest -> {
                queries += request
                if (request.indexName() == listing) afterListing?.let { write -> afterListing = null; runBlocking { write() } }
                if (request.indexName() != null && outdated.isNotEmpty()) return@newProxyInstance (answer as QueryResponse).let { whole ->
                    whole.toBuilder().items(whole.items().map { row -> outdated[row[GRAPH_ID_KEY]?.s()]?.let { row + (SYNC_SEQ_KEY to AttributeValue.fromN("$it")) } ?: row }).build()
                }
                if (request.indexName() != null && unlisted.isNotEmpty()) return@newProxyInstance lagging(request, answer as QueryResponse)
                if (request.tableName() == MESSAGE_TABLE && unread.isNotEmpty()) return@newProxyInstance (answer as QueryResponse).let { whole ->
                    whole.toBuilder().items(whole.items().filterNot { it["messageId"]?.s() in unread }).build()
                }
            }
        }
        answer
    } as DynamoDbClient

    private fun partial(batch: BatchGetItemRequest, without: String): BatchGetItemResponse {
        val (table, asked) = batch.requestItems().entries.single()
        val (left, read) = asked.keys().partition { key -> key.values.any { it.s() == without } }
        val answer = if (read.isEmpty()) BatchGetItemResponse.builder().responses(emptyMap())
            else DynamoDbLocal.client.batchGetItem(batch.toBuilder().requestItems(mapOf(table to asked.toBuilder().keys(read).build())).build()).toBuilder()
        return answer.unprocessedKeys(if (left.isEmpty()) emptyMap() else mapOf(table to asked.toBuilder().keys(left).build())).build()
    }

    private fun TransactWriteItemsRequest.takesNumber() = transactItems().any { it.update()?.tableName() == CUSTOMER_PREFERENCES_TABLE }
    private fun TransactWriteItemsRequest.storesMessage() = transactItems().any { it.put()?.tableName() == MESSAGE_TABLE }

    /** What [request]'s index answers while it lacks [unlisted]; with them it is [whole]. */
    private fun lagging(request: QueryRequest, whole: QueryResponse): QueryResponse {
        val rows = DynamoDbLocal.client.query(request.toBuilder().limit(null).build()).items().filterNot { (it[CONVERSATION_ID_KEY] ?: it[GRAPH_ID_KEY])?.s() in unlisted }
        val page = rows.take(request.limit() ?: rows.size)
        return QueryResponse.builder().items(page).apply { if (page.size < rows.size) lastEvaluatedKey(page.last().filterKeys { it in whole.lastEvaluatedKey() }) }.build()
    }

    private val logger = KotlinLogging.logger("SyncPagesTest")
    private val reads = ConversationReads(limits)
    private val sequenceClock = SequenceClock()
    private val sequence = BuildSyncSequenceRepository(ddb, logger, now = sequenceClock)
    private val feed = SyncChangeRepository(ddb, sequence)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, reads)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val graphs = GraphRepository(ddb, logger)
    private val lists = ItemLists(ddb, reads)
    private val memoryOps = MemoryOpLog(ddb, sequence)
    private val memories = MemoryRepository(ddb, logger, lists.versions, ops = memoryOps)
    private val agents = GraphService(graphs, lists.instructionRepository, mockk(relaxed = true), mockk(relaxed = true), reads = reads)
    private val specs = AgentSpecService(agents, mockk(relaxed = true), lists.instructionRepository, lists.instructions, reads = reads)
    private var now: Instant = Instant.now()
    private val memorySync = spyk(MemorySyncService(memories, mockk(), memoryOps))
    private val sync = BuildSyncService(
        conversations, projects, mockk(), mockk(), graphs, agents, specs, sequence, CodingAuditRepository(ddb, logger, { _, _ -> null }), clock = { now },
        parts = lists.parts, instructions = lists.instructions, syncChanges = feed, memorySync = memorySync,
    )

    private val ada = "CU-ada"
    private val bob = "CU-bob"
    private val large = 200_000

    @BeforeEach
    fun setUp() {
        ItemLists.recreateTables()
        DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
            CUSTOMER_MEMORY_TABLE, CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, CUSTOMER_AGENT_USAGE_TABLE, CUSTOMER_HELPERS_TABLE,
            PURGE_JOBS_TABLE,
        )
    }

    // ─── What an account has ──────────────────────────────────────────────────

    private suspend fun instruction(id: String, owner: String = ada, version: Int = 1, size: Int = large, blocks: List<String> = emptyList()) {
        lists.instructionRepository.saveInstruction(
            Instruction(id, owner, "Name of $id", "$version" + "x".repeat(size), version, blocks = blocks.map { PartBlock(it) }.ifEmpty { null })
        )
        feed.mark(listOf(owner), "instructions", id)
    }

    private suspend fun part(id: String, owner: String = ada, version: Int = 1, size: Int = large) {
        lists.versions.transact(listOf(lists.partRepository.versionPut(Part(id, owner, "Name of $id", "$version" + "x".repeat(size), version))), "part")
        feed.mark(listOf(owner), "parts", id)
    }

    private suspend fun agent(id: String, owner: String = ada, size: Int = large, type: String = "CODING_AGENT", instruction: String? = null, helper: String? = null) {
        val config = """{"prompt":"${"p".repeat(size)}"${instruction?.let { ",\"instruction_id\":\"$it\"" }.orEmpty()}${helper?.let { ",\"helper\":\"$it\"" }.orEmpty()}}"""
        graphs.createCustomerGraphNode(owner, "NOD-$id", type, "Step", config)
        graphs.createCustomerGraph(owner, id, "Agent $id", isDefault = false, nodeIds = listOf("NOD-$id"), edges = """{"edges":[]}""", entryPoint = "NOD-$id", category = "CODE")
        touchAgent(id, owner)
    }

    private suspend fun touchAgent(id: String, owner: String = ada) = sequence.allocate(owner) { seq ->
        listOf(TransactWriteItem.builder().update(
            Update.builder().tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf(GRAPH_ID_KEY to AttributeValue.fromS(id), VERSION_KEY to AttributeValue.fromN("0")))
                .updateExpression("SET #s = :s").expressionAttributeNames(mapOf("#s" to SYNC_SEQ_KEY))
                .expressionAttributeValues(mapOf(":s" to AttributeValue.fromN("$seq"))).build()
        ).build())
    }

    private suspend fun memory(n: Int, owner: String = ada, text: String = "Fact $n ".padEnd(480, 'x')) = memories.createMemory(
        owner, text, listOf(MemoryPlacement(null, MemoryKind.CORE)), null, MemorySourceType.USER, null, MemoryChangeCause(MemoryChangeType.ADDED_BY_YOU),
        memoryId = "$MEMORY_ITEM_PREFIX%05d".format(n),
    )

    private suspend fun conversation(id: String, space: Space = Space.BUILD, size: Int = 1_000) {
        conversations.createConversation(Conversation(conversationId = id, customerId = ada, client = "MAC_APP", space = space))
        conversations.createMessage(
            Message(messageId = "$id-m", conversationId = id, text = "y".repeat(size), client = "MAC_APP", role = "user", customerId = ada, sequence = 0,
                systemPrompt = "", aiConfig = emptyList(), previousMessageId = null, createdAt = Instant.now().toString()), preserveCreatedAt = true,
        )
        conversations.recordBuildMessages(ada, id, listOf("$id-m"))
    }

    private fun message(conversation: String, id: String, size: Int = 50) = Message(
        messageId = id, conversationId = conversation, text = "z".repeat(size), client = "MAC_APP", role = "user", customerId = ada, sequence = 1,
        systemPrompt = "", aiConfig = emptyList(), previousMessageId = null, createdAt = Instant.now().toString(),
    )

    /** A message [conversation] doesn't know of yet, and which has no number. */
    private suspend fun store(conversation: String, id: String, size: Int = 50, server: ConversationRepository = conversations) =
        server.createMessage(message(conversation, id, size), preserveCreatedAt = true)

    /** Another message in [conversation], as a turn stores it: written, its conversation moved to the front, then numbered. */
    private suspend fun say(conversation: String, id: String, size: Int = 50, server: ConversationRepository = conversations) {
        store(conversation, id, size, server)
        server.touchConversation(ada, conversation)
        server.recordBuildMessages(ada, conversation, listOf(id))
    }

    /** [chats] conversations of [space], each with three messages of [size] from yesterday; conv-0 is the last one a history lists. The messages' ids. */
    private suspend fun seedHistory(space: Space, size: Int = 100, chats: Int = 4): Set<String> {
        val yesterday = AttributeValue.fromS(Instant.now().minusSeconds(86_400).toString())
        return (0 until chats).map { "conv-$it" }.flatMap { id ->
            conversation(id, space, size)
            for (n in 2..3) say(id, "$id-$n", size)
            listOf("m", "2", "3").map { "$id-$it" }.onEach { message ->
                DynamoDbLocal.client.updateItem {
                    it.tableName(MESSAGE_TABLE).key(mapOf(CONVERSATION_ID_KEY to AttributeValue.fromS(id), "messageId" to AttributeValue.fromS(message)))
                        .updateExpression("SET updatedAt = :y").expressionAttributeValues(mapOf(":y" to yesterday))
                }
            }
        }.toSet()
    }

    /** A change of every kind the feed carries, to what [seedForChanges] left. */
    private suspend fun changeOneOfEach() {
        say("conv-two", "two-2")
        projects.renameProject(ada, "PRJ-kept", "Renamed")
        part("PRT-1", version = 2, size = 10)
        instruction("INS-1", version = 2, size = 10)
        agent("GRP-late", size = 10)
        memory(1)
        assertTrue(conversations.tombstoneBuildConversation(ada, "conv-gone", Instant.now().toString()))
        assertTrue(projects.tombstoneBuildProject(ada, "PRJ-gone", Instant.now().toString()))
    }

    private suspend fun seedForChanges() {
        for (id in listOf("one", "two", "gone")) conversation("conv-$id")
        for (id in listOf("PRJ-kept", "PRJ-gone")) projects.upsertSyncedProject(ada, id, "Name", Instant.now().toString(), Instant.now().toString())
        part("PRT-1", size = 10); instruction("INS-1", size = 10)
    }

    private fun assertHasOneOfEach(mac: Mac) {
        assertTrue("two-2" in mac.ids("messages"), "message")
        assertEquals("Renamed", mac.held.getValue("projects" to "PRJ-kept").field("name"))
        assertEquals(listOf("2", "2"), listOf("parts" to "PRT-1", "instructions" to "INS-1").map { mac.held.getValue(it).field("version") })
        assertEquals(listOf("GRP-late"), mac.ids("agents"))
        assertEquals(listOf("${MEMORY_ITEM_PREFIX}00001"), mac.ids("memoryOps"))
        assertEquals(setOf("conversations" to "conv-gone", "projects" to "PRJ-gone"), mac.gone)
    }

    // ─── A Mac ────────────────────────────────────────────────────────────────

    private fun JsonObject.rows(table: String) = this[table]?.jsonArray.orEmpty().map { it.jsonObject }
    private fun JsonObject.field(name: String) = this[name]!!.jsonPrimitive.content

    /** What a Mac holds: each table's rows by id, the last one that came, and how often each came. */
    private class Mac {
        val held = linkedMapOf<Pair<String, String>, JsonObject>()
        val came = mutableMapOf<Pair<String, String>, Int>()
        val gone = mutableSetOf<Pair<String, String>>()
        val pages = mutableListOf<JsonObject>()
        fun ids(table: String) = held.keys.filter { it.first == table }.map { it.second }
    }

    private suspend fun page(cursor: String?, kinds: Set<SyncKind> = emptySet(), limit: Int = 200, spaces: Set<Space> = Space.entries.toSet()): JsonObject =
        reads.leased("mac") { sync.pull(ada, cursor, limit, spaces = spaces, kinds = kinds) }.also { assertEquals(0L, reads.inUse) }

    /** Every page from [since], as an installed Mac pulls: on from each cursor until there is no more. */
    private suspend fun pullAll(
        since: String? = null, kinds: Set<SyncKind> = emptySet(), limit: Int = 200, mac: Mac = Mac(), spaces: Set<Space> = Space.entries.toSet(),
        between: suspend (Int) -> Unit = {},
    ): Pair<Mac, String> {
        var cursor = since
        while (true) {
            val page = page(cursor, kinds, limit, spaces)
            mac.pages += page
            assertTrue(page.toString().length < 2 * mib, "a page of ${page.toString().length}")
            for (table in listOf("projects", "agents", "parts", "instructions", "conversations", "messages")) page.rows(table).forEach { row ->
                val key = table to row.field("id")
                mac.held[key] = row
                mac.came.merge(key, 1, Int::plus)
            }
            page.rows("memoryOps").forEach { op -> val key = "memoryOps" to op.field("target"); mac.held[key] = op; mac.came.merge(key, 1, Int::plus) }
            page.rows("tombstones").forEach { mac.gone += it.field("table") to it.field("id") }
            val before = cursor
            cursor = page.field("cursor")
            if (!page.field("hasMore").toBoolean()) return mac to cursor
            assertNotEquals(before, cursor, "a page that doesn't move the cursor would come for ever")
            assertTrue(mac.pages.size < 100, "still pulling")
            between(mac.pages.size)
        }
    }

    /** The cursor of a Mac that has all there is. The first changes after a history still come whole. */
    private suspend fun upToDate(): String = pullAll(pullAll().second).second

    private fun String.fields(): Map<String, String> = Json.decodeFromString(String(Base64.getUrlDecoder().decode(this)))
    private fun Map<String, String>.cursor(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(JsonObject(mapValues { JsonPrimitive(it.value) }).toString().toByteArray())

    @Test
    fun `a large account's first pull is as many pages as it takes, everything once and nothing of anyone else's`() = runBlocking<Unit> {
        repeat(9) { instruction("INS-$it"); part("PRT-$it") }
        repeat(4) { agent("GRP-$it") }
        agent("GRP-chat", type = "RESPONSE_GENERATOR")
        val named = List(3) { projects.createProject(ada, "P$it", Space.BUILD).projectId } + projects.createProject(ada, "Chat", Space.CHAT).projectId
        conversation("conv-build"); conversation("conv-chat", Space.CHAT)
        instruction("INS-bob", bob); part("PRT-bob", bob); agent("GRP-bob", bob); projects.createProject(bob, "Theirs", Space.BUILD)
        // Shared by name: comes too, and says it is only to be read.
        part("PRT-shared", bob, size = 10); lists.shares.shareEntityWithCustomer("PRT-shared", ada, bob, ShareRole.VIEW)

        val (mac, cursor) = pullAll()

        assertTrue(mac.pages.size in 8..30, "${mac.pages.size} pages")
        assertEquals(List(9) { "INS-$it" }, mac.ids("instructions"))
        assertEquals((List(9) { "PRT-$it" } + "PRT-shared").toSet(), mac.ids("parts").toSet())
        assertEquals("VIEW", mac.held.getValue("parts" to "PRT-shared").field("role"))
        assertEquals(List(4) { "GRP-$it" }, mac.ids("agents"))
        assertEquals(named.toSet(), mac.ids("projects").toSet())
        assertEquals(setOf("conv-build", "conv-chat"), mac.ids("conversations").toSet())
        assertEquals(setOf(1), mac.came.values.toSet(), "each once: ${mac.came.filterValues { it > 1 }}")
        assertEquals(emptyMap(), pullAll(cursor).first.held.filterKeys { it.first !in setOf("conversations", "messages") && it.second != named.last() })
    }

    @Test
    fun `a small account's first pull is one page, as before`() = runBlocking<Unit> {
        instruction("INS-1", size = 100); part("PRT-1", size = 100); agent("GRP-1", size = 100)
        projects.createProject(ada, "P", Space.BUILD); projects.createProject(ada, "C", Space.CHAT)
        conversation("conv-build"); conversation("conv-chat", Space.CHAT)

        val (mac, _) = pullAll()

        assertEquals(1, mac.pages.size)
        assertEquals(mapOf("projects" to 2, "agents" to 1, "parts" to 1, "instructions" to 1, "conversations" to 2, "messages" to 2), mac.held.keys.groupingBy { it.first }.eachCount())
    }

    @Test
    fun `what changes while the history is read comes with the pull after it`() = runBlocking<Unit> {
        repeat(9) { instruction("INS-$it"); part("PRT-$it") }

        val (mac, cursor) = pullAll { pages ->
            if (pages == 6) {
                part("PRT-0", version = 2, size = 10)
                part("PRT-00new", size = 10)
                instruction("INS-0", version = 2, size = 10)
                lists.instructionRepository.deleteInstruction("INS-1"); feed.mark(listOf(ada), "instructions", "INS-1")
            }
        }

        assertTrue(mac.pages.size > 7, "${mac.pages.size} pages")
        pullAll(cursor, mac = mac)

        assertEquals(listOf("2", "1", "2"), listOf("parts" to "PRT-0", "parts" to "PRT-00new", "instructions" to "INS-0").map { mac.held.getValue(it).field("version") })
        assertTrue("instructions" to "INS-1" in mac.gone)
    }

    @Test
    fun `a conversation written to before the history reached it comes whole with the changes, wherever the pages end`() = runBlocking<Unit> {
        val both = Space.entries.toSet()
        for ((space, spaces) in listOf(Space.BUILD to both, Space.CHAT to both, Space.BUILD to setOf(Space.BUILD))) for ((ends, limit, size) in listOf(Triple("by count", 1, 100), Triple("by size", 200, 300_000))) {
            val case = "$space of $spaces, pages that end $ends"
            setUp()
            now = Instant.now()
            val stored = seedHistory(space, size).toMutableSet()
            val mac = Mac()
            val (_, cursor) = pullAll(limit = limit, mac = mac, spaces = spaces) {
                val stands = mac.pages.last().field("cursor").fields()
                // Once the listing has gone past a conversation, one that moves to the front is behind it.
                if ("late" in stored || "updatedAt" !in stands) return@pullAll
                assertTrue("conv-0" !in mac.ids("conversations"), "$case: conv-0 is still to come")
                say("conv-0", "late"); stored += "late"
                // Sorts before the message the page stopped at.
                stands["atConversation"]?.let { say(it, "a-late"); stored += "a-late" }
            }
            assertEquals(ends == "by size", "a-late" in stored, case)
            assertTrue("conv-0" !in mac.ids("conversations"), "$case: the history went past conv-0's new place")

            pullAll(cursor, limit = limit, mac = mac, spaces = spaces)

            assertEquals(stored, mac.ids("messages").toSet(), case)
            assertEquals(List(4) { "conv-$it" }.toSet(), mac.ids("conversations").toSet(), case)
        }
    }

    @Test
    fun `a Chat history of one page that took several listings misses no conversation`() = runBlocking<Unit> {
        now = Instant.now()
        val stored = seedHistory(Space.CHAT, chats = 1)
        repeat(2) { conversation("build-$it") }
        // Two rows a listing: the first holds the Build conversations alone, and conv-0 moves ahead of them.
        listing = CONVERSATION_CUSTOMER_UPDATED_GSI_KEY
        afterListing = { say("conv-0", "late") }

        val (mac, cursor) = pullAll(limit = 2)
        assertEquals(null, afterListing)
        assertTrue("conv-0" !in mac.ids("conversations"))
        pullAll(cursor, limit = 2, mac = mac)

        assertEquals(stored + "late", mac.ids("messages").filterNot { it.startsWith("build-") }.toSet())
    }

    @Test
    fun `a chat the index shows only after the first changes still comes whole`() = runBlocking<Unit> {
        now = Instant.now()
        val stored = seedHistory(Space.CHAT)
        val (mac, cursor) = pullAll(limit = 1) { pages -> if (pages == 1) say("conv-0", "late") }
        unlisted = setOf("conv-0")
        now = Instant.now()
        val (_, next) = pullAll(cursor, mac = mac)
        assertTrue("conv-0" !in mac.ids("conversations"))

        unlisted = emptySet()
        now = Instant.now()
        pullAll(next, mac = mac)
        assertEquals(stored + "late", mac.ids("messages").toSet())
    }

    /** What a cursor could say, between two conversations, before the changes after a history came whole. */
    private val oldFields = setOf("phase", "seq", "floor", "chatSince", "items", "buildCustomerId", "customerId", "conversationId", "updatedAt")

    @Test
    fun `the changes after a history come whole over as many pulls as they take, then only what is new`() = runBlocking<Unit> {
        for (space in Space.entries) {
            setUp()
            now = Instant.now().minusSeconds(600)
            val old = seedHistory(space)
            val (_, cursor) = pullAll(limit = 1)
            repeat(4) { say("conv-$it", "conv-$it-late") }

            now = Instant.now()
            val (mac, next) = pullAll(cursor, limit = 1)
            assertTrue(mac.pages.size >= 4, "$space: ${mac.pages.size} pages")
            assertEquals((old + List(4) { "conv-$it-late" }).associateWith { 1 }, mac.came.filterKeys { it.first == "messages" }.mapKeys { it.key.second }, "$space")

            assertEquals(setOf("phase", "seq", "chatSince"), next.fields().keys, "$space: nothing is left to say of the history")
            say("conv-0", "conv-0-new")
            val later = pullAll(next, limit = 1).first.ids("messages").toSet()
            assertTrue("conv-0-new" in later, "$space")
            assertEquals(emptySet(), later intersect old, "$space")
        }
    }

    @Test
    fun `a pull that stopped in a history goes on with the cursor an older server gave it`() = runBlocking<Unit> {
        for (space in Space.entries) {
            setUp()
            now = Instant.now()
            val stored = seedHistory(space) + "late"
            val mac = Mac()
            val first = page(null, limit = 1)
            first.rows("messages").forEach { mac.held["messages" to it.field("id")] = it }
            val kept = first.field("cursor")
            assertEquals(emptySet(), kept.fields().keys - oldFields, "$space: a cursor inside a history is as it was")
            say("conv-0", "late")

            val (_, cursor) = pullAll(kept, limit = 1, mac = mac)
            assertTrue("conv-0" !in mac.ids("conversations"), "$space")
            pullAll(cursor, limit = 1, mac = mac)
            assertEquals(stored, mac.ids("messages").toSet(), "$space")
        }
    }

    @Test
    fun `an older server's cursor after the Build history brings the conversation that history missed`() = runBlocking<Unit> {
        now = Instant.now()
        val stored = seedHistory(Space.BUILD) + "late"
        val seq = sequence.current(ada)
        say("conv-0", "late")

        // It says nothing of how many pages the Build history took, and conv-0 came on none.
        val chat = mapOf("phase" to "chat", "seq" to "$seq", "chatSince" to "${now.minusSeconds(30)}", "items" to "DONE")
        val (mac, cursor) = pullAll(chat.cursor())
        pullAll(cursor, mac = mac)
        assertEquals(stored.filter { it.startsWith("conv-0") }.toSet() + "late", mac.ids("messages").toSet())

        // One past both histories goes on as before, with what is new.
        val changes = mapOf("phase" to "changes", "seq" to "$seq", "chatSince" to "${now.minusSeconds(30)}")
        assertEquals(listOf("late"), pullAll(changes.cursor()).first.ids("messages"))
    }

    @Test
    fun `a later pull carries every change in the order of its numbers, whatever page it falls on`() = runBlocking<Unit> {
        repeat(6) { instruction("INS-$it", size = 10); part("PRT-$it", size = 10); agent("GRP-$it", size = 10) }
        val (_, cursor) = pullAll()

        // Numbered in turn: a page that ends at one of them must not take the later ones for sent.
        repeat(6) {
            instruction("INS-$it", version = 2)
            conversation("conv-$it", size = 150_000)
            part("PRT-$it", version = 2)
            touchAgent("GRP-$it")
            projects.createProject(ada, "P$it", Space.BUILD)
        }
        val (mac, last) = pullAll(cursor)

        assertTrue(mac.pages.size > 3, "${mac.pages.size} pages")
        assertEquals(mapOf("projects" to 6, "agents" to 6, "parts" to 6, "instructions" to 6, "conversations" to 6, "messages" to 6), mac.held.keys.groupingBy { it.first }.eachCount())
        assertEquals(setOf(1), mac.came.filterKeys { it.first != "conversations" }.values.toSet())
        assertEquals(setOf("2"), (mac.held.filterKeys { it.first == "parts" || it.first == "instructions" }).values.map { it.field("version") }.toSet())
        assertEquals(emptyMap(), pullAll(last).first.held)
    }

    @Test
    fun `more changes than one pull looks at come over the next ones, each once`() = runBlocking<Unit> {
        val (_, cursor) = pullAll()
        repeat(520) { feed.mark(listOf(ada), "parts", "PRT-gone-%03d".format(it)) }
        projects.createProject(ada, "Last", Space.BUILD)

        val (mac, _) = pullAll(cursor)

        assertEquals(520, mac.gone.size)
        assertEquals(1, mac.ids("projects").size)
        assertTrue(mac.pages.size in 2..3, "${mac.pages.size} pages")
    }

    @Test
    fun `what is written between the listing and the reading of its rows comes with the next pull`() = runBlocking<Unit> {
        val kinds = setOf(SyncKind.MEMORY_OPS)
        seedForChanges()
        val (mac, cursor) = pullAll(kinds = kinds)
        say("conv-one", "one-2")
        // Read after all of these, conv-one's row is numbered past every one of them.
        afterListing = { changeOneOfEach(); say("conv-one", "one-3") }

        val (_, next) = pullAll(cursor, kinds, mac = mac)
        assertEquals(null, afterListing)
        pullAll(next, kinds, mac = mac)

        assertHasOneOfEach(mac)
        assertTrue(mac.ids("messages").containsAll(listOf("one-2", "one-3")), "${mac.ids("messages")}")
    }

    @Test
    fun `what is written again after the counter was read brings what it was first written with`() = runBlocking<Unit> {
        val kinds = setOf(SyncKind.MEMORY_OPS)
        seedForChanges()
        val (mac, cursor) = pullAll(kinds = kinds)
        changeOneOfEach()
        // The conversation last: the feed goes no further than the counter did, or it would pass the others.
        afterCounter = {
            projects.renameProject(ada, "PRJ-kept", "Named again")
            part("PRT-1", version = 3, size = 10)
            touchAgent("GRP-late")
            say("conv-two", "two-3")
        }

        val (_, next) = pullAll(cursor, kinds, mac = mac)
        assertEquals(null, afterCounter)
        val (_, last) = pullAll(next, kinds, mac = mac)

        assertTrue(mac.ids("messages").containsAll(listOf("two-2", "two-3")), "${mac.ids("messages")}")
        assertEquals("Named again", mac.held.getValue("projects" to "PRJ-kept").field("name"))
        assertEquals("3", mac.held.getValue("parts" to "PRT-1").field("version"))
        assertEquals(listOf("GRP-late"), mac.ids("agents"))
        assertEquals(setOf("conversations" to "conv-gone", "projects" to "PRJ-gone"), mac.gone)
        assertEquals(emptyMap(), pullAll(last, kinds).first.held)
    }

    @Test
    fun `at the end of a full listing the feed stands where the last row was listed`() = runBlocking<Unit> {
        val kinds = setOf(SyncKind.MEMORY_OPS)
        seedForChanges()
        val (mac, cursor) = pullAll(kinds = kinds)
        say("conv-one", "one-2")
        changeOneOfEach()
        afterListing = { say("conv-one", "one-3") }

        val (_, next) = pullAll(cursor, kinds, limit = 1, mac = mac)
        assertEquals(null, afterListing)
        pullAll(next, kinds, limit = 1, mac = mac)

        assertHasOneOfEach(mac)
        assertTrue(mac.ids("messages").containsAll(listOf("one-2", "one-3")), "${mac.ids("messages")}")
    }

    @Test
    fun `conversations written again after the counter was read come with their earlier messages, however many listings they take`() = runBlocking<Unit> {
        val all = List(4) { "conv-$it" }
        all.forEach { conversation(it) }
        val (mac, cursor) = pullAll()
        all.forEach { say(it, "$it-2") }
        afterCounter = { part("PRT-between", size = 10); all.forEach { say(it, "$it-3") } }

        val (_, next) = pullAll(cursor, limit = 1, mac = mac)
        pullAll(next, limit = 1, mac = mac)

        assertEquals(all.flatMap { listOf("$it-m", "$it-2", "$it-3") }.toSet(), mac.ids("messages").toSet())
        assertEquals(listOf("PRT-between"), mac.ids("parts"))
    }

    @Test
    fun `a conversation numbered past what one pull looks at keeps its earlier messages`() = runBlocking<Unit> {
        conversation("conv-1")
        val (mac, cursor) = pullAll()
        say("conv-1", "early")
        repeat(520) { feed.mark(listOf(ada), "parts", "PRT-gone-%03d".format(it)) }
        say("conv-1", "late")

        pullAll(cursor, mac = mac)

        assertEquals(setOf("conv-1-m", "early", "late"), mac.ids("messages").toSet())
        assertEquals(520, mac.gone.size)
        assertEquals(1, mac.came.getValue("messages" to "early"))
    }

    @Test
    fun `what no index shows yet when a first pull begins comes with the pull after it, whole`() = runBlocking<Unit> {
        conversation("conv-old"); conversation("conv-1"); agent("GRP-old", size = 10)
        sequenceClock.stopped = true
        say("conv-1", "late"); conversation("conv-new"); agent("GRP-new", size = 10)
        unlisted = setOf("conv-1", "conv-new", "GRP-new")

        val (mac, cursor) = pullAll()
        assertEquals(listOf("conv-old") to listOf("GRP-old"), mac.ids("conversations") to mac.ids("agents"))
        unlisted = emptySet()
        pullAll(cursor, mac = mac)

        assertEquals(setOf("conv-old-m", "conv-1-m", "late", "conv-new-m"), mac.ids("messages").toSet())
        assertEquals(setOf("GRP-old", "GRP-new"), mac.ids("agents").toSet())
    }

    @Test
    fun `what the indexes don't show yet comes with the pull all the same, and only once`() = runBlocking<Unit> {
        for (id in listOf("conv-1", "conv-2")) conversation(id)
        agent("GRP-1", size = 10)
        val cursor = upToDate()
        say("conv-1", "late-1"); conversation("conv-new"); say("conv-2", "late-2")
        touchAgent("GRP-1"); agent("GRP-new", size = 10)
        unlisted = setOf("conv-1", "conv-new", "GRP-1", "GRP-new")

        val (mac, next) = pullAll(cursor)

        assertEquals(setOf("late-1", "conv-new-m", "late-2"), mac.ids("messages").toSet())
        assertEquals(setOf("conv-1", "conv-new", "conv-2"), mac.ids("conversations").toSet())
        assertEquals(setOf("GRP-1", "GRP-new"), mac.ids("agents").toSet())
        assertEquals(setOf(1), mac.came.values.toSet())
        unlisted = emptySet()
        assertEquals(emptyMap(), pullAll(next).first.held)
    }

    @Test
    fun `an agent the index still has at its older number comes at the newer one`() = runBlocking<Unit> {
        agent("GRP-1", size = 10)
        val older = sequence.current(ada)
        val (_, cursor) = pullAll()
        touchAgent("GRP-1")
        outdated = mapOf("GRP-1" to older)

        assertEquals(listOf("GRP-1"), pullAll(cursor).first.ids("agents"))
    }

    /** So many changes that nothing numbered before them is named beside the counter any more. */
    private suspend fun manyChanges() = repeat(BuildSyncSequenceRepository.RECENT_NUMBERS + 10) { feed.mark(listOf(ada), "parts", "PRT-gone-$it") }

    @Test
    fun `a chat the index still lacks after a hundred more numbers comes later, with all its messages`() = runBlocking<Unit> {
        conversation("conv-1")
        val (mac, cursor) = pullAll()
        say("conv-1", "early")
        sequenceClock.stopped = true
        say("conv-1", "late"); conversation("conv-new"); agent("GRP-new", size = 10)
        manyChanges()
        unlisted = setOf("conv-1", "conv-new", "GRP-new")
        val (_, next) = pullAll(cursor, mac = mac)
        assertEquals(listOf("conv-1-m"), mac.ids("messages"))

        unlisted = emptySet()
        sequenceClock.stopped = false
        val (_, last) = pullAll(next, mac = mac)
        assertEquals(setOf("conv-1-m", "early", "late", "conv-new-m"), mac.ids("messages").toSet())
        assertEquals(listOf("GRP-new"), mac.ids("agents"))
        assertEquals(emptyMap(), pullAll(last).first.held)
    }

    @Test
    fun `a chat the index lacks on one page comes after them, though the others take longer than the index did`() = runBlocking<Unit> {
        for (id in listOf("conv-0", "conv-1", "conv-2")) conversation(id)
        val (mac, cursor) = pullAll()
        sequenceClock.stopped = true
        say("conv-1", "late")
        manyChanges()
        say("conv-0", "late-0"); say("conv-2", "late-2")
        unlisted = setOf("conv-1")
        val (_, next) = pullAll(cursor, limit = 1, mac = mac) { pages -> if (pages == 1) sequenceClock.stopped = false }
        assertTrue(mac.ids("messages").containsAll(listOf("late-0", "late-2")) && "late" !in mac.ids("messages"), "${mac.ids("messages")}")

        unlisted = emptySet()
        pullAll(next, limit = 1, mac = mac)
        assertTrue("late" in mac.ids("messages"))
    }

    @Test
    fun `a chat that is written to while a pull looks for it comes with its earlier messages`() = runBlocking<Unit> {
        conversation("conv-1")
        val (mac, cursor) = pullAll()
        say("conv-1", "early")
        manyChanges()
        // It leaves its place in the index, and its new one isn't there yet.
        afterCounter = { say("conv-1", "late"); unlisted = setOf("conv-1") }
        val (_, next) = pullAll(cursor, mac = mac)
        assertEquals(listOf("conv-1-m"), mac.ids("messages"))

        unlisted = emptySet()
        pullAll(next, mac = mac)
        assertEquals(setOf("conv-1-m", "early", "late"), mac.ids("messages").toSet())
    }

    @Test
    fun `a message no read shows yet though its number is counted comes with the next pull`() = runBlocking<Unit> {
        conversation("conv-1")
        val (mac, cursor) = pullAll()
        sequenceClock.stopped = true
        say("conv-1", "late")
        unread = setOf("late")
        val (_, next) = pullAll(cursor, mac = mac)
        assertEquals(listOf("conv-1-m"), mac.ids("messages"))

        unread = emptySet()
        pullAll(next, mac = mac)
        assertEquals(setOf("conv-1-m", "late"), mac.ids("messages").toSet())
    }

    @Test
    fun `a message no read shows yet on one page comes after them, though its number is an old one by then`() = runBlocking<Unit> {
        for (id in listOf("conv-1", "conv-2")) conversation(id)
        val cursor = upToDate()
        sequenceClock.stopped = true
        say("conv-1", "late"); say("conv-2", "late-2")
        unread = setOf("late")
        val (mac, next) = pullAll(cursor, limit = 1) { unread = emptySet(); sequenceClock.stopped = false }
        assertEquals(listOf("late-2"), mac.ids("messages"))

        pullAll(next, limit = 1, mac = mac)
        assertEquals(setOf("late", "late-2"), mac.ids("messages").toSet())
    }

    @Test
    fun `a pull goes back over what is new, and once it isn't there is nothing more to send`() = runBlocking<Unit> {
        conversation("conv-1")
        val cursor = upToDate()
        say("conv-1", "earlier")
        val (_, first) = pullAll(cursor)
        sequenceClock.stopped = true
        say("conv-1", "new")

        val (again, second) = pullAll(first)
        assertEquals(listOf("new"), again.ids("messages"))
        assertEquals(listOf("new"), pullAll(second).first.ids("messages"))
        sequenceClock.stopped = false
        val (_, last) = pullAll(second)
        assertEquals(sequence.current(ada).toString(), last.fields().getValue("seq"))
        assertEquals(emptyMap(), pullAll(last).first.held)
        assertEquals(setOf("phase", "seq", "chatSince"), last.fields().keys - "chatHistoryTo")
        queries.clear()
        pullAll(last, spaces = setOf(Space.BUILD))
        assertEquals(emptyList(), queries.map { it.tableName() }, "a pull with nothing new reads the counter alone")
    }

    @Test
    fun `pages stay as long as they were asked for, whichever of their conversations the index shows`() = runBlocking<Unit> {
        val all = List(6) { "conv-$it" }
        all.forEach { conversation(it) }
        val cursor = upToDate()
        all.forEach { say(it, "$it-late") }

        for (hidden in listOf(setOf("conv-0", "conv-3"), setOf("conv-5"), setOf("conv-1", "conv-2", "conv-4"), all.toSet())) for (limit in 1..3) {
            unlisted = hidden
            val (mac, _) = pullAll(cursor, limit = limit)
            assertEquals(all, mac.ids("conversations"), "$hidden, $limit a page")
            assertEquals(all.map { "$it-late" }, mac.ids("messages"), "$hidden, $limit a page")
            assertTrue(mac.pages.all { it.rows("conversations").size <= limit }, "$hidden, $limit a page")
        }
    }

    @Test
    fun `every message has its number once it is stored, however many write to the account at once on two servers`() = runBlocking<Unit> {
        val servers = List(2) { ConversationRepository(ddb, logger, mockk(relaxed = true), BuildSyncSequenceRepository(ddb, logger), reads) }
        val chats = List(16) { "conv-$it" }
        chats.forEach { conversation(it) }

        withContext(Dispatchers.IO) { chats.forEachIndexed { i, chat -> launch { repeat(6) { n -> say(chat, "$chat-$n", server = servers[i % 2]) } } } }

        val numbers = chats.flatMap { chat ->
            DynamoDbLocal.client.query { it.tableName(MESSAGE_TABLE).keyConditionExpression("conversationId = :c").expressionAttributeValues(mapOf(":c" to AttributeValue.fromS(chat))) }.items()
        }.filter { !it.getValue("messageId").s().endsWith("m") }.map { it["syncSeq"]?.n()?.toLong() }
        assertEquals(16 * 6, numbers.filterNotNull().toSet().size, "${numbers.count { it == null }} without a number")
    }

    @Test
    fun `nothing is lost to a Mac that pulls while others write`() = runBlocking<Unit> {
        // With all of it too new for a pull to be sure of: as it is while many write.
        sequenceClock.stopped = true
        val all = List(4) { "conv-$it" }
        all.forEach { conversation(it) }
        val (mac, first) = pullAll()
        val stored = ConcurrentHashMap.newKeySet<String>()
        val writers = all.map { id ->
            launch(Dispatchers.Default) {
                repeat(25) { n ->
                    say(id, "$id-n$n"); stored += "$id-n$n"
                    if (n % 8 == 0) stored += projects.createProject(ada, "P", Space.BUILD).projectId
                }
            }
        }
        var cursor = first
        var limit = 0
        while (writers.any { it.isActive }) { mac.pages.clear(); cursor = pullAll(cursor, limit = 1 + limit++ % 5, mac = mac).second }
        repeat(2) { mac.pages.clear(); cursor = pullAll(cursor, mac = mac).second }

        assertEquals(emptySet(), stored - mac.ids("messages").toSet() - mac.ids("projects").toSet())
    }

    @Test
    fun `a message is numbered though its request ends the moment it is stored`() = runBlocking<Unit> {
        conversation("conv-1")
        val cursor = upToDate()
        val chat = ConversationService(conversations, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

        val request = launch(Dispatchers.IO, CoroutineStart.LAZY) { chat.addMessageInConversation(message("conv-1", "question")) }
        afterMessage = { request.cancel() }
        request.join()

        assertTrue(request.isCancelled)
        assertEquals(listOf("question"), pullAll(cursor).first.ids("messages"))
    }

    @Test
    fun `a message that got no number comes with its conversation, wherever the pages end`() = runBlocking<Unit> {
        conversation("conv-1")
        val (mac, cursor) = pullAll()
        store("conv-1", "question"); say("conv-1", "answer")
        val (_, next) = pullAll(cursor, mac = mac)
        assertTrue(mac.ids("messages").containsAll(listOf("question", "answer")), "${mac.ids("messages")}")

        repeat(4) { say("conv-1", "large-$it", size = 300_000) }
        mac.pages.clear()
        pullAll(next, mac = mac) { pages ->
            // Sorts before the message the page stopped at.
            if (pages == 1) { store("conv-1", "a-question"); say("conv-1", "a-reply") }
        }
        assertTrue(mac.pages.size > 1, "${mac.pages.size} pages")
        assertTrue(mac.ids("messages").containsAll(listOf("a-question", "a-reply", "large-3")), "${mac.ids("messages")}")
    }

    @Test
    fun `a message, a project and a part whose numbers can't be taken at once come with a later pull`() = runBlocking<Unit> {
        conversation("conv-1")
        val project = projects.createProject(ada, "P", Space.BUILD).projectId
        val cursor = upToDate()
        val numbered = sequence.current(ada)
        refusing = true
        say("conv-1", "late"); projects.renameProject(ada, project, "Renamed"); feed.mark(listOf(ada), "parts", "PRT-gone")
        assertEquals(numbered, sequence.current(ada))
        assertEquals(emptyMap(), pullAll(cursor).first.held, "stored, but no pull knows it yet")

        refusing = false
        val jobs = PurgeJobRepository(ddb)
        val sweep = PurgeJobWorker(jobs, PurgeJobRunner(jobs), mapOf(PurgeJobType.READERS to ItemReaders(lists.shares, null, feed)), com.genflowly.di.AppScope())
        withTimeout(60_000) { while (sequence.current(ada) < numbered + 3) { sweep.processDueJobs(); delay(100) } }

        val (mac, _) = pullAll(cursor)
        assertEquals(listOf("late"), mac.ids("messages"))
        assertEquals("Renamed", mac.held.getValue("projects" to project).field("name"))
        assertEquals(setOf("parts" to "PRT-gone"), mac.gone)
    }

    @Test
    fun `a move that is numbered late leaves the time of a later one`() = runBlocking<Unit> {
        conversation("conv-1"); conversation("conv-2")
        val cursor = upToDate()
        val numbered = sequence.current(ada)
        fun time(id: String) = DynamoDbLocal.client.getItem { it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to AttributeValue.fromS(ada), CONVERSATION_ID_KEY to AttributeValue.fromS(id))) }.item()["syncUpdatedAt"]?.s()
        // A Mac whose clock is ahead changed this one last: a move in the cloud is newer all the same.
        DynamoDbLocal.client.updateItem {
            it.tableName(CONVERSATION_TABLE).key(mapOf("customerId" to AttributeValue.fromS(ada), CONVERSATION_ID_KEY to AttributeValue.fromS("conv-2")))
                .updateExpression("SET syncUpdatedAt = :t").expressionAttributeValues(mapOf(":t" to AttributeValue.fromS("2099-01-01T00:00:00Z")))
        }

        refusing = true
        conversations.setConversationProject("conv-1", ada, "First")
        conversations.setConversationProject("conv-2", ada, "Alone")
        refusing = false
        conversations.setConversationProject("conv-1", ada, "Second")
        val second = time("conv-1")
        withTimeout(60_000) { while (sequence.current(ada) < numbered + 3) delay(100) }

        assertEquals(second, time("conv-1"))
        assertTrue(time("conv-2")!! < second!!, "${time("conv-2")}")
        val moved = pullAll(cursor).first.held.filterKeys { it.first == "conversations" }.values
        assertEquals(mapOf("conv-1" to "Second", "conv-2" to "Alone"), moved.associate { it.field("id") to it.field("projectId") })
    }

    @Test
    fun `the messages of a Build conversation are read as they are, not as a replica may still have them`() = runBlocking<Unit> {
        conversation("conv-build"); conversation("conv-chat", Space.CHAT)
        fun consistent(id: String) = queries.filter { it.tableName() == MESSAGE_TABLE && it.expressionAttributeValues()[":cid"]?.s() == id }.map { it.consistentRead() }.toSet()

        val (_, cursor) = pullAll()
        assertEquals(listOf(setOf(true), setOf(false)), listOf(consistent("conv-build"), consistent("conv-chat")))
        queries.clear()
        say("conv-build", "more")
        pullAll(cursor)
        assertEquals(setOf(true), consistent("conv-build"))
    }

    @Test
    fun `a pull holds what its messages take`() = runBlocking<Unit> {
        conversation("conv-1", size = 300_000)
        reads.leased("mac") {
            assertEquals(1, sync.pull(ada, null, 200).rows("messages").size)
            assertTrue(reads.inUse > 300_000, "${reads.inUse} bytes held")
        }
        assertEquals(0L, reads.inUse)
    }

    @Test
    fun `memories come over as many pages as they take, and those changed meanwhile come after`() = runBlocking<Unit> {
        val kinds = setOf(SyncKind.MEMORY_OPS)
        repeat(900) { memory(it) }
        repeat(3) { memory(50_000 + it, bob, "Theirs") }

        val (mac, cursor) = pullAll(kinds = kinds) { pages -> if (pages == 1) memory(-1) }

        assertTrue(mac.pages.size > 1, "${mac.pages.size} pages")
        assertEquals(List(900) { "$MEMORY_ITEM_PREFIX%05d".format(it) }, mac.ids("memoryOps"))
        assertEquals(setOf(1), mac.came.values.toSet())
        // Its id sorts before the ones already sent: only its number brings it.
        val (later, last) = pullAll(cursor, kinds)
        assertEquals(listOf("$MEMORY_ITEM_PREFIX%05d".format(-1)), later.ids("memoryOps"))
        assertEquals(emptyList(), pullAll(last, kinds).first.ids("memoryOps"))
    }

    @Test
    fun `a Mac that asks for its memories later gets the changes made while they came over`() = runBlocking<Unit> {
        val kinds = setOf(SyncKind.MEMORY_OPS)
        repeat(900) { memory(it) }
        val (_, before) = pullAll()

        // The feed is up to date here: were it to move on with the memories, it would pass the new one's number.
        val (mac, cursor) = pullAll(before, kinds) { pages -> if (pages == 1) memory(-1) }

        assertTrue(mac.pages.size > 1, "${mac.pages.size} pages")
        assertEquals(1, (mac.ids("memoryOps") + pullAll(cursor, kinds).first.ids("memoryOps")).count { it == "$MEMORY_ITEM_PREFIX%05d".format(-1) })
    }

    @Test
    fun `what an export took is given back before the next one`() = runBlocking<Unit> {
        instruction("INS-1", size = 60_000)
        repeat(5) { agent("GRP-$it", size = 10, instruction = "INS-1") }

        reads.leased("mac") {
            val page = sync.pull(ada, null, 200)
            assertEquals(5, page.rows("agents").size)
            val beside = reads.inUse - HeapWeight.ofJson(page)
            assertTrue(beside < 20_000, "$beside bytes held beside the page")
        }
    }

    @Test
    fun `a memory made just after the memories were read comes with the next pull`() = runBlocking<Unit> {
        val kinds = setOf(SyncKind.MEMORY_OPS)
        memory(1)
        val (_, before) = pullAll()
        every { memorySync.history(any(), any()) } answers { (callOriginal() as Flow<*>).onCompletion { memory(2) }.map { it as MemoryOp } }

        val (first, cursor) = pullAll(before, kinds)

        assertEquals(listOf("${MEMORY_ITEM_PREFIX}00001"), first.ids("memoryOps").take(1))
        assertEquals(listOf("${MEMORY_ITEM_PREFIX}00002"), first.ids("memoryOps").drop(1) + pullAll(cursor, kinds).first.ids("memoryOps"))
    }

    @Test
    fun `an agent's row is found by its owner alone`() = runBlocking<Unit> {
        agent("GRP-1", size = 10)
        assertEquals(1, graphs.graphHeads(ada, listOf("GRP-1", "GRP-none")).size)
        assertEquals(emptyList(), graphs.graphHeads(bob, listOf("GRP-1")))
        assertEquals(emptyList(), graphs.syncedGraphPages(bob).toList().flatten())
    }

    @Test
    fun `a cursor from before items were paged goes on where it stood`() = runBlocking<Unit> {
        instruction("INS-1", size = 10); part("PRT-1", size = 10)
        repeat(3) { conversation("conv-$it") }
        val chatProject = projects.createProject(ada, "C", Space.CHAT).projectId

        // Its first page carried the items: the rest of the listing, and no item again.
        val first = page(null, limit = 1)
        val old = first.field("cursor").fields() - "items"
        assertEquals(first.field("cursor").fields(), old, "nothing left of the items, nothing to say of them")
        val (rest, _) = pullAll(old.cursor(), limit = 1)
        assertEquals(3, rest.ids("conversations").toSet().size + first.rows("conversations").size)
        assertEquals(emptyList(), rest.ids("instructions") + rest.ids("parts"))

        // One that stood before the Chat history had its projects still to come.
        val chat = mapOf("phase" to "chat", "seq" to "${sequence.current(ada)}")
        assertEquals(listOf(chatProject), pullAll(chat.cursor()).first.ids("projects"))
    }

    @Test
    fun `an instruction brings the parts it places, a page of them at most, and its text has them all`() = runBlocking<Unit> {
        repeat(9) { part("PRT-lib-$it", bob); lists.shares.shareEntityWithCustomer("PRT-lib-$it", "PUBLIC", bob, ShareRole.VIEW) }
        instruction("INS-1", size = 10, blocks = List(9) { "PRT-lib-$it" })

        val (mac, _) = pullAll()

        assertTrue(mac.ids("parts").size in 1..6, "${mac.ids("parts").size} parts")
        assertEquals(1, mac.ids("instructions").size)
    }

    @Test
    fun `an agent too large to export stays out, and the pull goes on`() = runBlocking<Unit> {
        repeat(3) { instruction("INS-huge-$it", size = 390_000) }
        graphs.createCustomerGraphNode(ada, "NOD-a", "CODING_AGENT", "A", """{"instruction_id":"INS-huge-0"}""")
        graphs.createCustomerGraphNode(ada, "NOD-b", "CODING_AGENT", "B", """{"instruction_id":"INS-huge-1"}""")
        graphs.createCustomerGraphNode(ada, "NOD-c", "CODING_AGENT", "C", """{"instruction_id":"INS-huge-2"}""")
        graphs.createCustomerGraph(ada, "GRP-huge", "Huge", isDefault = false, nodeIds = listOf("NOD-a", "NOD-b", "NOD-c"), edges = """{"edges":[]}""", entryPoint = "NOD-a", category = "CODE")
        agent("GRP-ok", size = 10)
        val tight = ConversationReads(limits.copy(readHeapBytes = 4 * mib))
        val specs = AgentSpecService(agents, mockk(relaxed = true), lists.instructionRepository, lists.instructions, reads = tight)
        val sync = BuildSyncService(ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, tight), projects, mockk(), mockk(), graphs, agents, specs, sequence)

        val page = tight.leased("mac") { sync.pull(ada, null, 200) }

        assertEquals(listOf("GRP-ok"), page.rows("agents").map { it.field("id") })
        assertEquals(0L, tight.inUse)
    }

    @Test
    fun `an agent whose read fails stops the pull, and one that can never be read stays out of it`() = runBlocking<Unit> {
        agent("GRP-ok", size = 10)
        agent("GRP-broken", size = 10)
        val cursor = page(null).field("cursor")
        touchAgent("GRP-ok")
        touchAgent("GRP-broken")

        failing = CUSTOMER_GRAPHS_TABLE
        assertFailsWith<DynamoDbException> { page(cursor) }
        failing = null
        assertEquals(setOf("GRP-ok", "GRP-broken"), page(cursor).rows("agents").map { it.field("id") }.toSet())

        DynamoDbLocal.client.updateItem {
            it.tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf("graphId" to AttributeValue.fromS("GRP-broken"), "version" to AttributeValue.fromN("0")))
                .updateExpression("SET nodeIds = :n").expressionAttributeValues(mapOf(":n" to AttributeValue.fromL(listOf(AttributeValue.fromS("NOD-GRP-broken"), AttributeValue.fromS("")))))
        }
        assertEquals(listOf("GRP-ok"), page(cursor).rows("agents").map { it.field("id") })
    }

    @Test
    fun `a live agent whose steps aren't all known is never said to be deleted`() = runBlocking<Unit> {
        agent("GRP-1", size = 10)
        val cursor = page(null).field("cursor")
        touchAgent("GRP-1")

        putOff = "NOD-GRP-1"
        assertFailsWith<DatabaseBusyException> { page(cursor) }
        assertFailsWith<DatabaseBusyException> { page(null) }
        putOff = "GRP-1"
        assertFailsWith<DatabaseBusyException> { page(cursor) }
        putOff = null
        assertEquals(listOf("GRP-1"), page(cursor).rows("agents").map { it.field("id") })

        for (steps in listOf(listOf("NOD-gone"), listOf(""), listOf("x".repeat(3_000)), emptyList())) {
            DynamoDbLocal.client.updateItem {
                it.tableName(CUSTOMER_GRAPHS_TABLE)
                    .key(mapOf("graphId" to AttributeValue.fromS("GRP-1"), "version" to AttributeValue.fromN("0")))
                    .updateExpression("SET nodeIds = :n").expressionAttributeValues(mapOf(":n" to AttributeValue.fromL(steps.map { AttributeValue.fromS(it) })))
            }
            val answer = page(cursor)
            assertEquals(emptyList(), answer.rows("agents") + answer.rows("tombstones"), "$steps".take(40))
        }

        graphs.deleteCustomerGraph("GRP-1")
        assertEquals(listOf("GRP-1"), page(cursor).rows("tombstones").map { it.field("id") })
    }

    @Test
    fun `an agent never comes without a helper that couldn't be read, only without one that is gone`() = runBlocking<Unit> {
        val helpers = HelperRepository(ddb, logger)
        val specs = AgentSpecService(agents, HelperService(helpers, graphs, lists.instructionRepository), lists.instructionRepository, lists.instructions, reads = reads)
        val sync = BuildSyncService(conversations, projects, mockk(), mockk(), graphs, agents, specs, sequence, clock = { now })
        suspend fun pull(cursor: String?) = reads.leased("mac") { sync.pull(ada, cursor, 200) }
        val cursor = pull(null).field("cursor")
        helpers.putHelper(ada, Helper("HLP-1", "Reader", prompt = "Read."))
        agent("GRP-1", size = 10, helper = "HLP-1")

        silent = CUSTOMER_HELPERS_TABLE
        val refusal = assertFailsWith<SdkClientException> { pull(cursor) }.refusal()
        assertEquals(GeneralMessage.SERVER_BUSY, refusal?.serverMessage)
        assertNotNull(refusal?.retryAfterSeconds)
        assertEquals(0L, reads.inUse)

        silent = null
        val whole = pull(cursor).rows("agents").single().getValue("spec").jsonObject
        assertEquals(listOf("Reader"), whole.rows("helpers").map { it.field("name") })

        helpers.deleteHelper(ada, "HLP-1")
        val without = pull(cursor).rows("agents").single().getValue("spec").jsonObject
        assertEquals(emptyList(), without.rows("helpers"))
    }

    @Test
    fun `an agent has the same room on a page that has grown large`() = runBlocking<Unit> {
        val roomy = ConversationReads(limits.copy(pullPageHeapBytes = 14 * mib))
        val ids = List(14) { i -> "GRP-%02d".format(i).also { instruction("INS-$i", size = 390_000); agent(it, size = 10, instruction = "INS-$i") } }
        val specs = AgentSpecService(agents, mockk(relaxed = true), lists.instructionRepository, lists.instructions, reads = roomy)
        val sync = BuildSyncService(ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, roomy), projects, mockk(), mockk(), graphs, agents, specs, sequence)

        val page = roomy.leased("mac") { sync.pull(ada, null, 200).also { assertTrue(roomy.inUse > roomy.limits.readHeapBytes / 2, "${roomy.inUse}") } }

        assertEquals(ids, page.rows("agents").map { it.field("id") })
        assertEquals(0L, roomy.inUse)
    }

    @Test
    fun `a pull waits for its account's share like any other read`() = runBlocking<Unit> {
        conversation("conv-1")
        val busy = ConversationReads(limits.copy(wait = 20.milliseconds))
        val sync = BuildSyncService(ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, busy), projects, mockk(), mockk(), graphs, agents, specs, sequence)
        val held = CompletableDeferred<Unit>()
        val done = CompletableDeferred<Unit>()
        val another = launch { busy.leased(ada) { busy.current()!!.hold(limits.clientBudgetBytes); held.complete(Unit); done.await() } }
        held.await()
        assertEquals(GeneralMessage.SERVER_BUSY, assertFailsWith<ConversationRefusedException> { sync.pull(ada, null, 200) }.serverMessage)
        assertEquals(emptyList(), sync.pull(bob, null, 200).rows("messages"))
        done.complete(Unit)
        another.join()
        assertEquals(1, sync.pull(ada, null, 200).rows("messages").size)
    }

    @Test
    fun `a pull with nothing new holds one page of the reads' budget`() = runBlocking<Unit> {
        conversation("conv-1")
        val (_, cursor) = pullAll()
        reads.leased("mac") {
            assertEquals(emptyList(), sync.pull(ada, cursor, 200).rows("conversations"))
            assertTrue(reads.inUse <= ConversationReads.PAGE_HEAP_BYTES, "${reads.inUse}")
        }
    }

    @Test
    fun `a cursor that isn't one of ours is refused`() = runBlocking<Unit> {
        val huge = "9".repeat(18)
        suspend fun refused(cursor: Map<String, String>, vararg changed: Pair<String, String?>) {
            val e = assertFailsWith<InvalidInputException>("$cursor with ${changed.toList()}") { page((cursor + changed).filterValues { it != null }.mapValues { it.value!! }.cursor()) }
            assertEquals(SyncMessage.SYNC_CURSOR_INVALID, e.serverMessage)
        }
        seedHistory(Space.CHAT, chats = 2); repeat(2) { conversation("build-$it") }
        now = Instant.now()
        val (mac, cursor) = pullAll(limit = 1)
        val pages = mac.pages.map { it.field("cursor").fields() }
        val build = pages.first { it["phase"] == "history" && "updatedAt" in it }
        val chat = pages.first { it["phase"] == "chat" && "updatedAt" in it }
        now = Instant.now().plusSeconds(600)
        for (id in listOf("conv-0", "conv-1")) say(id, "$id-new")
        val changes = pullAll(cursor, limit = 1).first.pages.map { it.field("cursor").fields() }.first { it["phase"] == "changes" && "updatedAt" in it }
        for (good in listOf(build, chat, changes)) page(good.cursor())

        for ((field, value) in listOf("memAt" to "PENDING#x", "memAt" to MEMORY_ITEM_PREFIX + "x".repeat(200), "items" to "SHARES:x", "items" to "PART:" + "x".repeat(200), "phase" to "other", "seq" to "-1", "seq" to null, "seq" to "x")) {
            refused(cursor.fields(), field to value)
        }
        // Past the counter, and so far past it that there is no next number.
        for (seq in listOf(huge, "${Long.MAX_VALUE}")) refused(cursor.fields(), "seq" to seq)
        for (time in listOf("yesterday", "${Instant.MAX}", "${Instant.MIN}", "-0001-01-01T00:00:00Z")) {
            for (field in listOf("chatSince", "chatHistoryTo", "chatProjectsAt")) refused(changes, field to time)
            refused(changes, "atConversation" to "conv-0", "atMessage" to "m", "atVersion" to time)
        }
        for (field in listOf("floor", "back", "feedAtVersion")) refused(cursor.fields(), field to "-3")
        for ((conversation, message) in listOf("" to "m", "conv-0" to "", "conv-0" to null, null to "m", "x".repeat(2_000) to "m", "conv-0" to "x".repeat(2_000))) {
            refused(changes, "atConversation" to conversation, "atMessage" to message)
            refused(cursor.fields(), "feedAtConversation" to conversation, "feedAtMessage" to message)
        }
        // A place in a listing, which goes to the database as it is.
        for (good in listOf(build, chat, changes)) {
            for (field in listOf("customerId", "conversationId", "updatedAt")) for (value in listOf(null, "", "x".repeat(2_000))) refused(good, field to value)
            refused(good, "customerId" to bob)
            refused(good, "other" to "field")
        }
        refused(build, "buildCustomerId" to bob); refused(build, "buildCustomerId" to null)
        refused(chat, "buildCustomerId" to ada)
        refused(changes, "updatedAt" to "2020-01-01T00:00:00Z")
    }

    @Test
    fun `Chat projects that changed come after the changed conversations, however many pages those take`() = runBlocking<Unit> {
        val project = projects.createProject(ada, "Old name", Space.CHAT).projectId
        now = Instant.now()
        val (_, cursor) = pullAll()
        repeat(5) { conversation("conv-$it", Space.CHAT, size = 300_000) }

        now = Instant.now().plusSeconds(120)
        val (mac, last) = pullAll(cursor) { pages -> if (pages == 1) projects.renameProject(ada, project, "New name") }

        assertTrue(mac.pages.size > 1, "${mac.pages.size} pages")
        assertEquals("New name", mac.held.getValue("projects" to project).field("name"))
        assertEquals(emptyList(), pullAll(last).first.ids("projects"))
    }

    @Test
    fun `a Chat project renamed while the others come over comes with the next pull`() = runBlocking<Unit> {
        now = Instant.now()
        val (_, cursor) = pullAll()
        val all = List(5) { "PRJ-$it" }
        all.forEach { projects.upsertSyncedProject(ada, it, "n".repeat(350_000), now.toString(), now.toString(), Space.CHAT) }

        now = Instant.now()
        val (mac, next) = pullAll(cursor) { pages ->
            if (pages == 1) {
                projects.renameProject(ada, "PRJ-0", "Renamed")
                now = now.plusSeconds(600)
            }
        }
        assertTrue(mac.pages.size > 1, "${mac.pages.size} pages")
        assertEquals(all, mac.ids("projects"))
        pullAll(next, mac = mac)

        assertEquals("Renamed", mac.held.getValue("projects" to "PRJ-0").field("name"))
    }
}
