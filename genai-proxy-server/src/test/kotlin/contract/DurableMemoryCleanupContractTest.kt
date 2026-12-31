package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_MEMORY_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.di.AppScope
import com.genflowly.models.IndexEvent
import com.genflowly.models.IndexKind
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemoryRun
import com.genflowly.models.api.MemoryRunOperation
import com.genflowly.models.api.MemorySourceType
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SnsNotifier
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.service.ConversationService
import com.genflowly.service.IndexEvents
import com.genflowly.service.MemoryCleanup
import com.genflowly.service.MemoryService
import com.genflowly.service.PurgeEscalation
import com.genflowly.service.PurgeJobRunner
import com.genflowly.service.PurgeJobWorker
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable

/**
 * A deleted memory leaves the replies that list it, the runs that learned it, its logs, versions and vectors,
 * wherever the server stopped on the way.
 */
@Tag("contract")
class DurableMemoryCleanupContractTest {
    private val logger = KotlinLogging.logger("DurableMemoryCleanupContractTest")
    private val ada = "CU-ada"
    private val vectors = mutableSetOf<String>()

    /** One run of the server, whose clock reads [now], which stops for good before its step number [stopsAt]: a write, or a deletion of vectors. */
    private inner class Server(private val now: Instant = Instant.now(), private val stopsAt: Int = Int.MAX_VALUE) {
        @Volatile private var steps = 0
        @Volatile var engineDown = false
        /** Called once, before the first write whose request names the text, or as vectors are deleted. */
        @Volatile var beforeWriteOf: Pair<String, suspend () -> Unit>? = null
        @Volatile var asVectorsGo: (suspend () -> Unit)? = null
        var vectorCalls = 0
        val told = mutableListOf<String>()
        val stopped get() = steps >= stopsAt
        private val scope = AppScope()

        @Synchronized private fun step() {
            steps++
            if (stopped) throw DynamoDbException.builder().message("stopped").statusCode(400).build()
        }

        private val ddb = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { proxy, method, args ->
            if (method.name == "queryPaginator") return@newProxyInstance QueryIterable(proxy as DynamoDbClient, args!!.first() as QueryRequest)
            if (stopped) throw DynamoDbException.builder().message("stopped").statusCode(400).build()
            if (method.name in WRITES) step()
            beforeWriteOf?.let { (text, act) -> if (method.name in WRITES && text in args!!.first().toString()) { beforeWriteOf = null; runBlocking { act() } } }
            try { method.invoke(DynamoDbLocal.client, *args.orEmpty()) } catch (e: InvocationTargetException) { throw e.targetException }
        } as DynamoDbClient
        private val engine = mockk<RetrievalServerClient> {
            coEvery { deleteMemoryVectors(any(), any()) } answers {
                step()
                vectorCalls++
                asVectorsGo?.let { asVectorsGo = null; runBlocking { it() } }
                if (!engineDown) synchronized(vectors) { vectors -= secondArg<String>() }
                !engineDown
            }
        }
        val indexed = mutableListOf<IndexEvent>()
        private val index = mockk<IndexEvents> {
            every { now() } returns now
            every { deleted(any(), any(), any()) } answers { IndexEvent.deleted(firstArg(), secondArg(), thirdArg(), now) }
            coEvery { request(any()) } answers { indexed += firstArg<IndexEvent>() }
        }
        private val support = mockk<SnsNotifier> { coEvery { notifySupport(any(), any()) } answers { told += secondArg<String>() } }
        val jobs = PurgeJobRepository(ddb)
        private val runner = PurgeJobRunner(jobs) { now }
        val memories = MemoryRepository(ddb, logger, EntityVersionRepository(ddb, logger), MemoryOpLog(ddb, BuildSyncSequenceRepository(ddb, logger)))
        private val conversations = ConversationService(
            ConversationRepository(ddb, logger, mockk(relaxed = true), reads = ConversationReads()), mockk(), mockk(), mockk(), mockk(), mockk(), mockk(),
        )
        val cleanup = MemoryCleanup(
            jobs, runner, memories, conversations, PurgeRepository(ddb, logger), engine, scope,
            PurgeEscalation(jobs, support) { now }, index,
        ) { now }
        val service = MemoryService(memories, mockk(), cleanup, mockk(), conversations, scope)
        private val worker = PurgeJobWorker(jobs, runner, listOf(PurgeJobType.MEMORY, PurgeJobType.MEMORY_RUNS, PurgeJobType.MEMORY_VECTORS).associateWith { cleanup }, scope) { now }

        suspend fun sweep() = worker.processDueJobs()
        suspend fun backgroundWorkDone() = scope.coroutineContext[Job]!!.children.toList().joinAll()
    }

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_PREFERENCES_TABLE, CONVERSATION_TABLE, MESSAGE_TABLE, PURGE_JOBS_TABLE)
        vectors.clear()
    }

    /** A memory that chat C1 learned with run R1 and chat C2 changed with run R2. */
    private suspend fun learned(id: String, text: String) {
        val memories = Server().memories
        fun cause(type: MemoryChangeType, n: Int) = MemoryChangeCause(type, MemorySourceType.CONVERSATION, conversationId = "C$n", runId = "R$n")
        val first = memories.createMemory(
            ada, text, listOf(MemoryPlacement(null, MemoryKind.CORE)), null, MemorySourceType.CONVERSATION, "C1", cause(MemoryChangeType.LEARNED, 1), memoryId = id,
        )
        assertTrue(memories.updateMemoryText(ada, first, "$text Still.", cause(MemoryChangeType.UPDATED, 2)))
        put(CUSTOMER_MEMORY_TABLE, "customerId" to s(ada), "memoryId" to s("MEMUSE#${id.removePrefix("MEM#")}#t"), "conversationId" to s("C9"))
        vectors += id
    }

    /** Both chats' replies and runs name all of [memories]. */
    private suspend fun named(vararg memories: Pair<String, String>) = (1..2).forEach { n ->
        val facts = memories.joinToString(",", "[", "]") { (id, text) -> """{"memoryId":"$id","text":"$text"}""" }
        put(MESSAGE_TABLE, "conversationId" to s("C$n"), "messageId" to s("M$n"), "customerId" to s(ada), "learnedFactsJson" to s(facts))
        run("R$n", Instant.now().minusSeconds(3_600), memories.map { (id, text) -> MemoryRunOperation("ADD", id, text, "said $text", 1, "applied") })
    }

    private suspend fun run(id: String, at: Instant, operations: List<MemoryRunOperation>) =
        Server().memories.putRun(ada, MemoryRun(id, "conversation", startedAt = at.toString(), durationMs = 1, operations = operations))

    private fun put(table: String, vararg item: Pair<String, AttributeValue>) { DynamoDbLocal.client.putItem { it.tableName(table).item(mapOf(*item)) } }
    private fun rows(table: String) = DynamoDbLocal.client.scan { it.tableName(table).consistentRead(true) }.items()
    /** The rows, of every table, that still hold [text], but for the operations the Macs pull. */
    private fun holding(text: String) =
        listOf(CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, CUSTOMER_PREFERENCES_TABLE, MESSAGE_TABLE, PURGE_JOBS_TABLE).flatMap { table -> rows(table).filter { text in it.toString() && "opJson" !in it }.map { table to it.keys } }

    @Test
    fun `wherever the server stops, the next one finishes, and says nothing of a memory that wasn't deleted`() = runBlocking<Unit> {
        for (everything in listOf(false, true)) {
            var points = 0
            while (true) {
                setUp()
                val (secret, other) = "Eats no meat." to "Rides a bike."
                learned("MEM#1", secret)
                if (!everything) learned("MEM#2", other)
                named("MEM#1" to secret, "MEM#2" to other)

                val server = Server(stopsAt = ++points)
                val asked = runCatching { if (everything) server.service.deleteAllMemories(ada) else server.service.deleteMemory(ada, "MEM#1") }.isSuccess
                server.backgroundWorkDone()
                val at = "stopped before step $points, everything: $everything"

                val deleted = !Server().memories.exists(ada, "MEM#1")
                assertTrue(deleted || !asked, at)
                assertEquals(emptyList(), rows(PURGE_JOBS_TABLE).filter { secret in it.toString() }, "$at: a job holds ids only")
                if (!deleted) assertFalse(rows(PURGE_JOBS_TABLE).any { it.getValue("type").s() == "MEMORY" }, at)

                // The lease of a job under way ends first; the last look comes after the final sweep's time.
                for (minutes in listOf(31L, 62L, 1_000L)) Server(Instant.now().plusSeconds(minutes * 60)).sweep()

                if (deleted) {
                    assertEquals(emptyList(), holding(secret), at)
                    assertFalse("MEM#1" in vectors, at)
                    assertEquals(emptyList(), rows(CUSTOMER_MEMORY_TABLE).filter { it.getValue("memoryId").s().startsWith("MEMUSE#1#") }, at)
                } else {
                    assertTrue(holding(secret).any { it.first == MESSAGE_TABLE } && holding(secret).any { it.first == ENTITY_VERSIONS_TABLE }, at)
                    assertTrue("MEM#1" in vectors, at)
                }
                if (!everything) {
                    assertEquals(5, holding(other).count { it.first != ENTITY_VERSIONS_TABLE }, "$at: what others show of the other memory stays")
                    assertTrue("MEM#2" in vectors, at)
                }
                assertTrue(rows(PURGE_JOBS_TABLE).none { "pendingShard" in it }, at)
                if (!server.stopped) break
            }
            assertTrue(points > 8, "only $points points")
        }
    }

    @Test
    fun `a job that runs twice, at the same moment or after another, changes nothing more`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        learned("MEM#2", "Rides a bike.")
        named("MEM#1" to "Eats no meat.", "MEM#2" to "Rides a bike.")
        assertTrue(Server().memories.deleteMemory(ada, "MEM#1"))
        val later = Server(Instant.now().plusSeconds(3_600))
        val job = later.jobs.get(PurgeJobType.MEMORY, ada, "MEM#1")!!

        (1..4).map { async(Dispatchers.IO) { later.cleanup.run(job) } }.awaitAll()
        val after = listOf(CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, MESSAGE_TABLE).map { rows(it).toSet() }
        later.cleanup.run(job)

        assertEquals(after, listOf(CUSTOMER_MEMORY_TABLE, ENTITY_VERSIONS_TABLE, MESSAGE_TABLE).map { rows(it).toSet() })
        assertEquals(emptyList(), holding("Eats no meat."))
        assertEquals(setOf("MEM#2"), vectors)
    }

    @Test
    fun `memories deleted at the same moment don't bring each other's words back`() = runBlocking<Unit> {
        repeat(5) {
            setUp()
            val ids = (1..4).map { "MEM#$it" }
            ids.forEach { learned(it, "Secret of $it.") }
            named(*ids.map { it to "Secret of $it." }.toTypedArray())
            val server = Server()

            ids.map { async(Dispatchers.IO) { server.service.deleteMemory(ada, it) } }.awaitAll()
            server.backgroundWorkDone()
            for (minutes in listOf(2L, 20L)) Server(Instant.now().plusSeconds(minutes * 60)).sweep()

            assertEquals(emptyList(), holding("Secret of"))
        }
    }

    @Test
    fun `a job of an account deleted meanwhile ends and writes nothing of the account's again`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        named("MEM#1" to "Eats no meat.")
        assertTrue(Server().memories.deleteMemory(ada, "MEM#1"))
        val content = listOf(CUSTOMER_MEMORY_TABLE, MESSAGE_TABLE, CUSTOMER_PREFERENCES_TABLE, CONVERSATION_TABLE)
        content.forEach { DynamoDbLocal.recreate(it) }

        for (minutes in listOf(1L, 60L)) Server(Instant.now().plusSeconds(minutes * 60)).sweep()

        content.forEach { assertEquals(emptyList(), rows(it), it) }
        assertEquals(emptyList(), rows(ENTITY_VERSIONS_TABLE))
        assertEquals(listOf("DONE"), rows(PURGE_JOBS_TABLE).map { it["state"]?.s() })
    }

    @Test
    fun `a job without the fields added later runs from the start, and jobs of types this server doesn't know hold none up`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        named("MEM#1" to "Eats no meat.")
        assertTrue(Server().memories.deleteMemory(ada, "MEM#1"))
        val due = "2026-01-02T00:00:00Z"
        put(
            PURGE_JOBS_TABLE, "jobKey" to s("MEMORY#$ada#MEM#1"), "type" to s("MEMORY"), "customerId" to s(ada), "itemId" to s("MEM#1"),
            "attempts" to AttributeValue.fromN("0"), "pendingShard" to s("PENDING"), "dueAt" to s(due),
        )
        repeat(40) {
            put(PURGE_JOBS_TABLE, "jobKey" to s("NEWER#$it"), "type" to s("NEWER"), "customerId" to s(ada), "pendingShard" to s("PENDING"), "dueAt" to s("2026-01-01T00:00:00Z"))
        }

        Server().sweep()

        assertEquals(emptyList(), holding("Eats no meat."))
        assertEquals(emptySet(), vectors)
        assertEquals("DONE", rows(PURGE_JOBS_TABLE).single { it.getValue("jobKey").s() == "MEMORY#$ada#MEM#1" }["state"]?.s())
    }

    @Test
    fun `vectors that can't be deleted now keep neither the replies nor the text, and are tried again`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        named("MEM#1" to "Eats no meat.")
        val server = Server().also { it.engineDown = true }

        server.service.deleteMemory(ada, "MEM#1")
        server.backgroundWorkDone()

        assertEquals(emptyList(), holding("Eats no meat."))
        assertEquals(setOf("MEM#1"), vectors)
        for (minutes in listOf(2L, 30L)) Server(Instant.now().plusSeconds(minutes * 60)).sweep()
        assertEquals(emptySet(), vectors)
        assertTrue(rows(PURGE_JOBS_TABLE).none { "pendingShard" in it })
    }

    @Test
    fun `forgetting everything leaves what is learned after it, however late it is finished`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        named("MEM#1" to "Eats no meat.")
        put(CUSTOMER_MEMORY_TABLE, "customerId" to s(ada), "memoryId" to s("MEMUSE#lost#t"), "conversationId" to s("C9"))
        val server = Server()
        val runs = server.cleanup.requestRuns(ada)
        assertTrue(server.memories.deleteMemory(ada, "MEM#1"))

        learned("MEM#2", "Rides a bike.")
        run("R3", runs.requestedAt.plusSeconds(5), listOf(MemoryRunOperation("ADD", "MEM#2", "Rides a bike.", null, 1, "applied")))
        for (minutes in listOf(1L, 30L)) Server(Instant.now().plusSeconds(minutes * 60)).sweep()

        assertEquals(emptyList(), holding("Eats no meat."))
        val left = rows(CUSTOMER_MEMORY_TABLE).map { it.getValue("memoryId").s() }.filterNot { it.startsWith("MEMOP#") }
        assertEquals(setOf("MEM#2", "MEMUSE#2#t", "MEMRUN#R3"), left.toSet())
    }

    @Test
    fun `an attempt that ends after the memory was made and deleted again leaves the new deletion to do`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        assertTrue(Server().memories.deleteMemory(ada, "MEM#1"))
        val last = Server(Instant.now().plusSeconds(3_600))
        last.asVectorsGo = {
            last.asVectorsGo = {
                learned("MEM#1", "Eats fish.")
                named("MEM#1" to "Eats fish.")
                assertTrue(Server().memories.deleteMemory(ada, "MEM#1"))
            }
        }

        last.sweep()

        assertTrue(holding("Eats fish.").isNotEmpty())
        val job = last.jobs.get(PurgeJobType.MEMORY, ada, "MEM#1")!!
        assertTrue(job.dueAt != null && job.steps.isEmpty(), "$job")
        Server(Instant.now().plusSeconds(3_600)).sweep()
        assertEquals(emptyList(), holding("Eats fish."))
        assertEquals(emptySet(), vectors)
    }

    @Test
    fun `a memory made again while the job runs keeps its history and vectors`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        val first = Server()
        first.service.deleteMemory(ada, "MEM#1")
        first.backgroundWorkDone()
        named("MEM#1" to "Eats no meat.")
        val server = Server(Instant.now().plusSeconds(3_600)).also { it.beforeWriteOf = "MEMRUN#R1" to { learned("MEM#1", "Eats fish.") } }

        server.sweep()

        assertEquals(null, server.beforeWriteOf)
        assertTrue(Server().memories.exists(ada, "MEM#1"))
        assertEquals(2, Server().memories.versionsOf("MEM#1").size)
        assertTrue(rows(CUSTOMER_MEMORY_TABLE).any { it.getValue("memoryId").s() == "MEMUSE#1#t" })
        assertEquals(0, server.vectorCalls)
        assertEquals(setOf("MEM#1"), vectors)
    }

    @Test
    fun `a memory made again before the job's last look stays in the replies and runs that show it`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        val first = Server()
        first.service.deleteMemory(ada, "MEM#1")
        first.backgroundWorkDone()
        learned("MEM#1", "Eats fish.")
        named("MEM#1" to "Eats fish.")
        fun shown() = holding("Eats fish.").count { (table, keys) -> table == MESSAGE_TABLE || "runJson" in keys }
        assertEquals(4, shown())

        Server(Instant.now().plusSeconds(3_600)).sweep()

        assertEquals(4, shown())
        assertTrue(rows(PURGE_JOBS_TABLE).none { "pendingShard" in it })
    }

    @Test
    fun `a memory made again just as its vectors go is indexed again`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        assertTrue(Server().memories.deleteMemory(ada, "MEM#1"))
        val now = Instant.now().plusSeconds(1)
        val server = Server(now).also { it.asVectorsGo = { learned("MEM#1", "Eats fish.") } }

        server.sweep()

        assertEquals(IndexEvent.saved(ada, IndexKind.MEMORY, "MEM#1", now), server.indexed.last())
    }

    @Test
    fun `a reply and a run written after the job looked are looked at again, though the history is gone`() = runBlocking<Unit> {
        learned("MEM#1", "Eats no meat.")
        val server = Server()
        server.service.deleteMemory(ada, "MEM#1")
        server.backgroundWorkDone()
        assertEquals(emptyList(), holding("Eats no meat."))

        named("MEM#1" to "Eats no meat.")
        Server(Instant.now().plusSeconds(3_600)).sweep()

        assertEquals(emptyList(), holding("Eats no meat."))
    }

    @Test
    fun `a run that began before everything was forgotten goes, though it is written after`() = runBlocking<Unit> {
        val server = Server()
        server.service.deleteAllMemories(ada)
        server.backgroundWorkDone()

        run("R1", Instant.now().minusSeconds(5), listOf(MemoryRunOperation("ADD", "MEM#1", "Eats no meat.", null, 1, "applied")))
        Server(Instant.now().plusSeconds(3_600)).sweep()

        assertEquals(emptyList(), holding("Eats no meat."))
    }

    @Test
    fun `an unreachable vector DB is tried once a sweep for all of an account's memories, and support hears once`() = runBlocking<Unit> {
        val ids = (1..30).map { "MEM#$it" }
        ids.forEach { learned(it, "Secret of $it.") }
        val server = Server().also { it.engineDown = true }
        server.service.deleteAllMemories(ada)
        server.backgroundWorkDone()
        assertEquals(1, server.vectorCalls)
        assertEquals(emptyList(), holding("Secret of"))

        val told = mutableListOf<String>()
        for (days in listOf(1L, 40L, 41L, 42L)) {
            val later = Server(Instant.now().plusSeconds(days * 86_400)).also { it.engineDown = true }
            later.sweep()
            assertTrue(later.vectorCalls <= 2, "${later.vectorCalls} calls on day $days")
            told += later.told
        }
        assertEquals(1, told.size, "$told")
        assertTrue("MEMORY_VECTORS#$ada" in told.single() && ids.none { "$it\n" in told.single() })
        assertEquals(ids.toSet(), vectors)

        Server(Instant.now().plusSeconds(50 * 86_400)).sweep()
        assertEquals(emptySet(), vectors)
        assertTrue(rows(PURGE_JOBS_TABLE).none { "pendingShard" in it })
    }

    @Test
    fun `vectors left while the account's job ends are deleted by it, and waived ones end it`() = runBlocking<Unit> {
        val now = Instant.now()
        val server = Server(now.plusSeconds(1))
        vectors += setOf("MEM#1", "MEM#2")
        assertTrue(server.jobs.leaveVectors(ada, "MEM#1", now))
        server.asVectorsGo = { server.jobs.leaveVectors(ada, "MEM#2", now) }
        server.sweep()
        assertEquals(setOf("MEM#2"), server.jobs.get(PurgeJobType.MEMORY_VECTORS, ada)!!.memoryIds)
        Server(now.plusSeconds(2)).sweep()
        assertEquals(emptySet(), vectors)
        assertTrue(rows(PURGE_JOBS_TABLE).none { "pendingShard" in it })

        assertTrue(server.jobs.leaveVectors(ada, "MEM#3", now))
        val job = server.jobs.get(PurgeJobType.MEMORY_VECTORS, ada)!!
        server.jobs.addWarningOnce(job, PurgeEscalation.VECTORS_UNREACHABLE)
        assertTrue(server.jobs.waiveVectors(job.jobKey, PurgeEscalation.WAIVABLE, "ADMIN-1", "cluster deleted", now))
        val waived = Server(now.plusSeconds(3)).also { it.sweep() }
        assertEquals(0, waived.vectorCalls)
        assertTrue(rows(PURGE_JOBS_TABLE).none { "pendingShard" in it })
    }

    private fun s(value: String) = AttributeValue.fromS(value)

    private companion object {
        val WRITES = setOf("putItem", "updateItem", "deleteItem", "batchWriteItem", "transactWriteItems")
    }
}
