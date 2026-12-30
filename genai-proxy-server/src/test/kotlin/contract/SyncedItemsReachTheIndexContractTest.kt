package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CODING_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CONTENT_REPORTS_TABLE
import com.genflowly.DynamoDBConstants.CONTEXT_SNAPSHOTS_TABLE
import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_USAGE_SEEN_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.DynamoDBConstants.SHARED_CONVERSATIONS_TABLE
import com.genflowly.DynamoDBConstants.VECTOR_SYNC_PENDING_TABLE
import com.genflowly.config.IndexedWrites
import com.genflowly.di.AppScope
import com.genflowly.lane.InstructionsStack
import com.genflowly.models.IndexEvent
import com.genflowly.models.ShareRole
import com.genflowly.providers.IndexEventQueue
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.BuildSyncService
import com.genflowly.service.ContentDeletionService
import com.genflowly.service.ContentFilter
import com.genflowly.service.ConversationManagementService
import com.genflowly.service.ConversationService
import com.genflowly.service.IndexEvents
import com.genflowly.service.IndexSaves
import com.genflowly.service.MemoryCleanup
import com.genflowly.service.MemoryService
import com.genflowly.service.MemorySyncService
import com.genflowly.service.PurgeJobRunner
import com.genflowly.service.PurgeJobWorker
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import java.time.Duration
import java.time.Instant
import java.util.Collections
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import mu.KotlinLogging
import org.junit.jupiter.api.Tag

/**
 * What a Mac syncs up is found on the web and the iPhone only once the index was told of it: every kind it pushes, new,
 * changed or deleted, whether the queue can be reached then or only later.
 */
@Tag("contract")
class SyncedItemsReachTheIndexContractTest {
    private val logger = KotlinLogging.logger("SyncedItemsReachTheIndexContractTest")
    private val ada = "CU-ada"
    private val ben = "CU-ben"
    private val part = "7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"
    private val instruction = "7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01"
    private val chat = "7c0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5c01"
    private val question = "7d0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d01"
    private val answer = "7d0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5d02"
    private val memory = "MEM#7e0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5e01"

    /** The server, as di/Modules.kt wires what a push goes through. */
    private inner class Server {
        var away = false
        private var now = Instant.now()
        private val sent: MutableList<IndexEvent> = Collections.synchronizedList(mutableListOf())
        private val seen: MutableList<IndexEvent> = Collections.synchronizedList(mutableListOf())
        private val scope = AppScope()
        private val ddb = DynamoDbLocal.clientWith { it.addExecutionInterceptor(IndexedWrites(seen::add)) }
        private val jobs = PurgeJobRepository(ddb)
        private val runner = PurgeJobRunner(jobs) { now }
        private val queue = mockk<IndexEventQueue> {
            coEvery { send(any()) } answers { firstArg<List<IndexEvent>>().let { if (away) it else { sent += it; emptyList() } } }
        }
        private val events = IndexEvents(IndexSaves(on = true), queue, jobs, scope) { now }
        val items = InstructionsStack(ddb, events)
        private val engine = mockk<RetrievalServerClient>(relaxed = true).also { coEvery { it.deleteMemoryVectors(any(), any()) } returns true }
        private val sequence = BuildSyncSequenceRepository(ddb, logger)
        private val conversations = ConversationRepository(ddb, logger, mockk(relaxed = true), sequence)
        private val chats = ConversationService(conversations, items.shares, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))
        private val purge = PurgeRepository(ddb, logger)
        private val deletions = ContentDeletionService(jobs, runner, purge, mockk(relaxed = true), mockk(relaxed = true), engine, scope, index = events) { now }
        private val log = MemoryOpLog(ddb, sequence)
        private val memoryRows = MemoryRepository(ddb, logger, EntityVersionRepository(ddb, logger), log)
        private val cleanup = MemoryCleanup(jobs, runner, memoryRows, chats, purge, engine, scope, index = events) { now }
        private val fixture = AgentSpecFixture()
        private val sync = BuildSyncService(
            conversations, mockk(relaxed = true), mockk(relaxed = true),
            ConversationManagementService(
                chats, conversations, items.shares, mockk(relaxed = true), mockk(relaxed = true), mockk(), mockk(), deletions, mockk(), mockk(relaxed = true),
                ContentFilter(emptyList()),
            ),
            fixture.graphRepo, fixture.graphService, fixture.specService, sequence, mockk(relaxed = true),
            parts = items.parts, instructions = items.instructions, versioning = items.versioning, syncChanges = items.feed,
            memorySync = MemorySyncService(memoryRows, MemoryService(memoryRows, mockk(), cleanup, mockk(), chats, scope), log),
        )
        private val worker = PurgeJobWorker(
            jobs, runner,
            mapOf(PurgeJobType.INDEX_EVENT to events, PurgeJobType.CONVERSATION to deletions, PurgeJobType.MEMORY to cleanup, PurgeJobType.MEMORY_VECTORS to cleanup),
            scope,
        ) { now }

