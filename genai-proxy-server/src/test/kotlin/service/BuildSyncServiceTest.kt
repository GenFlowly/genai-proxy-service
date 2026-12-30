package com.genflowly.service

import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.BUILD_CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CODING_JOBS_TABLE
import com.genflowly.DynamoDBConstants.CODING_JOB_EVENTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_AGENT_ID_KEY
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.MEMORY_ID_KEY
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.DynamoDBConstants.PINNED_AT_KEY
import com.genflowly.DynamoDBConstants.PROJECT_ID_KEY
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.DynamoDBConstants.SPACE_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.activity.coding.registerCodingJobRecordRoutes
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.MemoryMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.AttachmentRef
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.Space
import com.genflowly.models.SyncKind
import com.genflowly.models.api.CreateMemoryRequest
import com.genflowly.models.api.EditMemoryRequest
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.NewAgentNode
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryHistory
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.MemorySnapshot
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.ReadStamp
import com.genflowly.repository.SequenceClock
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.repository.UsageSyncRepository
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import kotlinx.coroutines.flow.toList
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import java.time.Instant
import java.util.Base64
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The Build sync over DynamoDB Local (the real conversation, project, sequence and audit
 * repositories) with the agent services over in-memory stores: what a push writes, how
 * conflicts resolve, what a pull answers, the Chat space beside the Build one, and that the
 * deletion repositories reach every synced row. The service's clock is the test's, so a pull's
 * Chat watermark can be moved; the rows' own stamps are DynamoDB Local's wall clock.
 */
