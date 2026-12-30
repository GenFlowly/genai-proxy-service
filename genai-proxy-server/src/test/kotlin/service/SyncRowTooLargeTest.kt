package com.genflowly.service

import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CODING_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_HELPERS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_KEY
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_SYNC_CLIENT_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.LATEST_VERSION_KEY
import com.genflowly.DynamoDBConstants.LOCAL_MCP_SERVERS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.RefusedException
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.refusal
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.CodingPreferenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.LARGEST_ROW_BYTES
import com.genflowly.repository.LocalMcpServerRepository
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.PartRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ROW_RESERVE_BYTES
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.repository.UsageSyncRepository
import com.genflowly.repository.isTooLargeForDynamoDb
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpStatusCode
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.InternalServerErrorException
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A pushed row the database refuses for its size is refused alone, for every kind of row a push takes: nothing of it
 * stays, and the rest of the push applies. Every table runs on DynamoDB Local, which refuses what is too large itself;
 * for the kinds whose rows other limits keep small, [tooLargeIn] refuses in its words.
 */
@Tag("contract")
class SyncRowTooLargeTest {

    /** The table whose next writes are refused for their size. */
    private var tooLargeIn: String? = null
    /** Runs when the database has refused a write for its size. */
    private var onTooLarge: () -> Unit = {}
    /** Runs once, right before the next agent is written, and right after. */
    private var beforeAgent: (() -> Unit)? = null
    private var afterAgent: (() -> Unit)? = null
    /** The table whose next deletion fails once, before it is done or, when [failsAfter], after. */
    private var deletionFailsIn: String? = null
    private var failsAfter = false
    /** Whether only a consistent read sees the rows there are. */
    private var lagging = false
    private val ddb = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { _, method, args ->
        if (tooLargeIn != null && tooLargeIn in tablesWritten(args?.firstOrNull())) throw sizeRefusal()
        val sent = if (lagging) args.orEmpty().map(::seeingNothing).toTypedArray() else args.orEmpty()
        val writesAgent = (args?.firstOrNull() as? TransactWriteItemsRequest)?.let { CUSTOMER_GRAPHS_TABLE in tablesWritten(it) } == true
        if (writesAgent) beforeAgent?.also { beforeAgent = null }?.invoke()
        val fails = deletionFailsIn != null && deletionFailsIn in tablesDeletedFrom(args?.firstOrNull())
        if (fails) deletionFailsIn = null
        if (fails && !failsAfter) throw InternalServerErrorException.builder().message("no answer").build()
        try {
            method.invoke(DynamoDbLocal.client, *sent).also { if (fails) throw InvocationTargetException(InternalServerErrorException.builder().message("no answer").build()) }.also { if (writesAgent) afterAgent?.also { afterAgent = null }?.invoke() }
        } catch (e: InvocationTargetException) {
            if (e.targetException.isTooLargeForDynamoDb()) onTooLarge()
            throw e.targetException
        }
    } as DynamoDbClient

    /** [request] finding no row, unless it is a consistent read or none at all. */
    private fun seeingNothing(request: Any?): Any? = when {
        request is QueryRequest && request.consistentRead() != true ->
            request.toBuilder().filterExpression(listOfNotNull(request.filterExpression(), "attribute_exists(notThereYet)").joinToString(" AND ")).build()
        request is GetItemRequest && request.consistentRead() != true ->
            request.toBuilder().key(request.key().mapValues { (_, value) -> if (value.s() != null) s("notThereYet") else value }).build()
        else -> request
    }

    private fun tablesWritten(request: Any?): List<String> = when (request) {
        is PutItemRequest -> listOf(request.tableName())
        is UpdateItemRequest -> listOf(request.tableName())
        is TransactWriteItemsRequest -> request.transactItems().mapNotNull { it.put()?.tableName() ?: it.update()?.tableName() }
        else -> emptyList()
    }

    private fun tablesDeletedFrom(request: Any?): List<String> = when (request) {
        is DeleteItemRequest -> listOf(request.tableName())
        is BatchWriteItemRequest -> request.requestItems().filterValues { writes -> writes.any { it.deleteRequest() != null } }.keys.toList()
        is TransactWriteItemsRequest -> request.transactItems().mapNotNull { it.delete()?.tableName() }
        else -> emptyList()
    }

    private fun sizeRefusal() = DynamoDbException.builder().statusCode(400).awsErrorDetails(
        AwsErrorDetails.builder().errorCode("ValidationException").errorMessage("Item size has exceeded the maximum allowed size").build()
    ).build()

    private val logger = KotlinLogging.logger("SyncRowTooLargeTest")
    private val ada = "CU-ada"
    private val bob = "CU-bob"