        suspend fun push(customerId: String, vararg tables: Pair<String, String>): BuildSyncService.PushResult {
            val result = sync.push(customerId, Json.parseToJsonElement("{${tables.joinToString(",") { (table, rows) -> "\"$table\":[$rows]" }}}").jsonObject)
            scope.coroutineContext[Job]!!.children.toList().joinAll()
            items.backgroundWorkDone()
            events.sendSaved(seen.toList().also { seen.clear() })
            return result
        }

        suspend fun later(wait: Duration) {
            now = now.plus(wait)
            worker.processDueJobs()
        }

        /** What the queue got, as "customer event kind item", once each. */
        fun heard(): Set<String> = sent.map { listOf(it.customerId, it.type.wire, it.kind?.wire, it.itemKey ?: it.parentKey).joinToString(" ") }.toSet().also { sent.clear() }
    }

    @BeforeTest
    fun setUp() {
        InstructionsStack.recreateTables()
        DynamoDbLocal.recreate(
            CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_MEMORY_TABLE, PURGE_JOBS_TABLE, CONTENT_REPORTS_TABLE,
            SHARED_CONVERSATIONS_TABLE, CONTEXT_SNAPSHOTS_TABLE, VECTOR_SYNC_PENDING_TABLE, INSTRUCTION_USAGE_SEEN_TABLE, CODING_PREFERENCES_TABLE,
        )
    }

    private fun at(seconds: Long): String = Instant.now().plusSeconds(seconds).toString()

    private fun partRow(id: String, text: String, updatedAt: String) =
        """{"id":"$id","updatedAt":"$updatedAt","name":"Citations","snapshot":{"name":"Citations","text":"$text"}}"""

    private fun instructionRow(id: String, text: String, updatedAt: String) =
        """{"id":"$id","updatedAt":"$updatedAt","name":"Tone","snapshot":{"name":"Tone","blocks":[{"type":"text","text":"$text"}]}}"""

    private fun chatRow() = """{"id":"$chat","title":"Plants","space":"build","createdAt":"${at(-100)}","updatedAt":"${at(-90)}"}"""

    private fun messageRow(id: String, role: String, seconds: Long, after: String? = null) =
        """{"id":"$id","conversationId":"$chat","role":"$role","text":"Water them on Mondays.","createdAt":"${at(seconds)}"${after?.let { ""","previousMessageId":"$it"""" }.orEmpty()}}"""

    private fun memoryRow(op: String, seconds: Long, rest: String = "") =
        """{"id":"MEMOP#%013d#7f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5f01","op":"$op","target":"$memory","version":1,"type":"EDITED_BY_YOU","createdAt":"${at(seconds)}"$rest}"""
            .format(Instant.now().plusSeconds(seconds).toEpochMilli())

    private fun tombstone(table: String, id: String) = """{"table":"$table","id":"$id","deletedAt":"${at(0)}"}"""

    /** [push] on a server whose queue is there, and on one whose queue is away until later: the same is heard. */
    private fun heardAfter(expected: (BuildSyncService.PushResult) -> Set<String>, before: suspend Server.() -> Unit = {}, push: suspend Server.() -> BuildSyncService.PushResult) = runBlocking {
        for (away in listOf(false, true)) {
            setUp()
            with(Server()) {
                before()
                heard()
                this.away = away
                val result = push()
                assertEquals(emptyList(), result.rejected)
                if (away) {
                    assertEquals(emptySet(), heard())
                    later(Duration.ofMinutes(1))
                    this.away = false
                    later(Duration.ofHours(1))
                }
                assertEquals(expected(result), heard(), "queue away: $away")
            }
        }
    }

    private suspend fun Server.pushAll() = push(
        ada, "parts" to partRow(part, "Cite every claim.", at(-60)), "instructions" to instructionRow(instruction, "Be brief.", at(-60)),
        "conversations" to chatRow(), "messages" to listOf(messageRow(question, "user", -80), messageRow(answer, "assistant", -70, question)).joinToString(","),
        "memoryOps" to memoryRow("CREATE", -60, ""","text":"Prefers tea.","placements":[{"projectId":null,"kind":"CORE"}],"kind":"CORE""""),
    )

    private fun ids(result: BuildSyncService.PushResult) = result.partIds.getValue(part) to result.instructionIds.getValue(instruction)

    @Test
    fun `every kind a Mac made is told of`() = heardAfter({ result ->
        val (partId, instructionId) = ids(result)
        setOf("$ada upsert part $partId", "$ada upsert instruction $instructionId", "$ada upsert conversation $answer", "$ada upsert memory $memory")
    }) { pushAll() }

    @Test
    fun `every kind a Mac changed is told of`() {
        lateinit var made: Pair<String, String>
        val next = answer.dropLast(1) + "3"
        heardAfter(
            { setOf("$ada upsert part ${made.first}", "$ada upsert instruction ${made.second}", "$ada upsert conversation $next", "$ada upsert memory $memory") },
            before = { made = ids(pushAll()) },
        ) {
            push(
                ada, "parts" to partRow(made.first, "Cite every source.", at(60)), "instructions" to instructionRow(made.second, "Be very brief.", at(60)),
                "messages" to messageRow(next, "assistant", -50, question),
                "memoryOps" to memoryRow("SET_TEXT", -30, ""","text":"Prefers green tea.","previousText":"Prefers tea.""""),
            )
        }
    }

    @Test
    fun `every kind a Mac deleted is told of`() {
        lateinit var made: Pair<String, String>
        heardAfter(
            { setOf("$ada delete part ${made.first}", "$ada delete instruction ${made.second}", "$ada delete conversation $chat", "$ada delete memory $memory") },
            before = { made = ids(pushAll()) },
        ) {
            push(
                ada, "tombstones" to listOf(tombstone("instructions", made.second), tombstone("parts", made.first), tombstone("conversations", chat)).joinToString(","),
                "memoryOps" to memoryRow("DELETE", -10),
            )
        }
    }

    @Test
    fun `nobody's push has another account's items indexed or dropped, and an editor's change is told of as the owner's`() = runBlocking {
        with(Server()) {
            val (partId, instructionId) = ids(pushAll())
            heard()
            push(
                ben, "parts" to partRow(partId, "Ben's.", at(60)), "instructions" to instructionRow(instructionId, "Ben's.", at(60)),
                "messages" to messageRow(answer.dropLast(1) + "4", "assistant", -40, question),
                "memoryOps" to memoryRow("DELETE", -10),
                "tombstones" to listOf(tombstone("parts", partId), tombstone("instructions", instructionId), tombstone("conversations", chat)).joinToString(","),
            )
            later(Duration.ofHours(1))
            assertEquals(emptySet(), heard())

            items.shares.shareEntityWithCustomer(instructionId, ben, ada, ShareRole.EDIT)
            push(ben, "instructions" to instructionRow(instructionId, "Together.", at(120)))
            assertEquals(setOf("$ada upsert instruction $instructionId"), heard())
        }
    }

    @Test
    fun `a deleted part's and a deleted instruction's vectors go at once too, as their creator's`() = runBlocking {
        with(Server()) {
            val (partId, instructionId) = ids(pushAll())
            push(ada, "tombstones" to listOf(tombstone("instructions", instructionId), tombstone("parts", partId)).joinToString(","))
            coVerify(exactly = 1) { items.retrieval.deletePartVectors(ada, partId) }
            coVerify(exactly = 1) { items.retrieval.deleteInstructionVectors(ada, instructionId) }
            assertFalse(heard().isEmpty())
        }
    }
}