@Tag("contract")
class BuildSyncServiceTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger {}
    private val cid = "CU-ada"
    private val sequence = BuildSyncSequenceRepository(ddb, logger, now = SequenceClock())
    private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
    private val projects = ProjectRepository(ddb, logger, sequence)
    private val audit = CodingAuditRepository(ddb, logger, { _, _ -> null })
    private val purge = PurgeRepository(ddb, logger)
    private val projectService = ProjectService(projects, conversations, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true))
    private val management = mockk<ConversationManagementService>().also { service ->
        coEvery { service.deleteConversation(any(), any()) } coAnswers {
            val id = firstArg<String>()
            val owner = secondArg<String>()
            // As the real one: a build row is numbered as its tombstone, a chat row is hidden by the purge.
            if (!conversations.tombstoneBuildConversation(owner, id, Instant.now().toString())) {
                if (conversations.getConversationRow(owner, id) == null) throw ForbiddenException(ConversationMessage.CONVERSATION_DELETE_FORBIDDEN)
                purge.deleteConversationRow(owner, id)
            }
            purge.deleteMessages(id)
            ConversationManagementService.DeleteResult.DELETED
        }
    }
    private val f = AgentSpecFixture()
    private val cache = FakeCacheVersions()
    private val memoryOps = MemoryOpLog(ddb, sequence)
    private val memories = MemoryRepository(ddb, logger, EntityVersionRepository(ddb, logger), ops = memoryOps)
    private val memoryService = MemoryService(memories, mockk(), mockk(relaxed = true), mockk(relaxed = true), projects, mockk(relaxed = true), com.genflowly.di.AppScope())
    private val usage = UsageSyncRepository(ddb)
    private var now: Instant = Instant.now()
    private val service = BuildSyncService(
        conversations, projects, projectService, management, f.graphRepo, f.graphService, f.specService, sequence, audit,
        clock = { now }, cacheVersions = cache.service,
        memorySync = MemorySyncService(memories, memoryService, memoryOps), usageSync = usage,
    )

    private val c1 = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
    private val c2 = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a02"
    private val c3 = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a03"
    private val p1 = "7f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01"
    private val a1 = "8f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c01"
    private val a2 = "8f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c02"
    private val m1 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d01"
    private val m2 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d02"
    private val m3 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d03"
    private val m4 = "9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d04"
    private val job = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"

    private val base: Instant = Instant.now().minusSeconds(3600)
    private fun at(seconds: Long): String = base.plusSeconds(seconds).toString()

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PROJECTS_TABLE, CUSTOMER_PREFERENCES_TABLE, CODING_JOBS_TABLE, CODING_JOB_EVENTS_TABLE,
            SHARED_CONVERSATIONS_TABLE, CONTEXT_SNAPSHOTS_TABLE, CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_USAGE_TABLE, PURGE_JOBS_TABLE,
        )
    }

    private val mem1 = "MEM#4f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e01"
    private val mem2 = "MEM#4f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e02"
    private val mac = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"

    /** A Mac's operation id for the moment [createdAt], as the Mac's log keys it. */
    private fun opId(createdAt: String, suffix: String = "01") = "MEMOP#%013d#5f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5f$suffix".format(Instant.parse(createdAt).toEpochMilli())

    private fun memOp(
        op: String, target: String, createdAt: String, type: String, text: String? = null,
        placements: String = """[{"projectId":null,"kind":"CORE"}]""", id: String = opId(createdAt), extra: String = "",
    ) = """{"id":"$id","op":"$op","target":"$target","version":1,"type":"$type","createdAt":"$createdAt",
            ${text?.let { "\"text\":\"$it\"," } ?: ""}"placements":$placements,"kind":"CORE"$extra}"""

    private fun usageRow(seq: Int, usageDate: String, counters: String) = """{"seq":$seq,"usageDate":"$usageDate","counters":$counters}"""

    private suspend fun versions(memoryId: String) = MemoryHistory.changesOf(memories.versionsOf(memoryId))
    private suspend fun pullOps(cursor: String?) = service.pull(cid, cursor, 50, kinds = setOf(SyncKind.MEMORY_OPS))
    private fun JsonObject.ops() = this["memoryOps"]!!.jsonArray.map { it.jsonObject }
    private fun JsonObject.opSummary() = ops().map { "${it.field("op")}:${it.field("target")}:${it.field("type")}" }
    private suspend fun rollup(usageDate: String) = UsageRollupRepository(ddb, logger).queryRange(cid, "2026-12-01", "2026-12-31").single { "${it.date}#${it.category.storageKey}#${it.vendor}#${it.dim3}" == usageDate }.metrics

    private fun body(vararg tables: Pair<String, List<String>>): JsonObject =
        Json.parseToJsonElement("{" + tables.joinToString(",") { (table, rows) -> "\"$table\":[${rows.joinToString(",")}]" } + "}").jsonObject

    private fun conversation(
        id: String, title: String?, updatedAt: String, projectId: String? = null, agentId: String? = null, lastReadAt: String? = null, space: String? = null,
    ) = """{"id":"$id","title":${title?.let { "\"$it\"" } ?: "null"},"projectId":${projectId?.let { "\"$it\"" } ?: "null"},
            "agentId":${agentId?.let { "\"$it\"" } ?: "null"},"lastReadAt":${lastReadAt?.let { "\"$it\"" } ?: "null"},${spaceField(space)}
            "createdAt":"${at(0)}","updatedAt":"$updatedAt"}"""

    /** What another device's rename of [id] stores. */
    private suspend fun renamed(id: String, title: String, space: Space, projectId: String? = null) = assertTrue(
        conversations.upsertSyncedConversation(
            cid,
            ConversationRepository.SyncedConversation(
                id, title, projectId, lastReadAt = null, agentId = null, client = "REACT_APP",
                createdAt = at(0), updatedAt = Instant.now().toString(), space = space,
            ),
        )
    )

    private fun spaceField(space: String?) = space?.let { "\"space\":\"$it\"," } ?: ""

    private fun message(id: String, conversationId: String, parent: String?, role: String = "user", text: String = "Hello $id", createdAt: String = at(10)) =
        """{"id":"$id","conversationId":"$conversationId","role":"$role","text":"$text","previousMessageId":${parent?.let { "\"$it\"" } ?: "null"},
            "createdAt":"$createdAt","aiConfig":[{"aiVendor":"CLAUDE","model":"claude-haiku"}]}"""

    private fun project(id: String, name: String, updatedAt: String, space: String? = null) =
        """{"id":"$id",${spaceField(space)}"name":"$name","createdAt":"${at(0)}","updatedAt":"$updatedAt"}"""
    private fun pin(id: String, pinnedAt: String?, updatedAt: String, space: String? = null) =
        """{"id":"$id",${spaceField(space)}"pinnedAt":${pinnedAt?.let { "\"$it\"" } ?: "null"},"updatedAt":"$updatedAt"}"""
    private fun tombstone(table: String, id: String, deletedAt: String = at(100), space: String? = null) =
        """{"table":"$table","id":"$id",${spaceField(space)}"deletedAt":"$deletedAt"}"""

    private fun codingSpec(name: String = "Fixer", withAnswer: Boolean = false) = buildString {
        append("""{"specVersion":1,"name":"$name","category":"code","steps":[""")
        val output = if (withAnswer) "coding_result" else "generated_response"
        append("""{"id":"code","type":"CODING_AGENT","name":"Code","config":{"agent":"claude-code","workspace":"repo","input_template":"{original_query}","output_key":"$output"}}""")
        if (withAnswer) append(""",{"id":"answer","type":"RESPONSE_GENERATOR","name":"Answer","config":{"output_key":"generated_response","input_template":"{coding_result}"}}""")
        append("""],"routes":[{"from":"START","to":"code"},""")
        if (withAnswer) append("""{"from":"code","to":"answer"},{"from":"answer","to":"END"}]}""") else append("""{"from":"code","to":"END"}]}""")
    }

    private fun agent(id: String, updatedAt: String, spec: String = codingSpec()) = """{"id":"$id","updatedAt":"$updatedAt","spec":$spec}"""

    private suspend fun row(id: String, owner: String = cid) = conversations.getConversationRow(owner, id)
    private suspend fun sequences(conversationId: String) = conversations.storedMessages(conversationId).associate { it.messageId to it.sequence }
    private fun JsonObject.ids(table: String) = this[table]!!.jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content }
    private fun JsonObject.rows(table: String) = this[table]!!.jsonArray.map { it.jsonObject }
    private fun JsonObject.field(name: String) = this[name]?.jsonPrimitive?.content
    private fun JsonObject.tombstones() = rows("tombstones").map { "${it.field("table")}:${it.field("id")}" }.toSet()
    private fun JsonObject.cursor() = this["cursor"]!!.jsonPrimitive.content
    private fun JsonObject.hasMore() = this["hasMore"]!!.jsonPrimitive.content.toBoolean()

    // ─── Memories: operations both ways ───────────────────────────────────────

    @Test
    fun `memory operations apply once, in the order they happened, as versions with the operation's cause`() = runBlocking {
        val body = body("memoryOps" to listOf(
            memOp("SET_TEXT", mem1, at(20), "EDITED_BY_YOU", text = "Prefers tea.", id = opId(at(20), "02"), extra = ",\"previousText\":\"Likes tea.\""),
            memOp("CREATE", mem1, at(10), "LEARNED", text = "Likes tea.", extra = ",\"sourceType\":\"CONVERSATION\",\"conversationId\":\"$c1\",\"reason\":\"Said so\""),
        ))
        val result = service.push(cid, body)
        assertEquals(emptyList(), result.rejected)

        val memory = assertNotNull(memories.getMemory(cid, mem1))
        assertEquals("Prefers tea." to 2, memory.text to memory.version)
        assertEquals(at(20), memory.updatedAt)
        val history = versions(mem1)
        assertEquals(listOf("LEARNED" to "Likes tea.", "EDITED_BY_YOU" to "Prefers tea."), history.map { it.type.name to it.text })
        assertEquals(c1 to "Said so", history.first().conversationId to history.first().reason)
        assertEquals(1L, cache.of(cid, Resource.MEMORIES))

        // The same push again finds both operations taken.
        val again = service.push(cid, body)
        assertEquals(emptyList(), again.rejected)
        assertEquals(2, memories.getMemory(cid, mem1)!!.version)
        assertEquals(2, versions(mem1).size)
        assertEquals(1L, cache.of(cid, Resource.MEMORIES))
    }

    @Test
    fun `two edits of one memory that crossed keep the later text, and both texts in the history`() = runBlocking {
        service.push(cid, body("memoryOps" to listOf(memOp("CREATE", mem1, at(10), "ADDED_BY_YOU", text = "Report due Friday."))))
        memoryService.editMemory(cid, mem1, EditMemoryRequest("Report due Monday.", baseVersion = 1))
        val edited = memories.getMemory(cid, mem1)!!

        // A Mac's edit from before the cloud's: the cloud's text stands, the Mac's enters the history.
        val stale = service.push(cid, body("memoryOps" to listOf(
            memOp("SET_TEXT", mem1, at(30), "EDITED_BY_YOU", text = "Report due Thursday.", id = opId(at(30), "03")),
        )))
        assertEquals(emptyList(), stale.rejected)
        val kept = memories.getMemory(cid, mem1)!!
        assertEquals("Report due Monday." to 4, kept.text to kept.version)
        assertEquals(edited.updatedAt, kept.updatedAt)
        assertEquals(
            listOf("Report due Friday.", "Report due Monday.", "Report due Thursday.", "Report due Monday."),
            memories.versionsOf(mem1).map { MemorySnapshot.decode(it.snapshot)!!.text },
        )
        assertEquals(listOf("ADDED_BY_YOU", "EDITED_BY_YOU", "EDITED_BY_YOU", "EDITED_BY_YOU"), versions(mem1).map { it.type.name })

        // A Mac's edit from after it wins.
        val later = Instant.now().plusSeconds(2).toString()
        service.push(cid, body("memoryOps" to listOf(memOp("SET_TEXT", mem1, later, "EDITED_BY_YOU", text = "Report due Tuesday.", id = opId(later, "04")))))
        assertEquals("Report due Tuesday." to 5, memories.getMemory(cid, mem1)!!.let { it.text to it.version })
    }

    @Test
    fun `a DELETE wins only when it is later than the memory's last change, and an edit after it is refused`() = runBlocking {
        service.push(cid, body("memoryOps" to listOf(memOp("CREATE", mem1, at(10), "LEARNED", text = "Likes tea."))))

        val older = service.push(cid, body("memoryOps" to listOf(memOp("DELETE", mem1, at(5), "REMOVED_BY_YOU", id = opId(at(5), "05")))))
        assertEquals(emptyList(), older.rejected)
        assertNotNull(memories.getMemory(cid, mem1))

        val delete = body("memoryOps" to listOf(memOp("DELETE", mem1, at(20), "REMOVED_BY_YOU", id = opId(at(20), "06"))))
        assertEquals(emptyList(), service.push(cid, delete).rejected)
        assertNull(memories.getMemory(cid, mem1))
        assertEquals(emptyList(), service.push(cid, delete).rejected)

        val edit = service.push(cid, body("memoryOps" to listOf(memOp("SET_TEXT", mem1, at(30), "EDITED_BY_YOU", text = "Likes coffee.", id = opId(at(30), "07")))))
        assertEquals(
            listOf(BuildSyncService.Rejected("memoryOps", opId(at(30), "07"), SyncMessage.SYNC_BAD_ROW, mapOf("table" to "memoryOps", "field" to "target"))),
            edit.rejected,
        )
        assertNull(memories.getMemory(cid, mem1))
    }

    @Test
    fun `a row that isn't an operation is refused by its field, the rest apply`() = runBlocking {
        val result = service.push(cid, body("memoryOps" to listOf(
            memOp("CREATE", mem1, at(10), "LEARNED", text = "Likes tea."),
            memOp("CREATE", mem2, at(11), "LEARNED", text = "   ", id = opId(at(11), "08")),
            """{"id":"not-an-op","op":"CREATE","target":"$mem2","version":1,"type":"LEARNED","createdAt":"${at(12)}","text":"x","placements":[]}""",
            memOp("CREATE", mem2, at(13), "LEARNED", text = "x", placements = "[]", id = opId(at(13), "09")),
        )))
        assertEquals(
            listOf("not-an-op" to "id", opId(at(11), "08") to "text", opId(at(13), "09") to "placements"),
            result.rejected.map { it.id to it.params["field"] },
        )
        assertNotNull(memories.getMemory(cid, mem1))
        assertNull(memories.getMemory(cid, mem2))
    }

    @Test
    fun `a cloud change to a memory enters the feed as an operation, after the first pull's CREATE per live memory`() = runBlocking {
        val first = memoryService.createMemory(cid, CreateMemoryRequest("Likes tea.", MemoryKind.CORE))
        val second = memoryService.createMemory(cid, CreateMemoryRequest("Reads at night.", MemoryKind.EPISODIC))

        // A 0.4.x pull carries no memory operations at all; the first pull that asks gets the whole state as CREATEs.
        assertNull(service.pull(cid, null, 50)["memoryOps"])
        val page = pullOps(null)
        assertEquals(listOf(first.memoryId, second.memoryId).sorted().map { "CREATE:$it:ADDED_BY_YOU" }, page.opSummary())
        assertEquals("Likes tea." to "CORE", page.ops().single { it.field("target") == first.memoryId }.let { it.field("text") to it.field("kind") })
        assertEquals(emptyList(), pullOps(page.cursor()).ops())

        memoryService.editMemory(cid, first.memoryId, EditMemoryRequest("Likes green tea.", baseVersion = 1))
        memoryService.deleteMemory(cid, second.memoryId)
        val changes = pullOps(page.cursor())
        assertEquals(listOf("SET_TEXT:${first.memoryId}:EDITED_BY_YOU", "DELETE:${second.memoryId}:REMOVED_BY_YOU"), changes.opSummary())
        val edit = changes.ops().first()
        assertEquals("Likes green tea." to "Likes tea.", edit.field("text") to edit.field("previousText"))
        assertEquals("2", edit.field("version"))
        assertTrue(edit.field("id")!!.startsWith("MEMOP#"))
        assertNull(changes.ops().last()["text"])
        assertEquals(emptyList(), pullOps(changes.cursor()).ops())
    }

    @Test
    fun `a Mac with a cursor from before memory operations gets the memory history once, and a push's cursor keeps it`() = runBlocking {
        val before = service.pull(cid, null, 50).cursor()
        val memory = memoryService.createMemory(cid, CreateMemoryRequest("Likes tea.", MemoryKind.CORE))

        val history = pullOps(before)
        assertEquals(listOf("CREATE:${memory.memoryId}:ADDED_BY_YOU"), history.opSummary())
        memoryService.editMemory(cid, memory.memoryId, EditMemoryRequest("Likes green tea.", baseVersion = 1))
        assertEquals(listOf("SET_TEXT:${memory.memoryId}:EDITED_BY_YOU"), pullOps(history.cursor()).opSummary())

        // A push from a Mac that speaks memory operations answers a cursor that remembers the history; one that doesn't, doesn't.
        val speaking = service.push(cid, body("memoryOps" to emptyList())).cursor
        assertEquals(emptyList(), pullOps(speaking).ops())
        val silent = service.push(cid, body("pins" to emptyList())).cursor
        assertEquals(listOf("CREATE:${memory.memoryId}:ADDED_BY_YOU"), pullOps(silent).opSummary())
    }

    @Test
    fun `the account purge takes the applied operations with the memories`() = runBlocking {
        service.push(cid, body("memoryOps" to listOf(memOp("CREATE", mem1, at(10), "LEARNED", text = "Likes tea."))))
        assertTrue(memoryOps.applied(cid, opId(at(10))))
        purge.deleteCustomerPartition(cid, CUSTOMER_MEMORY_TABLE, MEMORY_ID_KEY)
        assertFalse(memoryOps.applied(cid, opId(at(10))))
        assertEquals(emptyList(), memories.memories(cid).toList())
    }

    // ─── Usage: exactly once, additive ────────────────────────────────────────

    @Test
    fun `usage rows add to the rollup once each by the Mac's number, and a retry adds nothing`() = runBlocking {
        val day = "2026-12-24#llm#CLAUDE#claude-haiku"
        // A rollup the cloud already has for the day: the Mac's rows add to it, never replace it.
        ddb.updateItem(
            UpdateItemRequest.builder().tableName(CUSTOMER_USAGE_TABLE)
                .key(mapOf("customerId" to AttributeValue.builder().s(cid).build(), "usageDate" to AttributeValue.builder().s(day).build()))
                .updateExpression("SET category = :c, vendor = :v, dim3 = :d ADD requestCount :one, costUsd :cost")
                .expressionAttributeValues(mapOf(
                    ":c" to AttributeValue.builder().s("llm").build(), ":v" to AttributeValue.builder().s("CLAUDE").build(),
                    ":d" to AttributeValue.builder().s("claude-haiku").build(), ":one" to AttributeValue.builder().n("1").build(),
                    ":cost" to AttributeValue.builder().n("0.5").build(),
                )).build()
        )
        val rows = listOf(
            usageRow(2, day, """{"requestCount":1,"inputTokens":300,"costUsd":0.25}"""),
            usageRow(1, day, """{"requestCount":1,"inputTokens":100,"outputTokens":50}"""),
        )
        val result = service.push(cid, body("usage" to rows), deviceId = mac)
        assertEquals(emptyList(), result.rejected)
        assertEquals(2L, result.usageSeq)
        assertEquals(mapOf("requestCount" to 3.0, "inputTokens" to 400.0, "outputTokens" to 50.0, "costUsd" to 0.75), rollup(day))

        // The same rows again, and an older one: nothing added.
        val retry = service.push(cid, body("usage" to rows + usageRow(1, day, """{"inputTokens":999}""")), deviceId = mac)
        assertEquals(2L, retry.usageSeq)
        assertEquals(400.0, rollup(day)["inputTokens"])

        // The next row counts; a refused row doesn't move the number, and the one after it does. Another Mac has its own number.
        val next = service.push(cid, body("usage" to listOf(
            usageRow(3, day, """{"inputTokens":10}"""),
            usageRow(4, "2026-12-24#attic#X#y", """{"inputTokens":10}"""),
            usageRow(5, day, """{"inputTokens":"ten"}"""),
            usageRow(6, "2026-12-24#llm#CLAUDE#claude-sonnet", """{"inputTokens":7}"""),
        )), deviceId = mac)
        assertEquals(listOf("4" to "usageDate", "5" to "counters"), next.rejected.map { it.id to it.params["field"] })
        assertEquals(6L, next.usageSeq)
        assertEquals(410.0, rollup(day)["inputTokens"])
        assertEquals(7.0, rollup("2026-12-24#llm#CLAUDE#claude-sonnet")["inputTokens"])
        assertEquals(1L, service.push(cid, body("usage" to listOf(usageRow(1, day, """{"inputTokens":1}"""))), deviceId = "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f").usageSeq)
        assertEquals(411.0, rollup(day)["inputTokens"])

        // Without a Mac behind the push, usage has no number to go by.
        val anonymous = service.push(cid, body("usage" to listOf(usageRow(7, day, """{"inputTokens":1}"""))))
        assertEquals(listOf("7" to "deviceId"), anonymous.rejected.map { it.id to it.params["field"] })
        assertNull(anonymous.usageSeq)
        assertEquals(411.0, rollup(day)["inputTokens"])
    }

    // ─── Rows, ownership, order ───────────────────────────────────────────────

    @Test
    fun `a push stores the Mac's rows under the account in the build space, and only the account pulls them`() = runBlocking {
        val result = service.push(cid, body(
            "projects" to listOf(project(p1, "Website", at(1))),
            "conversations" to listOf(conversation(c1, "Fix the build", at(2), projectId = p1, agentId = "bundled:claude-code", lastReadAt = at(3))),
            "pins" to listOf(pin(c1, at(2), at(2))),
            "messages" to listOf(message(m1, c1, null), message(m2, c1, m1, role = "assistant")),
        ))
        assertEquals(emptyList(), result.rejected)
        assertEquals(emptyList(), result.clamped)

        val stored = assertNotNull(row(c1))
        assertEquals("build", stored[SPACE_KEY]?.s())
        assertEquals(cid, stored[BUILD_CUSTOMER_ID_KEY]?.s())
        assertEquals("Fix the build", stored["title"]?.s())
        assertEquals(p1, stored[PROJECT_ID_KEY]?.s())
        assertEquals("bundled:claude-code", stored[CONVERSATION_AGENT_ID_KEY]?.s())
        assertEquals(at(2), stored[PINNED_AT_KEY]?.s())
        assertEquals(at(2), stored[SYNC_UPDATED_AT_KEY]?.s())
        assertNotNull(stored[SYNC_SEQ_KEY]?.n())
        assertEquals(mapOf(m1 to 1, m2 to 2), sequences(c1))
        assertEquals(setOf("CLAUDE"), stored["vendors"]?.ss()?.toSet())
        assertEquals(listOf("Website"), projects.getProjects(cid).map { it.name })
        assertEquals(Space.BUILD, projects.getProjects(cid).single().space)

        val mine = service.pull(cid, null, 50)
        assertEquals(listOf(c1), mine.ids("conversations"))
        assertEquals(listOf(m1, m2), mine.ids("messages"))
        assertEquals(listOf(p1), mine.ids("projects"))
        val theirs = service.pull("CU-grace", null, 50)
        assertEquals(emptyList(), theirs.ids("conversations"))
        assertEquals(emptyList(), theirs.ids("messages"))
        assertEquals(emptyList(), theirs.ids("projects"))
    }

    @Test
    fun `an id that isn't a UUID refuses the whole push before anything is written`() = runBlocking {
        val e = assertFailsWith<InvalidInputException> {
            service.push(cid, body("conversations" to listOf(conversation(c1, "Ok", at(1))), "messages" to listOf(message("../etc", c1, null))))
        }
        assertEquals(SyncMessage.SYNC_BAD_ID, e.serverMessage)
        assertEquals(mapOf("id" to "../etc", "table" to "messages"), e.params)
        assertNull(row(c1))
    }

    @Test
    fun `a message named by content, a v3 id with a v3 parent, is applied and pulled back`() = runBlocking {
        val prompt = MessageIds.userMessageId(c1, "fix it", null, emptyList(), emptyList())
        val reply = MessageIds.responseMessageId(prompt, AIVendor.CLAUDE)
        assertEquals('3', prompt[14])
        assertEquals('3', reply[14])
        val result = service.push(cid, body(
            "conversations" to listOf(conversation(c1, "Fix the build", at(2))),
            "messages" to listOf(message(prompt, c1, null, text = "fix it"), message(reply, c1, prompt, role = "assistant", text = "done")),
        ))
        assertEquals(emptyList(), result.rejected)
        assertEquals(mapOf(prompt to 1, reply to 2), sequences(c1))
        assertEquals(listOf(prompt, reply), service.pull(cid, null, 50).ids("messages"))
    }

    @Test
    fun `a v3 id is refused everywhere but messages, since v4 is how a client id is told from a server one`() = runBlocking {
        val v3 = MessageIds.userMessageId(c1, "fix it", null, emptyList(), emptyList())
        for ((table, rows) in listOf(
            "agents" to listOf(agent(v3, at(1))),
            "parts" to listOf("""{"id":"$v3","updatedAt":"${at(1)}"}"""),
            "instructions" to listOf("""{"id":"$v3","updatedAt":"${at(1)}"}"""),
            "conversations" to listOf(conversation(v3, "Ok", at(1))),
        )) {
            val e = assertFailsWith<InvalidInputException>(table) { service.push(cid, body(table to rows)) }
            assertEquals(SyncMessage.SYNC_BAD_ID, e.serverMessage, table)
            assertEquals(mapOf("id" to v3, "table" to table), e.params, table)
        }
    }

    @Test
    fun `the pull answers the history page by page, then the changes in sequence order without repeats`() = runBlocking {
        service.push(cid, body(
            "conversations" to listOf(conversation(c1, "One", at(1)), conversation(c2, "Two", at(2)), conversation(c3, "Three", at(3))),
            "messages" to listOf(message(m1, c1, null), message(m2, c2, null), message(m3, c3, null)),
        ))
        val first = service.pull(cid, null, 2)
        assertEquals(2, first.ids("conversations").size)
        assertTrue(first.hasMore())
        val second = service.pull(cid, first.cursor(), 2)
        assertEquals(1, second.ids("conversations").size)
        assertEquals(false, second.hasMore())
        assertEquals(setOf(c1, c2, c3), (first.ids("conversations") + second.ids("conversations")).toSet())
        assertEquals(setOf(m1, m2, m3), (first.ids("messages") + second.ids("messages")).toSet())
        val settled = service.pull(cid, second.cursor(), 50)
        assertEquals(emptyList(), settled.ids("conversations"))
        assertEquals(emptyList(), settled.ids("messages"))

        // Changes after the cursor come in the order they were numbered, one page at a time.
        service.push(cid, body("conversations" to listOf(conversation(c3, "Three renamed", at(30)))))
        service.push(cid, body("messages" to listOf(message(m4, c1, m1, role = "assistant"))))
        val pageOne = service.pull(cid, settled.cursor(), 1)
        assertEquals(listOf(c3), pageOne.ids("conversations"))
        assertEquals(emptyList(), pageOne.ids("messages"))
        assertTrue(pageOne.hasMore())
        val pageTwo = service.pull(cid, pageOne.cursor(), 1)
        assertEquals(listOf(c1), pageTwo.ids("conversations"))
        assertEquals(listOf(m4), pageTwo.ids("messages"))
        var last = pageTwo
        while (last.hasMore()) {
            last = service.pull(cid, last.cursor(), 1)
            assertEquals(emptyList(), last.ids("conversations"))
        }
        val quiet = service.pull(cid, last.cursor(), 50)
        assertEquals(emptyList(), quiet.ids("conversations"))
        assertEquals(emptyList(), quiet.ids("messages"))
        assertEquals(last.cursor(), quiet.cursor())
    }

    @Test
    fun `a cursor of another account is refused`() = runBlocking<Unit> {
        service.push(cid, body("conversations" to listOf(conversation(c1, "One", at(1)), conversation(c2, "Two", at(2)))))
        val page = service.pull(cid, null, 1)
        assertTrue(page.hasMore())
        val e = assertFailsWith<InvalidInputException> { service.pull("CU-grace", page.cursor(), 1) }
        assertEquals(SyncMessage.SYNC_CURSOR_INVALID, e.serverMessage)
        assertFailsWith<InvalidInputException> { service.pull(cid, "not-a-cursor", 1) }
    }

    @Test
    fun `a conversation the server made and a reply it wrote are numbered and pulled`() = runBlocking {
        val cursor = service.pull(cid, null, 50).cursor()
        val serverRun = Conversation(customerId = cid, client = "REACT_APP", space = Space.BUILD)
        conversations.createConversation(serverRun)
        val reply = Message(
            conversationId = serverRun.conversationId, text = "Done.", client = "REACT_APP", role = "assistant", customerId = cid,
            sequence = 1, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude-haiku")), previousMessageId = "",
        )
        conversations.createMessage(reply)
        conversations.recordBuildMessages(cid, serverRun.conversationId, listOf(reply.messageId))

        val page = service.pull(cid, cursor, 50)
        assertEquals(listOf(serverRun.conversationId), page.ids("conversations"))
        assertEquals(listOf(reply.messageId), page.ids("messages"))
    }

    // ─── Conflicts ────────────────────────────────────────────────────────────

    @Test
    fun `titles, projects and read marks are last-writer-wins by updatedAt, both ways`() = runBlocking {
        service.push(cid, body("conversations" to listOf(conversation(c1, "A", at(10), lastReadAt = at(10)))))
        service.push(cid, body("conversations" to listOf(conversation(c1, "B", at(5), lastReadAt = at(5)))))
        assertEquals("A", row(c1)!!["title"]?.s())
        assertEquals(at(10), row(c1)!!["lastReadAt"]?.s())
        service.push(cid, body("projects" to listOf(project(p1, "Website", at(1))), "conversations" to listOf(conversation(c1, "C", at(20), projectId = p1))))
        assertEquals("C", row(c1)!!["title"]?.s())
        assertEquals(p1, row(c1)!![PROJECT_ID_KEY]?.s())

        // Another device's edit moves the clock to now: an older Mac edit loses, a newer one wins.
        renamed(c1, "Server", Space.BUILD, projectId = p1)
        service.push(cid, body("conversations" to listOf(conversation(c1, "Mac, older", at(30)))))
        assertEquals("Server", row(c1)!!["title"]?.s())
        service.push(cid, body("conversations" to listOf(conversation(c1, "Mac, newer", Instant.now().plusSeconds(60).toString()))))
        assertEquals("Mac, newer", row(c1)!!["title"]?.s())

        service.push(cid, body("projects" to listOf(project(p1, "Renamed early", at(0)))))
        assertEquals("Website", projects.getProject(cid, p1)!!.name)
        service.push(cid, body("projects" to listOf(project(p1, "Renamed late", at(2)))))
        assertEquals("Renamed late", projects.getProject(cid, p1)!!.name)
    }

    @Test
    fun `pins are last-writer-wins by their own clock`() = runBlocking {
        service.push(cid, body("conversations" to listOf(conversation(c1, "A", at(1))), "pins" to listOf(pin(c1, at(10), at(10)))))
        service.push(cid, body("pins" to listOf(pin(c1, null, at(5)))))
        assertEquals(at(10), row(c1)!![PINNED_AT_KEY]?.s())
        service.push(cid, body("pins" to listOf(pin(c1, null, at(20)))))
        assertNull(row(c1)!![PINNED_AT_KEY])
        conversations.pinConversation(c1, cid)
        service.push(cid, body("pins" to listOf(pin(c1, null, at(30)))))
        assertNotNull(row(c1)!![PINNED_AT_KEY])
        val missing = service.push(cid, body("pins" to listOf(pin(c2, at(1), at(1)))))
        assertEquals(listOf(BuildSyncService.Rejected("pins", c2, SyncMessage.SYNC_UNKNOWN_CONVERSATION)), missing.rejected)
    }

    @Test
    fun `a message lands after its parent, and after a newer sibling`() = runBlocking {
        service.push(cid, body("conversations" to listOf(conversation(c1, "A", at(1))), "messages" to listOf(message(m1, c1, null), message(m2, c1, m1))))
        assertEquals(mapOf(m1 to 1, m2 to 2), sequences(c1))
        service.push(cid, body("messages" to listOf(message(m3, c1, m1, role = "assistant"))))
        assertEquals(3, sequences(c1)[m3])
        service.push(cid, body("messages" to listOf(message(m4, c1, m2))))
        assertEquals(4, sequences(c1)[m4])
        val stored = conversations.getMessage(c1, m3)!!
        assertEquals(m1, stored.previousMessageId)
        assertEquals(at(10), stored.createdAt)
    }

    @Test
    fun `a message's attachments cross as references, come back on the pull, and a key outside the account refuses the row`() = runBlocking {
        val key = "customers/$cid/attachments/9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e01"
        val refs = """[{"attachmentId":"9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e01","s3Key":"$key","mediaType":"image/png","filename":null}]"""
        val theirs = """[{"attachmentId":"x","s3Key":"customers/CU-other/attachments/x","mediaType":"image/png"}]"""
        val result = service.push(cid, body(
            "conversations" to listOf(conversation(c1, "A", at(1))),
            "messages" to listOf(
                message(m1, c1, null).replace(""","text":""", ""","attachments":$refs,"text":"""),
                message(m2, c1, m1).replace(""","text":""", ""","attachments":$theirs,"text":"""),
            ),
        ))
        assertEquals(listOf(BuildSyncService.Rejected("messages", m2, SyncMessage.SYNC_BAD_ROW, mapOf("table" to "messages", "field" to "attachments"))), result.rejected)
        val stored = conversations.getMessage(c1, m1)!!
        assertEquals(listOf(key), stored.attachments.map { it.s3Key })
        assertEquals("image/png", stored.attachments.single().mediaType)
        assertNull(conversations.getMessage(c1, m2))

        val pulled = pullAll(null, 50).rows("messages").single { it.field("id") == m1 }
        val attachment = pulled["attachments"]!!.jsonArray.single().jsonObject
        assertEquals(key, attachment.field("s3Key"))
        assertEquals("9f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e01", attachment.field("attachmentId"))
    }

    @Test
    fun `a child listed before its parent waits for it, and a parent the server never gets refuses the child alone`() = runBlocking {
        val orphanParent = UUID.randomUUID().toString()
        val result = service.push(cid, body(
            "conversations" to listOf(conversation(c1, "A", at(1))),
            "messages" to listOf(message(m2, c1, m1), message(m1, c1, null), message(m3, c1, orphanParent), message(m4, c2, null)),
        ))
        assertEquals(
            setOf(
                BuildSyncService.Rejected("messages", m3, SyncMessage.SYNC_UNKNOWN_PARENT),
                BuildSyncService.Rejected("messages", m4, SyncMessage.SYNC_UNKNOWN_CONVERSATION),
            ),
            result.rejected.toSet(),
        )
        assertEquals(mapOf(m1 to 1, m2 to 2), sequences(c1))
    }

    @Test
    fun `a tombstone wins over the same push's edits and over later ones, and the pull carries it`() = runBlocking {
        service.push(cid, body("projects" to listOf(project(p1, "Website", at(1))), "conversations" to listOf(conversation(c1, "A", at(1))), "messages" to listOf(message(m1, c1, null))))
        val cursor = service.pull(cid, null, 50).cursor()
        val result = service.push(cid, body(
            "tombstones" to listOf(tombstone("conversations", c1), tombstone("projects", p1)),
            "conversations" to listOf(conversation(c1, "Renamed", at(50))),
            "messages" to listOf(message(m2, c1, m1)),
            "projects" to listOf(project(p1, "Renamed", at(50))),
        ))
        assertEquals(listOf(BuildSyncService.Rejected("messages", m2, SyncMessage.SYNC_UNKNOWN_CONVERSATION)), result.rejected)
        val stored = assertNotNull(row(c1))
        assertNotNull(stored[ARCHIVED_AT_KEY])
        assertNull(stored["title"])
        assertEquals(emptyList(), conversations.storedMessages(c1))
        assertNull(projects.getProject(cid, p1))

        service.push(cid, body("conversations" to listOf(conversation(c1, "Back?", at(60)))))
        assertNull(row(c1)!!["title"])
        service.push(cid, body("projects" to listOf(project(p1, "Back?", at(60)))))
        assertNull(projects.getProject(cid, p1))

        val page = service.pull(cid, cursor, 50)
        assertEquals(emptyList(), page.ids("conversations"))
        assertEquals(emptyList(), page.ids("projects"))
        assertEquals(setOf("conversations:$c1", "projects:$p1"), page["tombstones"]!!.jsonArray.map { it.jsonObject }.map { "${it["table"]!!.jsonPrimitive.content}:${it["id"]!!.jsonPrimitive.content}" }.toSet())
        val tombstoneOfNothing = service.push(cid, body("tombstones" to listOf(tombstone("conversations", c3), tombstone("projects", "PRJ000000000000"))))
        assertEquals(emptyList(), tombstoneOfNothing.rejected)
    }

    @Test
    fun `the same push twice changes nothing`() = runBlocking {
        val push = body(
            "agents" to listOf(agent(a1, at(1))),
            "projects" to listOf(project(p1, "Website", at(1))),
            "conversations" to listOf(conversation(c1, "A", at(2), projectId = p1, agentId = a1)),
            "pins" to listOf(pin(c1, at(2), at(2))),
            "messages" to listOf(message(m1, c1, null), message(m2, c1, m1)),
        )
        val first = service.push(cid, push)
        val taken = sequence.current(cid)
        val versions = f.versionStore.versions.size
        val second = service.push(cid, push)
        assertEquals(emptyList(), second.rejected)
        assertEquals(first.agentIds, second.agentIds)
        assertEquals(taken, sequence.current(cid))
        assertEquals(versions, f.versionStore.versions.size)
        assertEquals(mapOf(m1 to 1, m2 to 2), sequences(c1))
        assertEquals(1, f.graphs.size)
        assertEquals(first.cursor, second.cursor)
    }

    @Test
    fun `a time ahead of the server's clock is clamped to now and the clamp returned`() = runBlocking {
        val ahead = Instant.now().plusSeconds(3600).toString()
        val result = service.push(cid, body("conversations" to listOf(conversation(c1, "A", ahead)), "projects" to listOf(project(p1, "P", ahead))))
        assertEquals(setOf("conversations:$c1", "projects:$p1"), result.clamped.map { "${it.table}:${it.id}" }.toSet())
        val kept = Instant.parse(result.clamped.first { it.table == "conversations" }.updatedAt)
        assertTrue(kept.isBefore(Instant.now().plusSeconds(60)))
        assertEquals(kept.toString(), row(c1)!![SYNC_UPDATED_AT_KEY]?.s())
        val within = Instant.now().plusSeconds(120).toString()
        assertEquals(emptyList(), service.push(cid, body("conversations" to listOf(conversation(c2, "B", within)))).clamped)
        assertEquals(within, row(c2)!![SYNC_UPDATED_AT_KEY]?.s())
    }

    // ─── Agents ───────────────────────────────────────────────────────────────

    @Test
    fun `a new agent is created through the commit path as a Code agent with a first version, and conversations may name it`() = runBlocking {
        val result = service.push(cid, body(
            "agents" to listOf(agent(a1, at(1))),
            "conversations" to listOf(
                conversation(c1, "Mapped", at(1), agentId = a1),
                conversation(c2, "Bundled", at(1), agentId = "bundled:claude-code"),
                conversation(c3, "Unknown", at(1), agentId = UUID.randomUUID().toString()),
            ),
        ))
        val graphId = assertNotNull(result.agentIds[a1])
        assertTrue(graphId.startsWith("GRP"))
        val graph = assertNotNull(f.graphs[graphId])
        assertEquals("CODE", graph["category"]?.s())
        assertEquals(a1, graph["syncClientId"]?.s())
        assertEquals(cid, graph["customerId"]?.s())
        assertEquals(listOf(1), f.versionStore.versions.filter { it.first == "AGENT#$graphId" }.map { it.second.version })
        assertEquals(graphId, row(c1)!![CONVERSATION_AGENT_ID_KEY]?.s())
        assertEquals("bundled:claude-code", row(c2)!![CONVERSATION_AGENT_ID_KEY]?.s())
        assertNull(row(c3))
        assertEquals(listOf(BuildSyncService.Rejected("conversations", c3, SyncMessage.SYNC_UNKNOWN_AGENT)), result.rejected)

        // A later push may name the server id, or the Mac id again.
        service.push(cid, body("conversations" to listOf(conversation(c3, "Known now", at(2), agentId = graphId))))
        assertEquals(graphId, row(c3)!![CONVERSATION_AGENT_ID_KEY]?.s())
        assertEquals(mapOf(a1 to graphId), service.push(cid, body("conversations" to listOf(conversation(c2, "Mac id", at(3), agentId = a1)))).agentIds.let { emptyMap<String, String>() + (a1 to graphId) })
        assertEquals(graphId, row(c2)!![CONVERSATION_AGENT_ID_KEY]?.s())
    }

    @Test
    fun `a known agent is last-writer-wins on the whole definition, recording a version when the Mac wins`() = runBlocking {
        val graphId = service.push(cid, body("agents" to listOf(agent(a1, at(1))))).agentIds.getValue(a1)
        val older = service.push(cid, body("agents" to listOf(agent(a1, at(0), codingSpec("Fixer, older")))))
        assertEquals(mapOf(a1 to graphId), older.agentIds)
        assertEquals("Fixer", f.graphs[graphId]!!["name"]?.s())
        assertEquals(1, f.versionStore.versions.count { it.first == "AGENT#$graphId" })

        val newer = service.push(cid, body("agents" to listOf(agent(a1, Instant.now().plusSeconds(60).toString(), codingSpec("Fixer, newer")))))
        assertEquals(mapOf(a1 to graphId), newer.agentIds)
        assertEquals("Fixer, newer", f.graphs[graphId]!!["name"]?.s())
        assertEquals("CODE", f.graphs[graphId]!!["category"]?.s())
        assertEquals(listOf(1, 2), f.versionStore.versions.filter { it.first == "AGENT#$graphId" }.map { it.second.version })
        assertEquals(1, f.graphs.size)
    }

    @Test
    fun `an agent's edit counts from when it was made, for a Mac whose times are the cloud's (UA-857)`() = runBlocking {
        val graphId = service.push(cid, body("agents" to listOf(agent(a1, at(1))))).agentIds.getValue(a1)
        fun web(name: String, madeAt: String) { f.graphs[graphId] = f.graphs.getValue(graphId) - "syncUpdatedAt" + mapOf("name" to name, "updatedAt" to madeAt).mapValues { AttributeValue.builder().s(it.value).build() } }
        suspend fun edit(name: String, madeAt: String, corrected: Boolean = true) =
            service.push(cid, JsonObject(body("agents" to listOf(agent(a1, madeAt, codingSpec(name)))) + if (corrected) mapOf("cloudTimes" to kotlinx.serialization.json.JsonPrimitive(true)) else emptyMap()))
        suspend fun shown() = service.pull(cid, null, 50)["agents"]!!.jsonArray.single().jsonObject["updatedAt"]!!.jsonPrimitive.content
        fun name() = f.graphs.getValue(graphId)["name"]?.s()

        web("The first", at(0))
        edit("Made second", at(20))
        assertEquals(Instant.parse(at(20)).plusMillis(1).toString(), shown())
        edit("Made first", at(10))
        assertEquals("Made second", name())
        edit("Made third", at(30))
        assertEquals("Made third" to Instant.parse(at(30)).plusMillis(1).toString(), name() to shown())

        val clamped = edit("From the future", Instant.now().plusSeconds(60).toString()).clamped.single()
        assertEquals("From the future" to clamped.updatedAt, name() to shown())
        assertTrue(Instant.parse(shown()) <= Instant.now().plusMillis(1))

        web("The first", at(0))
        val before = Instant.now()
        edit("An older Mac's", at(20), corrected = false)
        assertEquals("An older Mac's", name())
        assertTrue(Instant.parse(shown()) >= before)
        edit("Made before that came", at(30))
        assertEquals("An older Mac's", name())
    }

    @Test
    fun `an agent another commit overtakes is asked for again, and the rest of the push applies (UA-858)`() = runBlocking {
        val graphId = service.push(cid, body("agents" to listOf(agent(a1, at(1))))).agentIds.getValue(a1)
        val edit = agent(a1, Instant.now().plusSeconds(60).toString(), codingSpec("Fixer, newer"))
        f.versionStore.refuseCommits = { it == "AGENT#$graphId" }
        val overtaken = service.push(cid, body("agents" to listOf(edit), "conversations" to listOf(conversation(c1, "Goes on", at(1)))))
        assertEquals(listOf(BuildSyncService.Rejected("agents", a1, SyncMessage.SYNC_UNKNOWN_PARENT, mapOf("id" to a1))), overtaken.rejected)
        assertNotNull(conversations.getConversationRow(cid, c1))

        f.versionStore.refuseCommits = { false }
        assertEquals(emptyList(), service.push(cid, body("agents" to listOf(edit))).rejected)
        assertEquals("Fixer, newer", f.graphs[graphId]!!["name"]?.s())
    }

    @Test
    fun `an agent's change whose read fails is never answered as taken, so the Mac sends it again`() = runBlocking<Unit> {
        val graphId = service.push(cid, body("agents" to listOf(agent(a1, at(1))))).agentIds.getValue(a1)
        val edit = agent(a1, Instant.now().plusSeconds(60).toString(), codingSpec("Fixer, newer"))
        coEvery { f.graphRepo.getCustomerGraph(graphId) } throws DynamoDbException.builder().message("internal").statusCode(500).build()
        assertFailsWith<DynamoDbException> { service.push(cid, body("agents" to listOf(edit))) }

        coEvery { f.graphRepo.getCustomerGraph(graphId) } answers { f.graphs[graphId] }
        assertEquals(emptyList(), service.push(cid, body("agents" to listOf(edit))).rejected)
        assertEquals("Fixer, newer", f.graphs[graphId]!!["name"]?.s())
    }

    @Test
    fun `an agent whose stored copy can never be read is refused alone, and the rest of the push applies`() = runBlocking<Unit> {
        val graphId = service.push(cid, body("agents" to listOf(agent(a1, at(1))))).agentIds.getValue(a1)
        coEvery { f.graphRepo.getCustomerGraph(graphId) } throws DynamoDbException.builder().statusCode(400)
            .awsErrorDetails(AwsErrorDetails.builder().errorCode("ValidationException").errorMessage("One or more parameter values are not valid").build()).build()

        val result = service.push(cid, body(
            "agents" to listOf(agent(a1, Instant.now().plusSeconds(60).toString(), codingSpec("Fixer, newer"))),
            "conversations" to listOf(conversation(c1, "Goes on", at(1))),
        ))

        val detail = mapOf("detail" to "it is not an agent this server can read")
        assertEquals(listOf(BuildSyncService.Rejected("agents", a1, SyncMessage.SYNC_AGENT_INVALID, detail)), result.rejected)
        assertNotNull(conversations.getConversationRow(cid, c1))
    }

    @Test
    fun `a refused agent's detail is a coded failure's text or a fixed one, never an exception's (UA-715)`() {
        val parser = kotlinx.serialization.SerializationException("Unexpected JSON token at offset 3 in com.genflowly.models.api.EditorGraph: JSON input: {secret}")
        assertEquals("it is not an agent this server can read", rejectionDetail(parser))
        assertEquals("it is not an agent this server can read", rejectionDetail(IllegalArgumentException("node 'x' is missing a seeded nodeId")))
        val coded = com.genflowly.messages.InvalidInputException(SyncMessage.SYNC_BAD_ROW, mapOf("table" to "agents", "field" to "spec"))
        assertEquals("A agents row is missing spec or carries it in a shape the server doesn't read.", rejectionDetail(coded))
    }

    @Test
    fun `a refused agent's reply never quotes a parser's or an exception's text (UA-715)`() = runBlocking {
        val result = service.push(cid, body("agents" to listOf(
            """{"id":"$a1","updatedAt":"${at(1)}","spec":{"specVersion":1,"name":"Odd","steps":"kotlinx-probe","routes":7}}""",
            """{"id":"$a2","updatedAt":"${at(1)}","spec":"{\"specVersion\":1,\"name\":\"Odd\",\"steps\":[{\"id\":3,\"type\":{}}]}","format":"json"}""",
            """{"id":"$c2","updatedAt":"${at(1)}","spec":"specVersion: 1\nname: Broken\nsteps: 12\n"}""",
        )))
        assertEquals(3, result.rejected.size, "${result.rejected}")
        result.rejected.forEach { rejection ->
            val detail = rejection.params["detail"].orEmpty()
            listOf("kotlinx", "com.genflowly", "Exception", "probe", "JSON input", "at path").forEach { leak ->
                assertFalse(leak in detail, "${rejection.id}: $detail")
            }
        }
    }

    @Test
    fun `an agent with steps of every kind syncs, a Coding agent step makes it a Code agent, and one that doesn't parse is refused`() = runBlocking {
        val talker = """{"specVersion":1,"name":"Talker","category":"conversation","steps":[{"id":"answer","type":"RESPONSE_GENERATOR","name":"Answer","config":{"output_key":"generated_response","input_template":"{original_query}"}}],"routes":[{"from":"START","to":"answer"},{"from":"answer","to":"END"}]}"""
        val result = service.push(cid, body("agents" to listOf(
            agent(a1, at(1), codingSpec("Fixer and answer", withAnswer = true)),
            agent(a2, at(1), talker),
            """{"id":"$c2","updatedAt":"${at(1)}","spec":"specVersion: 1\nname: Broken\nsteps: 12\n"}""",
        )))
        assertEquals(listOf(SyncMessage.SYNC_AGENT_INVALID), result.rejected.map { it.code })
        assertEquals(listOf(c2), result.rejected.map { it.id })
        assertEquals(setOf(a1, a2), result.agentIds.keys)
        assertEquals("CODE", f.graphs[result.agentIds.getValue(a1)]!!["category"]?.s())
        assertEquals("CONVERSATION", f.graphs[result.agentIds.getValue(a2)]!!["category"]?.s())
        assertEquals(2, f.graphs.size)
    }

    @Test
    fun `the pull carries the account's Code agents only, as specs, and a deleted one as a tombstone`() = runBlocking {
        f.graphService.createGraphAgent(cid, com.genflowly.models.api.CreateGraphAgentRequest(
            name = "Talker", entryPoint = "answer", edges = """{"edges":[{"from":"answer","to":"__end__"}]}""",
            nodes = listOf(NewAgentNode(tempId = "answer", nodeType = "RESPONSE_GENERATOR", name = "Answer",
                config = """{"output_key":"generated_response","input_template":"{original_query}"}""")),
        ))
        val graphId = service.push(cid, body("agents" to listOf(agent(a1, at(1))))).agentIds.getValue(a1)
        val history = service.pull(cid, null, 50)
        val pulled = history["agents"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf(graphId), pulled.map { it["id"]!!.jsonPrimitive.content })
        assertEquals(a1, pulled.single()["clientId"]!!.jsonPrimitive.content)
        assertEquals("Fixer", pulled.single()["spec"]!!.jsonObject["name"]!!.jsonPrimitive.content)
        assertEquals("CODING_AGENT", pulled.single()["spec"]!!.jsonObject["steps"]!!.jsonArray.single().jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals(emptyList(), service.pull(cid, history.cursor(), 50).ids("agents"))

        // Deleted on the server: GraphService soft-deletes the row and numbers it with the sequence; the next pull drops it.
        val seq = assertNotNull(sequence.allocate(cid) { emptyList() })
        f.graphs[graphId] = f.graphs[graphId]!! +
            ("deletedAt" to AttributeValue.builder().s(Instant.now().toString()).build()) +
            ("syncSeq" to AttributeValue.builder().n(seq.toString()).build())
        val changes = service.pull(cid, history.cursor(), 50)
        assertEquals(emptyList(), changes.ids("agents"))
        assertEquals(listOf("agents:$graphId"), changes["tombstones"]!!.jsonArray.map { it.jsonObject }.map { "${it["table"]!!.jsonPrimitive.content}:${it["id"]!!.jsonPrimitive.content}" })
    }

    // ─── The audit mirror ─────────────────────────────────────────────────────

    private fun jobRecord(status: String = "finished") = """{"jobId":"$job","runnerId":"7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f","status":"$status",
        "prompt":"Fix the failing test","agent":"claude-code","model":"haiku","workspace":"website","folder":"/Users/dev/website",
        "agentVersion":"2.1.309","level":"edit","conversationId":"$c1","startedAt":"${at(1)}","endedAt":"${at(60)}",
        "finalAnswer":"Updated the expectation.","exitStatus":0,"usage":{"inputTokens":12000,"outputTokens":800,"costUsd":0.04},
        "git":{"branch":"development","commitBefore":"27768ae4","commitAfter":"27768ae4","dirtyBefore":false},
        "filesChanged":[{"path":"src/a.test.ts","added":1,"removed":1}],"diffTruncated":false}"""

    private fun event(seq: Int) = """{"seq":$seq,"at":"${at(seq.toLong())}","type":"message","text":"event $seq"}"""

    @Test
    fun `a Mac-run job's record, events and diff land in the audit record, read through the record routes, once`() = runBlocking {
        val push = body("jobs" to listOf("""{"record":${jobRecord()},"events":[${event(1)},${event(2)},${event(3)}],"diffChunks":["--- a\n+++ b\n","@@ -1 +1 @@\n-x\n+y\n"]}"""))
        assertEquals(emptyList(), service.push(cid, push).rejected)
        val record = assertNotNull(audit.getJob(cid, job))
        assertEquals("mac", record.fields["source"]?.s())
        assertEquals("finished", record.fields["status"]?.s())
        assertEquals("3", record.fields["lastSeq"]?.n())
        assertEquals("/Users/dev/website", record.fields["folder"]?.s())
        assertEquals(3, audit.events(record).events.size)
        assertEquals("--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n", audit.diff(record))

        // The same push again stores nothing twice; the next batch continues; a gap is refused with the number to resume from.
        assertEquals(emptyList(), service.push(cid, push).rejected)
        assertEquals(3, audit.events(record).events.size)
        val gap = service.push(cid, body("jobs" to listOf("""{"record":${jobRecord()},"events":[${event(5)}]}""")))
        assertEquals(listOf(BuildSyncService.Rejected("jobs", job, com.genflowly.messages.DesktopMessage.DESKTOP_EVENTS_GAP, mapOf("jobId" to job, "expectedSeq" to "4"))), gap.rejected)
        assertEquals(emptyList(), service.push(cid, body("jobs" to listOf("""{"record":${jobRecord()},"events":[${event(3)},${event(4)}]}"""))).rejected)
        assertEquals(4, audit.events(record).events.size)
        assertNull(audit.getJob("CU-grace", job))

        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) {
                bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
                bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
            }
            routing { registerCodingJobRecordRoutes(audit, mockk(relaxed = true)) }
            val mine = client.get("/api/v1/coding-jobs/$job") { bearerAuth(cid) }
            assertEquals(HttpStatusCode.OK, mine.status)
            val read = Json.parseToJsonElement(mine.bodyAsText()).jsonObject
            assertEquals("mac", read["job"]!!.jsonObject["source"]!!.jsonPrimitive.content)
            assertEquals(12000L, read["job"]!!.jsonObject["usage"]!!.jsonObject["inputTokens"]!!.jsonPrimitive.content.toLong())
            assertEquals(4, read["events"]!!.jsonArray.size)
            val diff = client.get("/api/v1/coding-jobs/$job/diff") { bearerAuth(cid) }
            assertEquals("--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n", diff.bodyAsText())
            assertEquals(HttpStatusCode.NotFound, client.get("/api/v1/coding-jobs/$job") { bearerAuth("CU-grace") }.status)
        }
    }

    @Test
    fun `a job pushed while running ends when its record comes back ended`() = runBlocking {
        service.push(cid, body("jobs" to listOf("""{"record":${jobRecord("running")},"events":[${event(1)}]}""")))
        assertEquals("running", audit.getJob(cid, job)!!.fields["status"]?.s())
        service.push(cid, body("jobs" to listOf("""{"record":${jobRecord("finished")},"events":[${event(2)}],"diffChunks":["diff"]}""")))
        val ended = audit.getJob(cid, job)!!
        assertEquals("finished", ended.fields["status"]?.s())
        assertEquals("Updated the expectation.", ended.fields["finalAnswer"]?.s())
        assertEquals("diff", audit.diff(ended))
        assertEquals(2, audit.events(ended).events.size)
    }

    @Test
    fun `a job of a deleted conversation is refused and stored nowhere, also in the push that deletes it`() = runBlocking {
        val refused = listOf(BuildSyncService.Rejected("jobs", job, SyncMessage.SYNC_UNKNOWN_CONVERSATION))
        val pushed = """{"record":${jobRecord()},"events":[${event(1)}],"diffChunks":["diff"]}"""
        service.push(cid, body("conversations" to listOf(conversation(c1, "A", at(1)))))

        assertEquals(refused, service.push(cid, body("tombstones" to listOf(tombstone("conversations", c1)), "jobs" to listOf(pushed))).rejected)
        assertEquals(refused, service.push(cid, body("jobs" to listOf(pushed))).rejected)
        assertNull(audit.getJob(cid, job))
        assertEquals(refused, service.push("CU-grace", body("jobs" to listOf(pushed))).rejected, "nor from another account")
        assertEquals(0, ddb.scan { it.tableName(CODING_JOB_EVENTS_TABLE) }.count())
    }

    // ─── The Chat space ───────────────────────────────────────────────────────

    private fun engineMessage(conversationId: String, role: String, previous: String?, text: String = "From the engine", sequence: Int = 0) = Message(
        conversationId = conversationId, text = text, client = "REACT_APP", role = role, customerId = cid, sequence = sequence, systemPrompt = "",
        aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = previous ?: "",
    )

    /** A turn as the engine writes it: the messages stamped now, then the conversation touched. */
    private suspend fun engineTurn(conversationId: String, vararg messages: Message) {
        messages.forEach { conversations.createMessage(it) }
        conversations.touchConversation(cid, conversationId, setOf("OPENAI"), ReadStamp.REPLIED)
    }

    private fun setTime(table: String, key: Map<String, String>, attribute: String, value: String) {
        ddb.updateItem(
            UpdateItemRequest.builder().tableName(table).key(key.mapValues { AttributeValue.builder().s(it.value).build() })
                .updateExpression("SET #a = :v").expressionAttributeNames(mapOf("#a" to attribute))
                .expressionAttributeValues(mapOf(":v" to AttributeValue.builder().s(value).build())).build()
        )
    }

    /**
     * A cursor whose Chat watermark is the wall clock now: the service's clock is set a lag ahead,
     * so the pull from [cursor] moves the watermark to this instant (and answers the rows of the
     * lag window once more); what the test writes after this is after the watermark.
     */
    private suspend fun settle(cursor: String): String {
        now = Instant.now().plus(BuildSyncService.CHAT_WATERMARK_LAG)
        return pullAll(cursor, 50).cursor()
    }

    private suspend fun pullAll(since: String?, limit: Int) = service.pull(cid, since, limit, spaces = setOf(Space.BUILD, Space.CHAT))
    private fun String.decoded() = String(Base64.getUrlDecoder().decode(this))

    private fun oldCursor(seq: Long): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString("""{"phase":"changes","seq":"$seq"}""".toByteArray())

    @Test
    fun `a pull for Build alone, a 0 4 x Mac's, answers none of the account's Chat rows and never enters the Chat phase`() = runBlocking {
        service.push(cid, body(
            "projects" to listOf(project(p1, "Reading", at(1), space = "chat")),
            "conversations" to listOf(conversation(c1, "Build", at(1)), conversation(c2, "Chat", at(2), projectId = p1, space = "chat")),
            "pins" to listOf(pin(c2, at(2), at(2), space = "chat")),
            "messages" to listOf(message(m1, c1, null), message(m2, c2, null)),
        ))
        val history = service.pull(cid, null, 50)
        assertEquals(listOf(c1), history.ids("conversations"))
        assertEquals(listOf(m1), history.ids("messages"))
        assertEquals(listOf(c1), history.ids("pins"))
        assertEquals(emptyList(), history.ids("projects"))
        assertEquals(setOf("build"), (history.rows("conversations") + history.rows("messages") + history.rows("pins")).map { it.field("space") }.toSet())
        assertFalse(history.hasMore())
        // A conversation the history missed comes whole with the first changes; there is none.
        assertEquals("""{"phase":"changes","seq":"${sequence.current(cid)}","floor":"-2"}""", history.cursor().decoded())
        val quiet = service.pull(cid, history.cursor(), 50)
        assertEquals("""{"phase":"changes","seq":"${sequence.current(cid)}"}""", quiet.cursor().decoded())

        engineTurn(c2, engineMessage(c2, "assistant", m2))
        service.push(cid, body("conversations" to listOf(conversation(c1, "Build, renamed", at(30)))))
        val changes = service.pull(cid, quiet.cursor(), 50)
        assertEquals(listOf(c1), changes.ids("conversations"))
        assertEquals(emptyList(), changes.ids("messages"))
        assertFalse(changes.cursor().decoded().contains("chatSince"))
        assertEquals(emptyList(), service.pull(cid, changes.cursor(), 50).ids("conversations"))

        // The same account asked for Chat too: the Chat history first, from the Build-only cursor, then its changes.
        val both = pullAll(changes.cursor(), 50)
        assertEquals(listOf(c2), both.ids("conversations"))
        assertEquals(2, both.ids("messages").size)
        assertEquals(listOf(p1), both.ids("projects"))
        assertTrue(both.cursor().decoded().contains("chatSince"))
        assertEquals(emptyList(), pullAll(settle(both.cursor()), 50).ids("conversations"))
    }

    @Test
    fun `a pushed chat conversation and its messages land as the web's own rows, and the pull names every row's space`() = runBlocking {
        val result = service.push(cid, body(
            "projects" to listOf(project(p1, "Reading", at(1), space = "chat")),
            "conversations" to listOf(
                conversation(c1, "Chat from the Mac", at(2), projectId = p1, lastReadAt = at(3), space = "chat"),
                conversation(c2, "Build from the Mac", at(2), agentId = "bundled:claude-code"),
            ),
            "pins" to listOf(pin(c1, at(2), at(2), space = "chat")),
            "messages" to listOf(message(m1, c1, null), message(m2, c1, m1, role = "assistant", createdAt = at(20))),
        ))
        assertEquals(emptyList(), result.rejected)

        val chat = assertNotNull(row(c1))
        assertNull(chat[SPACE_KEY])
        assertNull(chat[BUILD_CUSTOMER_ID_KEY])
        assertNull(chat[SYNC_SEQ_KEY])
        assertEquals("Chat from the Mac", chat["title"]?.s())
        assertEquals(p1, chat[PROJECT_ID_KEY]?.s())
        assertEquals(at(2), chat[SYNC_UPDATED_AT_KEY]?.s())
        assertEquals(at(2), chat[PINNED_AT_KEY]?.s())
        assertEquals(at(0), chat["createdAt"]?.s())
        assertEquals(at(20), chat["lastReplyAt"]?.s())
        assertEquals(setOf("CLAUDE"), chat["vendors"]?.ss()?.toSet())
        assertTrue(Instant.parse(chat["updatedAt"]!!.s()).isAfter(now.minusSeconds(60)), "a chat row's activity is the push's time")
        assertEquals(Space.CHAT, projects.getProject(cid, p1)!!.space)
        assertEquals("build", row(c2)!![SPACE_KEY]?.s())

        // The messages read as the engine's: sequenced after their parent, the Mac's createdAt kept, the write stamped.
        val stored = conversations.storedMessages(c1).sortedBy { it.sequence }
        assertEquals(listOf(m1 to 1, m2 to 2), stored.map { it.messageId to it.sequence })
        assertEquals(listOf("", m1), stored.map { it.previousMessageId })
        assertEquals(listOf("user", "assistant"), stored.map { it.role })
        assertEquals("", stored.first().systemPrompt)
        assertEquals("MAC_APP", stored.first().client)
        assertEquals(at(20), stored.last().createdAt)
        assertNull(stored.last().syncSeq)
        assertTrue(Instant.parse(stored.last().updatedAt!!).isAfter(now.minusSeconds(60)))
        val listed = conversations.getConversationsByCustomerPaginated(cid, 50).conversations
        assertEquals(listOf(c1), listed.map { it.conversationId })
        assertEquals("Chat from the Mac", listed.single().title)
        assertEquals(listOf(c2), conversations.getConversationsByCustomerPaginated(cid, 50, space = Space.BUILD).conversations.map { it.conversationId })

        val page = pullAll(null, 50)
        assertEquals(mapOf(c2 to "build", c1 to "chat"), page.rows("conversations").associate { it.field("id")!! to it.field("space") })
        assertEquals(setOf("chat"), page.rows("messages").map { it.field("space") }.toSet())
        assertEquals(mapOf(c2 to "build", c1 to "chat"), page.rows("pins").associate { it.field("id")!! to it.field("space") })
        assertEquals(mapOf(p1 to "chat"), page.rows("projects").associate { it.field("id")!! to it.field("space") })
        assertEquals(listOf(m1, m2), page.ids("messages"))
        assertEquals(false, page.hasMore())
    }

    @Test
    fun `a chat row's title, pin and project are last-writer-wins against the web's own edits`() = runBlocking {
        service.push(cid, body("conversations" to listOf(conversation(c1, "Mac", at(10), space = "chat")), "pins" to listOf(pin(c1, at(10), at(10), space = "chat"))))
        renamed(c1, "Web", Space.CHAT)
        conversations.unpinConversation(c1, cid)
        service.push(cid, body("conversations" to listOf(conversation(c1, "Mac, older", at(30), space = "chat")), "pins" to listOf(pin(c1, at(30), at(30), space = "chat"))))
        assertEquals("Web", row(c1)!!["title"]?.s())
        assertNull(row(c1)!![PINNED_AT_KEY])
        val later = now.plusSeconds(60).toString()
        service.push(cid, body("conversations" to listOf(conversation(c1, "Mac, newer", later, space = "chat")), "pins" to listOf(pin(c1, later, later, space = "chat"))))
        assertEquals("Mac, newer", row(c1)!!["title"]?.s())
        assertEquals(later, row(c1)!![PINNED_AT_KEY]?.s())

        // A row of the other space is never written by a chat push, nor a chat row by a build one.
        service.push(cid, body("conversations" to listOf(conversation(c2, "Build", at(1)))))
        service.push(cid, body("conversations" to listOf(conversation(c2, "Chat?", later, space = "chat")), "pins" to listOf(pin(c2, later, later, space = "chat"))))
        assertEquals("Build", row(c2)!!["title"]?.s())
        service.push(cid, body("conversations" to listOf(conversation(c1, "Build?", now.plusSeconds(90).toString()))))
        assertEquals("Mac, newer", row(c1)!!["title"]?.s())
        val bad = service.push(cid, body("conversations" to listOf(conversation(c3, "Where?", at(1), space = "attic"))))
        assertEquals(listOf(BuildSyncService.Rejected("conversations", c3, SyncMessage.SYNC_BAD_ROW, mapOf("table" to "conversations", "field" to "space"))), bad.rejected)
    }

    @Test
    fun `chat changes come by time, the engine's turns, a web rename and same-instant rows, a page at a time, then nothing twice`() = runBlocking {
        service.push(cid, body(
            "conversations" to listOf(conversation(c1, "One", at(1), space = "chat"), conversation(c2, "Two", at(2), space = "chat")),
            "messages" to listOf(message(m1, c1, null), message(m2, c1, m1, role = "assistant")),
        ))
        val history = pullAll(null, 50)
        assertEquals(setOf(c1, c2), history.ids("conversations").toSet())
        val quiet = pullAll(settle(history.cursor()), 50)
        assertEquals(emptyList(), quiet.ids("conversations"))
        assertEquals(emptyList(), quiet.ids("messages"))

        // The engine answers in c1; its earlier messages are older than the message window and stay home.
        listOf(m1, m2).forEach { setTime(MESSAGE_TABLE, mapOf("conversationId" to c1, "messageId" to it), "updatedAt", now.minusSeconds(3 * 3600).toString()) }
        val prompt = engineMessage(c1, "user", m2)
        val reply = engineMessage(c1, "assistant", prompt.messageId)
        engineTurn(c1, prompt, reply)
        // Another device renames c2 and the web starts c3; c2 and c3 end up changed in the same instant.
        renamed(c2, "Two, renamed", Space.CHAT)
        val c3 = Conversation(customerId = cid, client = "REACT_APP")
        conversations.createConversation(c3)
        engineTurn(c3.conversationId, engineMessage(c3.conversationId, "user", null, "Hello"))
        val instant = Instant.now().toString()
        setTime(CONVERSATION_TABLE, mapOf("customerId" to cid, "conversationId" to c2), "updatedAt", instant)
        setTime(CONVERSATION_TABLE, mapOf("customerId" to cid, "conversationId" to c3.conversationId), "updatedAt", instant)

        val pages = mutableListOf(pullAll(quiet.cursor(), 1))
        while (pages.last().hasMore()) pages += pullAll(pages.last().cursor(), 1)
        assertEquals(listOf(1, 1, 1, 0), pages.map { it.ids("conversations").size })
        assertEquals(setOf(c1, c2, c3.conversationId), pages.flatMap { it.ids("conversations") }.toSet())
        assertEquals("Two, renamed", pages.flatMap { it.rows("conversations") }.first { it.field("id") == c2 }.field("title"))
        assertEquals(setOf(prompt.messageId, reply.messageId, "Hello"), pages.flatMap { it.rows("messages") }.map { it.field("id") ?: "" }.toSet().let { ids ->
            ids.map { id -> if (id == conversations.storedMessages(c3.conversationId).single().messageId) "Hello" else id }.toSet()
        })

        // Within the lag the rows come again; once the watermark has passed them, they don't.
        val again = pullAll(pages.last().cursor(), 50)
        assertEquals(setOf(c1, c2, c3.conversationId), again.ids("conversations").toSet())
        val settled = pullAll(settle(again.cursor()), 50)
        assertEquals(emptyList(), settled.ids("conversations"))
        assertEquals(emptyList(), settled.ids("messages"))
        assertEquals(settled.cursor(), pullAll(settled.cursor(), 50).cursor())
    }

    @Test
    fun `a chat conversation deleted on the web comes as a tombstone, and a chat tombstone pushed deletes one`() = runBlocking {
        service.push(cid, body(
            "projects" to listOf(project(p1, "Reading", at(1), space = "chat")),
            "conversations" to listOf(conversation(c1, "One", at(1), space = "chat"), conversation(c2, "Two", at(2), space = "chat")),
            "messages" to listOf(message(m1, c1, null), message(m2, c2, null)),
        ))
        val cursor = settle(pullAll(null, 50).cursor())
        purge.deleteConversationRow(cid, c1)
        purge.deleteMessages(c1)
        projects.deleteProject(cid, p1)
        val result = service.push(cid, body("tombstones" to listOf(tombstone("conversations", c2, space = "chat")), "messages" to listOf(message(m3, c2, m2))))
        assertEquals(listOf(BuildSyncService.Rejected("messages", m3, SyncMessage.SYNC_UNKNOWN_CONVERSATION)), result.rejected)
        assertNotNull(row(c2)!![ARCHIVED_AT_KEY])
        assertEquals(emptyList(), conversations.storedMessages(c2))
        assertNull(projects.getProject(cid, p1))

        val page = pullAll(cursor, 50)
        assertEquals(emptyList(), page.ids("conversations"))
        assertEquals(emptyList(), page.ids("projects"))
        assertEquals(setOf("conversations:$c1", "conversations:$c2", "projects:$p1"), page.tombstones())
        assertEquals(setOf("chat"), page.rows("tombstones").map { it.field("space") }.toSet())
        assertEquals(emptyList(), service.push(cid, body("conversations" to listOf(conversation(c1, "Back?", now.toString(), space = "chat")))).rejected)
        assertNull(row(c1)!!["title"])
    }

    @Test
    fun `a reply pushed for a turn that already has one becomes its sibling, and the pull shows both under the same parent`() = runBlocking {
        service.push(cid, body("conversations" to listOf(conversation(c1, "One", at(1), space = "chat")), "messages" to listOf(message(m1, c1, null))))
        val reply = engineMessage(c1, "assistant", m1, sequence = 2)
        engineTurn(c1, reply)
        service.push(cid, body("messages" to listOf(message(m2, c1, m1, role = "assistant", text = "The Mac's answer"), message(m3, c1, m2))))
        val stored = conversations.storedMessages(c1).sortedBy { it.sequence }
        assertEquals(listOf(m1, reply.messageId, m2, m3), stored.map { it.messageId })
        assertEquals(listOf(1, 2, 3, 4), stored.map { it.sequence })
        assertEquals(m1, stored[2].previousMessageId)
        val siblings = pullAll(null, 50).rows("messages").filter { it.field("previousMessageId") == m1 }
        assertEquals(setOf(reply.messageId, m2), siblings.map { it.field("id") }.toSet())
        assertEquals(listOf(2, 3), siblings.map { it.field("sequence")!!.toInt() }.sorted())
    }

    @Test
    fun `a push bumps the conversations and projects cache versions for what it carried`() = runBlocking {
        service.push(cid, body("agents" to listOf(agent(a1, at(1)))))
        assertEquals(0L to 0L, cache.of(cid, Resource.CONVERSATIONS) to cache.of(cid, Resource.PROJECTS))
        service.push(cid, body("conversations" to listOf(conversation(c1, "One", at(1), space = "chat"))))
        assertEquals(1L to 0L, cache.of(cid, Resource.CONVERSATIONS) to cache.of(cid, Resource.PROJECTS))
        service.push(cid, body("messages" to listOf(message(m1, c1, null))))
        service.push(cid, body("pins" to listOf(pin(c1, at(2), at(2), space = "chat"))))
        service.push(cid, body("projects" to listOf(project(p1, "Reading", at(1)))))
        assertEquals(3L to 1L, cache.of(cid, Resource.CONVERSATIONS) to cache.of(cid, Resource.PROJECTS))
        service.push(cid, body("tombstones" to listOf(tombstone("conversations", c1), tombstone("projects", p1))))
        assertEquals(4L, cache.of(cid, Resource.CONVERSATIONS))
        assertEquals(4L to 2L, cache.service.getCacheVersions(cid)!!.let { it.conversations to it.projects })
    }

    @Test
    fun `a cursor from before the Chat space is still valid, the Chat history comes first, then the changes`() = runBlocking {
        service.push(cid, body(
            "conversations" to listOf(conversation(c1, "Build", at(1)), conversation(c2, "Chat", at(2), space = "chat")),
            "messages" to listOf(message(m1, c1, null), message(m2, c2, null)),
        ))
        val page = pullAll(oldCursor(sequence.current(cid)), 50)
        assertEquals(listOf(c2), page.ids("conversations"))
        assertEquals(listOf(m2), page.ids("messages"))
        assertFalse(page.hasMore())
        val quiet = pullAll(settle(page.cursor()), 50)
        assertEquals(emptyList(), quiet.ids("conversations"))
        service.push(cid, body("conversations" to listOf(conversation(c1, "Build, renamed", at(30)))))
        assertEquals(listOf(c1), pullAll(quiet.cursor(), 50).ids("conversations"))
    }

    @Test
    fun `chat projects sync by their own clock, and a web rename reaches the pull`() = runBlocking {
        service.push(cid, body("projects" to listOf(project(p1, "Reading", at(10), space = "chat"))))
        service.push(cid, body("projects" to listOf(project(p1, "Reading, older", at(5), space = "chat"))))
        assertEquals("Reading", projects.getProject(cid, p1)!!.name)
        service.push(cid, body("projects" to listOf(project(p1, "Reading, newer", at(20), space = "chat"))))
        assertEquals("Reading, newer", projects.getProject(cid, p1)!!.name)
        val cursor = settle(pullAll(null, 50).cursor())
        assertTrue(projects.renameProject(cid, p1, "Web"))
        service.push(cid, body("projects" to listOf(project(p1, "Mac, older", at(30), space = "chat"))))
        assertEquals("Web", projects.getProject(cid, p1)!!.name)
        val page = pullAll(cursor, 50)
        assertEquals(listOf("Web"), page.rows("projects").map { it.field("name") })
        assertEquals(listOf("chat"), page.rows("projects").map { it.field("space") })
        service.push(cid, body("projects" to listOf(project(p1, "Build?", now.plusSeconds(60).toString()))))
        assertEquals("Web", projects.getProject(cid, p1)!!.name)
    }

    // ─── Deletion ─────────────────────────────────────────────────────────────

    @Test
    fun `the account and content deletion repositories reach every synced row`() = runBlocking {
        service.push(cid, body(
            "projects" to listOf(project(p1, "Website", at(1))),
            "conversations" to listOf(conversation(c1, "A", at(1), projectId = p1), conversation(c2, "B", at(1))),
            "messages" to listOf(message(m1, c1, null), message(m2, c2, null)),
            "jobs" to listOf("""{"record":${jobRecord()},"events":[${event(1)}],"diffChunks":["d"]}"""),
        ))
        assertEquals(setOf(c1, c2), purge.ownedConversationIds(cid).toSet())

        // The account purge takes the row, its messages and the project partition; the audit purge every job.
        purge.deleteConversation(cid, c1)
        assertNull(row(c1))
        assertEquals(emptyList(), conversations.storedMessages(c1))
        purge.deleteCustomerPartition(cid, CUSTOMER_PROJECTS_TABLE, PROJECT_ID_KEY)
        assertEquals(emptyList(), projects.projectRows(cid, Space.BUILD).toList())
        assertEquals(1, audit.deleteAll(cid))
        assertNull(audit.getJob(cid, job))
        assertEquals(0, ddb.scan { it.tableName(CODING_JOB_EVENTS_TABLE).consistentRead(true) }.count())

        // The content deletion keeps a row of either space as its tombstone, which the pull carries.
        val cursor = service.pull(cid, null, 50).cursor()
        assertTrue(conversations.tombstoneBuildConversation(cid, c2, Instant.now().toString()))
        purge.deleteConversationRow(cid, c2)
        assertNotNull(row(c2)?.get(ARCHIVED_AT_KEY))
        assertEquals(listOf(c2), service.pull(cid, cursor, 50)["tombstones"]!!.jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content })
        val chat = Conversation(customerId = cid, client = "REACT_APP")
        conversations.createConversation(chat)
        conversations.updateConversationTitle(chat.conversationId, cid, "Kept nowhere")
        purge.deleteConversationRow(cid, chat.conversationId)
        val hidden = assertNotNull(row(chat.conversationId))
        assertNotNull(hidden[ARCHIVED_AT_KEY])
        assertNull(hidden["title"])
        assertEquals(emptyList(), conversations.getConversationsByCustomerPaginated(cid, 50).conversations)
    }

    @Test
    fun `a pulled message the account didn't write carries none of its author's private fields (F-12)`() = runBlocking {
        val fork = Conversation(customerId = cid, client = "REACT_APP")
        conversations.createConversation(fork)
        val author = "CU-grace"
        val theirs = engineMessage(fork.conversationId, "assistant", null, text = "Their reply", sequence = 1).copy(
            customerId = author,
            attachments = listOf(AttachmentRef("gen-1", "customers/$author/attachments/gen-1", "application/pdf", "summary.pdf")),
            activityJson = """[{"v":2,"at":0,"type":"step.end","id":"m1:1","kind":"memory","node":"m1","name":"Memory","counts":{"core":1},"memories":{"core":["Allergic to penicillin"]}}]""",
            toolCallsJson = """[{"id":"c1","name":"search_notes","args":{"q":"penicillin"}}]""",
            toolResultsJson = """[{"tool_call_id":"c1","content":"Allergy noted"}]""",
            inputTokens = 10, outputTokens = 20, totalTokens = 30, costUsd = 0.5,
            instructionId = "INS-grace", instructionVersion = "1",
        )
        val mine = engineMessage(fork.conversationId, "user", theirs.messageId, text = "My follow-up", sequence = 2).copy(
            attachments = listOf(AttachmentRef("att-1", "customers/$cid/attachments/att-1", "image/png")),
            toolResultsJson = """[{"tool_call_id":"c2","content":"mine"}]""", costUsd = 0.1, instructionId = "INS-ada",
        )
        engineTurn(fork.conversationId, theirs, mine)

        val rows = pullAll(null, 50).rows("messages").associateBy { it.field("id") }
        val pulledTheirs = assertNotNull(rows[theirs.messageId])
        assertEquals("Their reply", pulledTheirs.field("text"))
        for (field in listOf("toolCallsJson", "toolResultsJson", "inputTokens", "outputTokens", "totalTokens", "costUsd", "instructionId", "instructionVersion")) {
            assertNull(pulledTheirs[field], field)
        }
        assertEquals("", pulledTheirs["attachments"]!!.jsonArray.single().jsonObject.field("s3Key"))
        val activity = pulledTheirs.field("activityJson").orEmpty()
        assertFalse("penicillin" in activity)
        assertTrue("\"counts\"" in activity)
        assertFalse(author in pulledTheirs.toString())

        val pulledMine = assertNotNull(rows[mine.messageId])
        assertEquals("customers/$cid/attachments/att-1", pulledMine["attachments"]!!.jsonArray.single().jsonObject.field("s3Key"))
        assertNotNull(pulledMine["toolResultsJson"])
        assertEquals("INS-ada", pulledMine.field("instructionId"))
    }
}