    private val sequence = BuildSyncSequenceRepository(ddb, logger)
    private val feed = SyncChangeRepository(ddb, sequence)
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val audit = CodingAuditRepository(ddb, logger, { id, askedBy -> conversations.getConversationById(id, askedBy)?.customerId })
    private val lists = ItemLists(ddb)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also { coEvery { it.getAIConfigPreferences(any()) } returns null }
    private val followers = PartFollowerRepository(ddb)
    private val versions = EntityVersionRepository(ddb, logger)
    private val instructionRepository = InstructionRepository(ddb, logger)
    private val sharedUsers = SharedUsersResolver(lists.shares, profiles)
    private val blocks = mockk<BlockService>(relaxed = true).also { coEvery { it.relatedCustomerIds(any()) } returns emptySet() }
    private val parts = PartService(
        PartRepository(ddb, logger), lists.shares, blocks, ContentFilter(emptyList()), profiles, versions, followers, sharedUsers = sharedUsers, syncChanges = feed,
    )
    private val instructions = InstructionService(
        instructionRepository, lists.shares, profiles, sharedUsers, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        com.genflowly.di.AppScope(), entitlementServiceWith(), blocks, ContentFilter(emptyList()), versions, parts, followers, syncChanges = feed,
    )
    private val versioning = VersioningService(versions, null, listOf(InstructionVersionAdapter(instructions), PartVersionAdapter(parts)))
    private val graphs = GraphRepository(ddb, logger)
    private val helpers = HelperRepository(ddb, logger)
    private val helperService = HelperService(helpers, graphs, instructionRepository)
    private val agents = GraphService(graphs, instructionRepository, mockk(relaxed = true), mockk(relaxed = true), helperService, versions = versions, buildSync = sequence)
    private val specs = AgentSpecService(agents, helperService, instructionRepository, instructions)
    private val tools = CustomerToolsRepository(ddb, logger)
    private val servers = LocalMcpServerRepository(ddb, logger)
    private val preferenceRepository = CodingPreferenceRepository(ddb, logger)
    private val localServers = LocalMcpServerService(servers, preferenceRepository)
    private val connectors = ConnectorsService(
        tools, Json { ignoreUnknownKeys = true }, HttpClient(MockEngine { respond("{}") }), "http://retrieval:5001",
        localServers = localServers, codingPreferences = preferenceRepository, credentials = mockk(relaxed = true),
    )
    private val preferences = CodingPreferenceService(
        preferenceRepository, mockk(relaxed = true), conversations, projects, graphs, connectors = connectors, localServers = servers,
    )
    private val memoryOps = MemoryOpLog(ddb, sequence)
    private val memories = MemoryRepository(ddb, logger, versions, ops = memoryOps)
    private val memoryService = MemoryService(memories, mockk(), mockk(relaxed = true), mockk(relaxed = true), projects, mockk(relaxed = true), com.genflowly.di.AppScope())
    private val usage = UsageSyncRepository(ddb)
    private val management = mockk<ConversationManagementService>()
    private val sync = BuildSyncService(
        conversations, projects, mockk(relaxed = true), management, graphs, agents, specs, sequence, audit,
        parts = parts, instructions = instructions, versioning = versioning, syncChanges = feed, connectors = connectors, localServers = localServers,
        codingPreferences = preferences, memorySync = MemorySyncService(memories, memoryService, memoryOps), usageSync = usage,
    )

    private val c1 = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
    private val c2 = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a02"
    private val p1 = "7f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01"
    private val a1 = "8f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c01"
    private val a2 = "8f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c02"
    private val m1 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d01"
    private val m2 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d02"
    private val m3 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d03"
    private val m4 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d04"
    private val macPart = "7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
    private val macPart2 = "7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a02"
    private val macInstruction = "7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01"
    private val macInstruction2 = "7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b02"
    private val mem1 = "MEM#4f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e01"
    private val mem2 = "MEM#4f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e02"
    private val mac = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val server1 = "lms_0123456789abcdef0123456789abcdef"
    private val server2 = "lms_fedcba9876543210fedcba9876543210"
    private val job = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"
    private val job2 = "job_6b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"

    private val base: Instant = Instant.now().minusSeconds(3600)
    private fun at(seconds: Long): String = base.plusSeconds(seconds).toString()
    /** More than an item holds in ASCII. */
    private val large = "x".repeat(450_000)
    /** Fewer characters than a text may have, more bytes than an item holds. */
    private val wide = "漢".repeat(150_000)

    @BeforeEach
    fun setUp() {
        ItemLists.recreateTables()
        DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
            CUSTOMER_MEMORY_TABLE, CUSTOMER_USAGE_TABLE, CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, CUSTOMER_HELPERS_TABLE,
            CUSTOMER_TOOLS_TABLE, LOCAL_MCP_SERVERS_TABLE, CODING_PREFERENCES_TABLE, PART_FOLLOWERS_TABLE,
        )
    }

    private fun push(vararg tables: Pair<String, List<String>>, customerId: String = ada) = runBlocking {
        sync.push(
            customerId, Json.parseToJsonElement("{" + tables.joinToString(",") { (table, list) -> "\"$table\":[${list.joinToString(",")}]" } + "}").jsonObject,
            deviceId = mac,
        )
    }

    private fun BuildSyncService.PushResult.codes() = rejected.map { "${it.table}:${it.id}:${it.code.name}" }
    private fun tooLarge(table: String, id: String) = listOf(BuildSyncService.Rejected(table, id, SyncMessage.SYNC_ROW_TOO_LARGE, mapOf("table" to table, "id" to id)))

    private fun items(table: String): List<Map<String, AttributeValue>> = DynamoDbLocal.client.scanPaginator { it.tableName(table) }.items().toList()

    /** The versions kept of parts, instructions and agents, without the feed's rows in the same table. */
    private fun recorded() = items(ENTITY_VERSIONS_TABLE).filterNot { it.getValue(ENTITY_KEY).s().startsWith("SYNC#") }

    private fun conversation(id: String, title: String = "Hi", client: String = "MAC_APP", updatedAt: String = at(1)) =
        """{"id":"$id","title":"$title","client":"$client","createdAt":"${at(0)}","updatedAt":"$updatedAt"}"""

    private fun message(id: String, conversationId: String, parent: String?, text: String = "Hello", extra: String = "") =
        """{"id":"$id","conversationId":"$conversationId","role":"user","text":"$text","previousMessageId":${parent?.let { "\"$it\"" }},
            "createdAt":"${at(10)}","aiConfig":[{"aiVendor":"CLAUDE","model":"claude-haiku"}]$extra}"""

    private fun project(id: String) = """{"id":"$id","name":"Reading","createdAt":"${at(0)}","updatedAt":"${at(1)}"}"""
    private fun pin(id: String) = """{"id":"$id","pinnedAt":"${at(2)}","updatedAt":"${at(2)}"}"""
    private fun tombstone(table: String, id: String) = """{"table":"$table","id":"$id","deletedAt":"${at(100)}"}"""

    private fun part(id: String, text: String, updatedAt: String = at(5), name: String = "Citations") =
        """{"id":"$id","updatedAt":"$updatedAt","name":"$name","snapshot":{"name":"$name","text":"$text"}}"""

    private fun instruction(id: String, text: String, updatedAt: String = at(5), blocks: String = """[{"type":"text","text":"$text"}]""") =
        """{"id":"$id","updatedAt":"$updatedAt","name":"Analyst","snapshot":{"name":"Analyst","blocks":$blocks}}"""

    private fun usageRow(seq: Int, counters: String) = """{"seq":$seq,"usageDate":"2026-12-24#llm#CLAUDE#claude-haiku","counters":$counters}"""
    private fun counters() = items(CUSTOMER_USAGE_TABLE).singleOrNull { it["usageDate"]?.s() == "2026-12-24#llm#CLAUDE#claude-haiku" }

    private fun event(seq: Int, text: String = "event $seq") = """{"seq":$seq,"at":"${at(seq.toLong())}","type":"message","text":"$text"}"""
    private fun jobRow(
        id: String, status: String = "finished", answer: String = "Done.", events: List<String> = emptyList(), diff: String? = null, extra: String = "",
        prompt: String = "Fix the test",
    ) =
        """{"record":{"jobId":"$id","runnerId":"$mac","status":"$status","prompt":"$prompt","agent":"claude-code","conversationId":"$c1",
            "startedAt":"${at(1)}","endedAt":"${at(60)}","finalAnswer":"$answer"$extra},"events":[${events.joinToString(",")}]${diff?.let { ",\"diffChunks\":[\"$it\"]" }.orEmpty()}}"""
    private suspend fun storedJob(id: String, customerId: String = ada) = audit.getJob(customerId, id)?.fields

    // ─── Chats ────────────────────────────────────────────────────────────────

    @Test
    fun `a message too large to store is refused alone, the ones that answer it name a parent the server doesn't have, and the rest applies`() {
        val result = push(
            "conversations" to listOf(conversation(c1), conversation(c2)),
            "messages" to listOf(message(m1, c1, null), message(m2, c1, m1, text = large), message(m3, c1, m2), message(m4, c2, null)),
        )
        assertEquals(listOf("messages:$m2:SYNC_ROW_TOO_LARGE", "messages:$m3:SYNC_UNKNOWN_PARENT"), result.codes())
        assertEquals(mapOf("table" to "messages", "id" to m2), result.rejected.first().params)
        assertEquals(setOf(m1, m4), items(MESSAGE_TABLE).map { it["messageId"]!!.s() }.toSet())

        // Shortened on the Mac, both go through.
        assertEquals(emptyList(), push("messages" to listOf(message(m2, c1, m1), message(m3, c1, m2))).codes())
        assertEquals(4, items(MESSAGE_TABLE).size)
    }

    @Test
    fun `a message has to leave as much of its row free as a prompt does`() = runBlocking {
        push("conversations" to listOf(conversation(c1)), "messages" to listOf(message(m1, c1, null, text = "")))
        val fills = (LARGEST_ROW_BYTES - ROW_RESERVE_BYTES - conversations.storedBytes(conversations.getMessage(c1, m1)!!)).toInt()
        // The database itself would take both.
        assertEquals(
            listOf("messages:$m3:SYNC_ROW_TOO_LARGE", "messages:$m4:SYNC_UNKNOWN_PARENT"),
            push("messages" to listOf(message(m2, c1, m1, "x".repeat(fills - 200)), message(m3, c1, m2, "x".repeat(fills + 200)), message(m4, c1, m3))).codes(),
        )
        assertEquals(setOf(m1, m2), items(MESSAGE_TABLE).map { it["messageId"]!!.s() }.toSet())
    }

    @Test
    fun `a conversation too large to store is refused alone, and so are its messages, as of an unknown one`() {
        val result = push(
            "conversations" to listOf(conversation(c1, client = large), conversation(c2)),
            "pins" to listOf(pin(c1), pin(c2)),
            "messages" to listOf(message(m1, c1, null), message(m2, c2, null)),
        )
        assertEquals(
            listOf("conversations:$c1:SYNC_ROW_TOO_LARGE", "pins:$c1:SYNC_UNKNOWN_CONVERSATION", "messages:$m1:SYNC_UNKNOWN_CONVERSATION"), result.codes(),
        )
        assertEquals(listOf(c2), items(CONVERSATION_TABLE).map { it["conversationId"]!!.s() })
    }

    @Test
    fun `an id no key can hold refuses its row alone`() = runBlocking {
        val result = push(
            "conversations" to listOf(conversation(c1).dropLast(1) + ""","projectId":"${"p".repeat(3_000)}"}""", conversation(c2)),
            "messages" to listOf(message(m2, c2, null)),
        )
        assertEquals(tooLarge("conversations", c1), result.rejected)
        assertEquals(listOf(m2), items(MESSAGE_TABLE).map { it["messageId"]!!.s() })
    }

    @Test
    fun `a project, a pin and a tombstone the database refuses for its size are refused alone`() = runBlocking {
        push("conversations" to listOf(conversation(c1)))
        tooLargeIn = CUSTOMER_PROJECTS_TABLE
        assertEquals(tooLarge("projects", p1), push("projects" to listOf(project(p1)), "conversations" to listOf(conversation(c2))).rejected)
        assertNotNull(conversations.getConversationRow(ada, c2))

        tooLargeIn = CONVERSATION_TABLE
        assertEquals(tooLarge("pins", c1), push("projects" to listOf(project(p1)), "pins" to listOf(pin(c1))).rejected)
        assertNotNull(projects.getProject(ada, p1))

        tooLargeIn = null
        coEvery { management.deleteConversation(c1, ada) } throws sizeRefusal()
        coEvery { management.deleteConversation(c2, ada) } returns ConversationManagementService.DeleteResult.DELETED
        assertEquals(tooLarge("tombstones", c1), push("tombstones" to listOf(tombstone("conversations", c1), tombstone("conversations", c2))).rejected)
    }

    @Test
    fun `a refusal that trying again later helps, and any other failure, is the whole push's`() {
        coEvery { management.deleteConversation(c1, ada) } throws
            object : RefusedException(HttpStatusCode.ServiceUnavailable, GeneralMessage.SERVER_BUSY, retryAfterSeconds = 5) {}
        assertFailsWith<RefusedException> { push("tombstones" to listOf(tombstone("conversations", c1))) }

        coEvery { management.deleteConversation(c1, ada) } throws DynamoDbException.builder().statusCode(400).awsErrorDetails(
            AwsErrorDetails.builder().errorCode("ValidationException").errorMessage("The provided key element does not match the schema").build()
        ).build()
        assertFailsWith<DynamoDbException> { push("tombstones" to listOf(tombstone("conversations", c1))) }
    }

    // ─── Parts and instructions ───────────────────────────────────────────────

    @Test
    fun `a part too large to store is refused alone, new or changed, and an instruction that places it names an unknown part`() {
        val first = push(
            "parts" to listOf(part(macPart, wide), part(macPart2, "Cite.")),
            "instructions" to listOf(
                instruction(macInstruction, "", blocks = """[{"type":"part","partId":"$macPart","version":null}]"""),
                instruction(macInstruction2, "Be brief."),
            ),
        )
        assertEquals(listOf("parts:$macPart:SYNC_ROW_TOO_LARGE", "instructions:$macInstruction:SYNC_UNKNOWN_PART"), first.codes())
        assertEquals(setOf(macPart2), first.partIds.keys)
        assertEquals(1, items(PART_TABLE).size)
        assertEquals(1, items(INSTRUCTION_TABLE).size)

        val change = push("parts" to listOf(part(macPart2, wide, updatedAt = Instant.now().plusSeconds(60).toString())))
        assertEquals(tooLarge("parts", macPart2), change.rejected)
        assertEquals(listOf("Cite."), items(PART_TABLE).map { it["text"]!!.s() })
        assertEquals(2, recorded().size)
    }

    @Test
    fun `an instruction too large to store is refused alone, new or changed, and nothing of it stays`() {
        val first = push("instructions" to listOf(instruction(macInstruction, wide), instruction(macInstruction2, "Be brief.")))
        assertEquals(tooLarge("instructions", macInstruction), first.rejected)
        val kept = items(INSTRUCTION_TABLE).single()
        assertEquals(first.instructionIds.getValue(macInstruction2), kept[INSTRUCTION_ID_KEY]!!.s())
        assertEquals(1, recorded().size)

        val change = push("instructions" to listOf(instruction(macInstruction2, wide, updatedAt = Instant.now().plusSeconds(60).toString())))
        assertEquals(tooLarge("instructions", macInstruction2), change.rejected)
        assertEquals(1, items(INSTRUCTION_TABLE).size)
        assertEquals(1, recorded().size)
    }

    @Test
    fun `an instruction that places more parts than one write holds is refused alone`() {
        val ids = (1..100).map { "7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f%04d".format(it) }
        val boxes = ids.joinToString(",", "[", "]") { """{"type":"part","partId":"$it","version":null}""" }
        val result = push(
            "parts" to ids.map { part(it, "Text $it", name = "Part $it") },
            "instructions" to listOf(instruction(macInstruction, "", blocks = boxes), instruction(macInstruction2, "Be brief.")),
        )
        assertEquals(listOf("instructions:$macInstruction:${VersionMessage.VERSION_TOO_LARGE.name}"), result.codes())
        assertEquals(setOf(macInstruction2), result.instructionIds.keys)
        assertEquals(1, items(INSTRUCTION_TABLE).size)
        assertEquals(emptyList(), items(PART_FOLLOWERS_TABLE))
    }

    // ─── Agents ───────────────────────────────────────────────────────────────

    /** An agent with an instruction and a helper of its own; its step's prompt is [quotes] quote marks, each of which grows again where the version keeps it. */
    private fun agent(id: String, quotes: Int, updatedAt: String = at(1), name: String = "Researcher") =
        """{"id":"$id","updatedAt":"$updatedAt","spec":${agentSpec(id, quotes, name)}}"""

    private fun agentSpec(id: String, quotes: Int, name: String = "Researcher") = """{
        "specVersion":1,"name":"$name $id","category":"conversation",
        "steps":[{"id":"answer","type":"RESPONSE_GENERATOR","name":"Answer","config":{"output_key":"generated_response","input_template":"{original_query}",
            "harness_prompt":"${"\\\"".repeat(quotes)}","instruction_id":"careful","tools":["spawn_agent"],"helperIds":["checker"]}}],
        "routes":[{"from":"START","to":"answer"},{"from":"answer","to":"END"}],
        "helpers":[{"id":"checker","name":"Checker $id","whenToUse":"After a draft.","model":"xai/grok-4.3","tools":["web_search"],"maxRounds":6}],
        "instructions":[{"id":"careful","name":"Careful $id","version":1,"text":"Answer carefully, $id."}]}"""

    @Test
    fun `an agent too large to store is refused alone, and the instructions and helpers it brought go with it`() {
        val result = push("agents" to listOf(agent(a1, 120_000), agent(a2, 10)))
        assertEquals(tooLarge("agents", a1), result.rejected)
        assertEquals(setOf(a2), result.agentIds.keys)
        val live = items(CUSTOMER_GRAPHS_TABLE).single { it["version"]?.n() == "0" }
        assertEquals(a2, live[GRAPH_SYNC_CLIENT_ID_KEY]!!.s())
        assertEquals(live.getValue(GRAPH_NODE_IDS_KEY).l().map { it.s() }.toSet(), items(CUSTOMER_GRAPH_NODES_TABLE).map { it[NODE_ID_KEY]!!.s() }.toSet())
        assertEquals(listOf("Careful $a2"), items(INSTRUCTION_TABLE).map { it["name"]!!.s() })
        assertEquals(listOf("Checker $a2"), runBlocking { helpers.listHelpers(ada) }.map { it.name })
        assertTrue(recorded().none { a1 in it.toString() })

        // The Mac's agent again, small enough now, is made once and found by the Mac's id from then on.
        val retry = push("agents" to listOf(agent(a1, 10)))
        assertEquals(emptyList(), retry.codes())
        assertEquals(retry.agentIds, push("agents" to listOf(agent(a1, 10))).agentIds)
    }

    @Test
    fun `an agent too large to store that is imported on the web leaves nothing it brought, also when a deletion fails once`() {
        for (table in listOf(null, CUSTOMER_HELPERS_TABLE, INSTRUCTION_TABLE, ENTITY_VERSIONS_TABLE)) for (after in listOf(false, true)) {
            deletionFailsIn = table
            failsAfter = after
            val refused = runCatching { runBlocking { specs.import(ada, agentSpec("web", 120_000), "json", null) } }.exceptionOrNull()
            assertEquals(GeneralMessage.ITEM_TOO_LARGE, refused?.refusal()?.serverMessage)
            assertNull(deletionFailsIn, "$table's deletion failed")
            assertEquals(emptyList(), listOf(CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, INSTRUCTION_TABLE, CUSTOMER_HELPERS_TABLE).flatMap(::items), "$table $after")
            assertEquals(emptyList(), recorded(), "$table $after")
        }
        runBlocking { specs.import(ada, agentSpec("web", 10), "json", null) }
        assertEquals(setOf("Careful web") to setOf("Checker web"), namesOf(INSTRUCTION_TABLE) to namesOf(CUSTOMER_HELPERS_TABLE))
    }

    @Test
    fun `what a refused agent brought goes also while only a consistent read sees it`() {
        onTooLarge = { lagging = true }
        assertEquals(tooLarge("agents", a1), push("agents" to listOf(agent(a1, 120_000))).rejected)
        assertEquals(emptyList(), listOf(INSTRUCTION_TABLE, CUSTOMER_HELPERS_TABLE).flatMap(::items))
        assertEquals(emptyList(), recorded())
    }

    @Test
    fun `an instruction a refused agent brought stays once somebody has changed it`() {
        onTooLarge = {
            val made = items(INSTRUCTION_TABLE).single()
            DynamoDbLocal.client.putItem { it.tableName(INSTRUCTION_TABLE).item(made + ("version" to AttributeValue.fromN("2"))) }
        }
        assertEquals(tooLarge("agents", a1), push("agents" to listOf(agent(a1, 120_000))).rejected)
        assertEquals(listOf("1", "2"), items(INSTRUCTION_TABLE).map { it["version"]!!.n() }.sorted())
        assertEquals(1, recorded().size)
        assertEquals(emptyList(), items(CUSTOMER_HELPERS_TABLE))
    }

    @Test
    fun `an agent's change too large to store leaves the agent as it was, with the instruction and helper it uses`() {
        val made = push("agents" to listOf(agent(a1, 10)))
        val tables = listOf(CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, INSTRUCTION_TABLE, CUSTOMER_HELPERS_TABLE, ENTITY_VERSIONS_TABLE)
        val before = tables.associateWith { items(it).toSet() }
        val change = push("agents" to listOf(agent(a1, 120_000, updatedAt = Instant.now().plusSeconds(60).toString(), name = "Renamed")))
        assertEquals(tooLarge("agents", a1), change.rejected)
        assertEquals(before, tables.associateWith { items(it).toSet() })
        assertEquals(1, made.agentIds.size)
    }

    /** A change of [a1]'s that brings an instruction and a helper of its own, their names and text those of "[brings]". */
    private fun change(brings: String, updatedAt: String = Instant.now().plusSeconds(60).toString()) =
        """{"id":"$a1","updatedAt":"$updatedAt","spec":${agentSpec(brings, 10)}}"""

    /** Another commit to the account's one agent. */
    private fun overtake() {
        val live = items(CUSTOMER_GRAPHS_TABLE).single { it["version"]?.n() == "0" && it[GRAPH_SYNC_CLIENT_ID_KEY] != null }
        val next = live.getValue(LATEST_VERSION_KEY).n().toInt() + 1
        DynamoDbLocal.client.putItem { it.tableName(CUSTOMER_GRAPHS_TABLE).item(live + (LATEST_VERSION_KEY to AttributeValue.fromN("$next"))) }
    }

    /** The rows of [table] but the feed's: a deleted instruction keeps its number there, for the Macs that have it. */
    private fun kept(table: String) = items(table).filterNot { it[ENTITY_KEY]?.s().orEmpty().startsWith("SYNC#") }.toSet()

    private fun namesOf(table: String) = items(table).map { it["name"]!!.s() }.toSet()

    @Test
    fun `an agent's change that another commit overtook is sent again, and what it brought is gone until then`() {
        push("agents" to listOf(agent(a1, 10)))
        val tables = listOf(INSTRUCTION_TABLE, CUSTOMER_HELPERS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, ENTITY_VERSIONS_TABLE)
        val before = tables.associateWith(::kept)
        beforeAgent = ::overtake
        assertEquals(listOf("agents:$a1:SYNC_UNKNOWN_PARENT"), push("agents" to listOf(change("late"))).codes())
        assertEquals(before, tables.associateWith(::kept))

        assertEquals(emptyList(), push("agents" to listOf(change("late"))).codes())
        assertEquals(setOf("Careful $a1", "Careful late"), namesOf(INSTRUCTION_TABLE))
        assertEquals(setOf("Checker $a1", "Checker late"), namesOf(CUSTOMER_HELPERS_TABLE))
    }

    @Test
    fun `an agent older than the server's changes nothing and leaves nothing it brought`() {
        push("agents" to listOf(agent(a1, 10)))
        val tables = listOf(CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, INSTRUCTION_TABLE, CUSTOMER_HELPERS_TABLE, ENTITY_VERSIONS_TABLE)
        val before = tables.associateWith(::kept)
        assertEquals(emptyList(), push("agents" to listOf(change("old", updatedAt = at(1)))).codes())
        assertEquals(before, tables.associateWith(::kept))
    }

    @Test
    fun `what a refused agent brought stays when a stored agent uses it by now`() {
        push("agents" to listOf(agent(a1, 10)))
        // Someone imports the same spec while the Mac's change is on its way: it reuses the helper and the instruction.
        beforeAgent = {
            runBlocking { specs.import(ada, agentSpec("late", 10), "json", null) }
            overtake()
        }
        assertEquals(listOf("agents:$a1:SYNC_UNKNOWN_PARENT"), push("agents" to listOf(change("late"))).codes())
        assertEquals(setOf("Checker $a1", "Checker late"), namesOf(CUSTOMER_HELPERS_TABLE))
        assertEquals(setOf("Careful $a1", "Careful late"), namesOf(INSTRUCTION_TABLE))
    }

    @Test
    fun `an instruction stays with the helper that names it, once a stored agent uses that helper`() {
        push("agents" to listOf(agent(a1, 10)))
        val spec = Json.parseToJsonElement(
            agentSpec("late", 10).replace(""""instruction_id":"careful",""", "").replace(""""whenToUse"""", """"instruction":"careful","whenToUse"""")
        )
        beforeAgent = {
            runBlocking { specs.import(ada, spec.toString(), "json", null) }
            overtake()
        }
        val row = """{"id":"$a1","updatedAt":"${Instant.now().plusSeconds(60)}","spec":$spec}"""
        assertEquals(listOf("agents:$a1:SYNC_UNKNOWN_PARENT"), push("agents" to listOf(row)).codes())
        val helper = runBlocking { helpers.listHelpers(ada) }.single { it.name == "Checker late" }
        assertEquals(helper.instructionId, items(INSTRUCTION_TABLE).single { it["name"]!!.s() == "Careful late" }[INSTRUCTION_ID_KEY]!!.s())
    }

    @Test
    fun `an agent stored by a write whose answer was lost keeps its instruction and helper, also while no index shows it`() {
        afterAgent = { lagging = true; throw InvocationTargetException(InternalServerErrorException.builder().message("no answer").build()) }
        assertFailsWith<InternalServerErrorException> { push("agents" to listOf(agent(a1, 10))) }
        assertEquals(setOf("Careful $a1"), namesOf(INSTRUCTION_TABLE))
        assertEquals(setOf("Checker $a1"), namesOf(CUSTOMER_HELPERS_TABLE))
        lagging = false
        assertEquals(emptyList(), push("agents" to listOf(agent(a1, 10))).codes())
        assertEquals(1, items(CUSTOMER_GRAPHS_TABLE).count { it["version"]?.n() == "0" })
    }

    @Test
    fun `an agent whose instruction is too large to store is refused alone, with nothing of either left`() {
        val yaml = """
            specVersion: 1
            name: Quoted
            category: conversation
            steps:
              - { id: answer, type: RESPONSE_GENERATOR, name: Answer, config: { output_key: generated_response, input_template: "{original_query}", instruction_id: quoted } }
            routes:
              - { from: START, to: answer }
              - { from: answer, to: END }
            instructions:
              - { id: quoted, name: Quoted, version: 1, text: '${"\"".repeat(230_000)}' }
        """.trimIndent()
        val row = """{"id":"$a1","updatedAt":"${at(1)}","format":"yaml","spec":${JsonPrimitive(yaml)}}"""
        val result = push("agents" to listOf(row, agent(a2, 10)))
        assertEquals(tooLarge("agents", a1), result.rejected)
        assertEquals(listOf("Careful $a2"), items(INSTRUCTION_TABLE).map { it["name"]!!.s() })
        assertTrue(recorded().none { "Quoted" in it["snapshot"]?.s().orEmpty().take(200) })
    }

    @Test
    fun `an agent of more steps than one write holds is refused alone, and the instruction it brought goes with it`() {
        val steps = (1..100).joinToString(",") {
            """{"id":"s$it","type":"GENERATION","name":"Step $it","config":{"instruction_id":"careful","output_key":"${if (it == 100) "generated_response" else "out$it"}","input_template":"{original_query}"}}"""
        }
        val routes = (1..100).joinToString(",") { """{"from":"${if (it == 1) "START" else "s${it - 1}"}","to":"s$it"}""" }
        val long = """{"id":"$a1","updatedAt":"${at(1)}","spec":{"specVersion":1,"name":"Long","category":"conversation","steps":[$steps],
            "routes":[$routes,{"from":"s100","to":"END"}],"instructions":[{"id":"careful","name":"Careful","version":1,"text":"Answer carefully."}]}}"""
        val result = push("agents" to listOf(long, agent(a2, 10)))
        assertEquals(listOf("agents:$a1:SYNC_AGENT_INVALID"), result.codes())
        assertTrue(VersionMessage.VERSION_TOO_LARGE.english.substringBefore("{") in result.rejected.single().params.getValue("detail"), result.rejected.toString())
        assertEquals(listOf("Careful $a2"), items(INSTRUCTION_TABLE).map { it["name"]!!.s() })
        assertEquals(setOf(a2), result.agentIds.keys)
    }

    // ─── Memories and usage ───────────────────────────────────────────────────

    private fun memoryOp(target: String, second: Long, placements: String = """[{"projectId":null,"kind":"CORE"}]""") =
        """{"id":"MEMOP#%013d#5f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5f01","op":"CREATE","target":"$target","version":1,"type":"ADDED_BY_YOU","createdAt":"${at(second)}",
            "text":"Prefers tea.","placements":$placements,"kind":"CORE"}""".format(Instant.parse(at(second)).toEpochMilli())

    @Test
    fun `a memory operation too large to store is refused alone`() = runBlocking {
        val placements = (1..8_000).joinToString(",", "[", "]") { """{"projectId":"PRJ-${"p".repeat(50)}-$it","kind":"CORE"}""" }
        val result = push("memoryOps" to listOf(memoryOp(mem1, 1, placements), memoryOp(mem2, 2)))
        assertEquals(listOf(SyncMessage.SYNC_ROW_TOO_LARGE as ServerMessage), result.rejected.map { it.code })
        assertNull(memories.getMemory(ada, mem1))
        assertNotNull(memories.getMemory(ada, mem2))
        Unit
    }

    @Test
    fun `usage the database refuses for its size is refused alone, and the numbers after it count`() {
        tooLargeIn = CUSTOMER_USAGE_TABLE
        val refused = push("usage" to listOf(usageRow(1, """{"inputTokens":5}""")), "conversations" to listOf(conversation(c1)))
        assertEquals(tooLarge("usage", "1"), refused.rejected)
        assertEquals(1, items(CONVERSATION_TABLE).size)
        tooLargeIn = null
        assertEquals(2L, push("usage" to listOf(usageRow(2, """{"inputTokens":7}"""))).usageSeq)
        assertEquals("7", counters()!!["inputTokens"]!!.n())
    }

    @Test
    fun `a counter the database can't add up is a bad row, and a fraction keeps the digits a sum has room for`() {
        val numbers = listOf("1e999999999", "-1e999999999", "1e126", "1e15", "\"5\"", "true")
        val result = push("usage" to numbers.mapIndexed { i, n -> usageRow(i + 1, """{"costUsd":$n}""") } + listOf(
            usageRow(10, """{"costUsd":999999999999999}"""),
            usageRow(11, """{"costUsd":0.1234567890123456789012345678901234567}"""),
            usageRow(12, """{"costUsd":1e-140}"""), usageRow(13, """{"costUsd":0}"""),
        ))
        assertEquals((1..6).map { "$it" to "counters" } + ("12" to "counters"), result.rejected.map { it.id to it.params["field"] })
        assertTrue(result.rejected.all { it.code == SyncMessage.SYNC_BAD_ROW })
        assertEquals(13L, result.usageSeq)
        assertEquals("999999999999999.123456789012346", counters()!!["costUsd"]!!.n())
    }

    // ─── Settings ─────────────────────────────────────────────────────────────

    private fun mcp(id: String, description: String = "Searches.", updatedAt: String = at(10)) =
        """{"id":"$id","kind":"mcp","label":"Docs","ref":"https://$id.example.com/mcp","credentialRef":"DOCS","headers":{},
            "tools":[{"name":"search","description":"$description"}],"updatedAt":"$updatedAt"}"""

    private fun operation(name: String, description: String = "Lists the pets.") =
        """{"name":"$name","description":"Lists the pets.","method":"GET","path":"/pets",
            "parameters":{"type":"object","properties":{"kind":{"type":"string","description":"$description"}},"required":[]},
            "request":{"method":"GET","url":"https://pets.example.com/pets"},"responseTransform":{"mode":"json","maxChars":8000}}"""

    private fun openapi(updatedAt: String, vararg operations: String) =
        """{"id":"pets","kind":"openapi","label":"Pets","ref":"https://pets.example.com/openapi.json","credentialRef":"PETS","updatedAt":"$updatedAt",
            "operations":[${operations.joinToString(",")}]}"""

    private fun local(id: String, name: String, tools: String = """[{"name":"search"}]""") =
        """{"id":"$id","name":"$name","command":"npx","args":["-y","server"],"secretNames":["TOKEN"],"tools":$tools,"toolsReportedAt":"${at(10)}","updatedAt":"${at(10)}"}"""

    private fun toolRows() = items(CUSTOMER_TOOLS_TABLE).associate { it["name"]!!.s() to it["description"]!!.s() }

    @Test
    fun `a connector too large to store is refused alone`() {
        val result = push("connectors" to listOf(mcp("docs", large), mcp("wiki")))
        assertEquals(tooLarge("connectors", "docs"), result.rejected)
        assertEquals(setOf("wiki"), toolRows().keys)
    }

    @Test
    fun `an api with one operation too large to store keeps every operation it had`() {
        assertEquals(emptyList(), push("connectors" to listOf(openapi(at(10), operation("list_pets"), operation("get_pet")))).codes())
        val before = items(CUSTOMER_TOOLS_TABLE).toSet()
        val change = push("connectors" to listOf(openapi(at(20), operation("list_pets", "Changed."), operation("add_pet", large)), mcp("wiki")))
        assertEquals(tooLarge("connectors", "pets"), change.rejected)
        assertEquals(before, items(CUSTOMER_TOOLS_TABLE).filter { it["name"]!!.s() != "wiki" }.toSet())
        assertTrue("wiki" in toolRows())

        assertEquals(emptyList(), push("connectors" to listOf(openapi(at(20), operation("list_pets", "Changed."), operation("add_pet")))).codes())
        assertEquals(setOf("list_pets", "add_pet", "wiki"), toolRows().keys)
    }

    @Test
    fun `a Mac server too large to store is refused alone`() = runBlocking {
        val many = (1..500).joinToString(",", "[", "]") { """{"name":"tool$it","description":"${"d".repeat(2_000)}"}""" }
        val result = push("localMcpServers" to listOf(local(server1, "Big", many), local(server2, "Small")))
        assertEquals(tooLarge("localMcpServers", server1), result.rejected)
        assertNull(servers.get(ada, server1))
        assertNotNull(servers.get(ada, server2))
        Unit
    }

    @Test
    fun `a preference and a Mac's keys the database refuses for their size are refused alone`() = runBlocking {
        push("localMcpServers" to listOf(local(server1, "Notes")), "agents" to listOf(agent(a1, 10)))
        tooLargeIn = CODING_PREFERENCES_TABLE
        val preference = """{"scope":"agent","id":"$a1","level":"edit","mcpServers":[],"updatedAt":"${at(20)}"}"""
        assertEquals(tooLarge("codingPreferences", "agent#$a1"), push("codingPreferences" to listOf(preference), "conversations" to listOf(conversation(c1))).rejected)
        assertNotNull(conversations.getConversationRow(ada, c1))

        tooLargeIn = LOCAL_MCP_SERVERS_TABLE
        val keys = """{"deviceId":"$mac","deviceName":"Studio","localMcpServers":["$server1"]}"""
        assertEquals(tooLarge("macKeys", mac), push("macKeys" to listOf(keys), "conversations" to listOf(conversation(c2))).rejected)
        assertNotNull(conversations.getConversationRow(ada, c2))
        Unit
    }

    @Test
    fun `a tombstone of a Mac server with no id finds nothing to remove`() {
        assertEquals(emptyList(), push("tombstones" to listOf(tombstone("localMcpServers", ""), tombstone("localMcpServers", "x".repeat(5_000)))).codes())
    }

    // ─── Coding jobs ──────────────────────────────────────────────────────────

    @Test
    fun `a job whose record is too large to store is refused alone`() = runBlocking {
        val result = push("jobs" to listOf(jobRow(job, answer = large, events = listOf(event(1)), diff = "diff"), jobRow(job2, events = listOf(event(1)))))
        assertEquals(tooLarge("jobs", job), result.rejected)
        assertEquals(listOf(job2), items(CODING_JOBS_TABLE).map { it["jobId"]!!.s() })
        assertEquals(setOf("$ada#$job2"), items(CODING_JOB_EVENTS_TABLE).map { it["jobId"]!!.s() }.toSet())
    }

    @Test
    fun `a new job with an event too large to store is refused alone, with nothing of it left`() = runBlocking {
        val result = push("jobs" to listOf(jobRow(job, events = listOf(event(1), event(2, wide), event(3)), diff = "diff"), jobRow(job2)))
        assertEquals(tooLarge("jobs", job), result.rejected)
        assertEquals(listOf(job2), items(CODING_JOBS_TABLE).map { it["jobId"]!!.s() })
        assertEquals(emptyList(), items(CODING_JOB_EVENTS_TABLE))

        assertEquals(emptyList(), push("jobs" to listOf(jobRow(job, events = listOf(event(1), event(2), event(3)), diff = "diff"))).codes())
        assertEquals("3", storedJob(job)!!["lastSeq"]!!.n())
        assertEquals("diff", audit.diff(audit.getJob(ada, job)!!))
    }

    @Test
    fun `a running job whose next event is too large stays as the last push left it, its end included`() = runBlocking {
        push("jobs" to listOf(jobRow(job, status = "running", events = listOf(event(1), event(2)))))
        val before = items(CODING_JOBS_TABLE) + items(CODING_JOB_EVENTS_TABLE)
        val result = push("jobs" to listOf(jobRow(job, events = listOf(event(2), event(3), event(4, wide)), diff = "diff")))
        assertEquals(tooLarge("jobs", job), result.rejected)
        assertEquals(before, items(CODING_JOBS_TABLE) + items(CODING_JOB_EVENTS_TABLE))
    }

    @Test
    fun `a running job whose end is too large beside what is stored stays as the last push left it, and a shorter end completes it`() = runBlocking {
        val half = "x".repeat(250_000)
        push("jobs" to listOf(jobRow(job, status = "running", events = listOf(event(1)), prompt = half)))
        val before = items(CODING_JOBS_TABLE) + items(CODING_JOB_EVENTS_TABLE)
        val result = push("jobs" to listOf(jobRow(job, answer = half, events = listOf(event(2), event(3)), diff = "d".repeat(900_000)), jobRow(job2)))
        assertEquals(tooLarge("jobs", job), result.rejected)
        assertEquals(before, (items(CODING_JOBS_TABLE) + items(CODING_JOB_EVENTS_TABLE)).filter { it["jobId"]!!.s().removePrefix("$ada#") == job })

        assertEquals(emptyList(), push("jobs" to listOf(jobRow(job, events = listOf(event(2), event(3)), diff = "diff"))).codes())
        assertEquals("finished", storedJob(job)!!["status"]!!.s())
        assertEquals("diff", audit.diff(audit.getJob(ada, job)!!))
        assertEquals(3, audit.events(audit.getJob(ada, job)!!).events.size)
    }

    @Test
    fun `a refused job takes back nothing of another account's job by the same id`() = runBlocking {
        push("jobs" to listOf(jobRow(job, status = "running", events = listOf(event(1), event(2)), diff = "theirs")), customerId = bob)
        val theirs = items(CODING_JOB_EVENTS_TABLE).toSet()
        assertEquals(tooLarge("jobs", job), push("jobs" to listOf(jobRow(job, events = listOf(event(1), event(2), event(3, wide))))).rejected)
        assertEquals(theirs, items(CODING_JOB_EVENTS_TABLE).toSet())
        assertEquals("2", storedJob(job, bob)!!["lastSeq"]!!.n())
        assertNull(storedJob(job))
    }

    @Test
    fun `a job's record keeps what the table can hold of it`() = runBlocking {
        val extra = ""","turns":3,"ratio":0.25,"huge":1e400,"nan":NaN,"digits":1234567890123456789012345678901234567890,"runId":7,"":"unnamed","ok":true"""
        assertEquals(emptyList(), push("jobs" to listOf(jobRow(job, extra = extra), jobRow(job2, extra = ""","runId":"""""))).codes())
        val fields = storedJob(job)!!
        assertEquals("3" to "0.25", fields["turns"]!!.n() to fields["ratio"]!!.n())
        assertEquals(true, fields["ok"]!!.bool())
        assertEquals("1234567890123456789012345678901234567900", fields["digits"]!!.n())
        assertEquals(emptySet(), fields.keys.intersect(setOf("huge", "nan", "runId", "")))
        assertNotNull(storedJob(job2))
        Unit
    }

    @Test
    fun `a message's cost that isn't a number the table holds is left out`() {
        val extra = listOf("NaN", "1e200", "0.25").map { ""","costUsd":$it""" }
        val result = push(
            "conversations" to listOf(conversation(c1)),
            "messages" to listOf(message(m1, c1, null, extra = extra[0]), message(m2, c1, m1, extra = extra[1]), message(m3, c1, m2, extra = extra[2])),
        )
        assertEquals(emptyList(), result.codes())
        assertEquals(mapOf(m1 to null, m2 to null, m3 to "0.25"), items(MESSAGE_TABLE).associate { it["messageId"]!!.s() to it["costUsd"]?.n() })
    }

    @Test
    fun `a refused push takes nothing back by the bare id, where another account may have an older job`() = runBlocking {
        val half = "x".repeat(250_000)
        val theirs = (1..3).map { seq -> mapOf("jobId" to s(job), "itemKey" to s("e#000000000$seq"), "seq" to AttributeValue.fromN("$seq"), "event" to s("{}")) }
        theirs.forEach { item -> DynamoDbLocal.client.putItem { it.tableName(CODING_JOB_EVENTS_TABLE).item(item) } }
        push("jobs" to listOf(jobRow(job, status = "running", events = listOf(event(1), event(2)), prompt = half)))
        val before = items(CODING_JOBS_TABLE).toSet() + items(CODING_JOB_EVENTS_TABLE)
        assertEquals(tooLarge("jobs", job), push("jobs" to listOf(jobRow(job, answer = half, events = listOf(event(3), event(4)), diff = "d".repeat(900_000)))).rejected)
        assertEquals(before, items(CODING_JOBS_TABLE).toSet() + items(CODING_JOB_EVENTS_TABLE))
    }

    @Test
    fun `a diff that comes in a push after the job's end is stored, once`() = runBlocking {
        push("jobs" to listOf(jobRow(job), jobRow(job2, status = "running")))
        push("jobs" to listOf(jobRow(job2)))
        for (diff in listOf("diff", "another")) {
            assertEquals(emptyList(), push("jobs" to listOf(jobRow(job, diff = diff), jobRow(job2, diff = diff))).codes())
            assertEquals(listOf("diff", "diff"), listOf(job, job2).map { audit.diff(audit.getJob(ada, it)!!) })
        }
    }

    private fun s(value: String) = AttributeValue.fromS(value)
}
