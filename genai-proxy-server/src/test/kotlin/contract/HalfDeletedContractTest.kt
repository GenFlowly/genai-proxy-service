package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_HELPERS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROJECTS_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PURGE_JOBS_TABLE
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.models.Instruction
import com.genflowly.models.Part
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.PartFollowerRepository
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeJob
import com.genflowly.repository.PurgeJobRepository
import com.genflowly.repository.PurgeJobType
import com.genflowly.repository.PurgeRepository
import com.genflowly.repository.SequenceClock
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.service.AgentSpecService
import com.genflowly.service.BuildSyncService
import com.genflowly.service.ContentFilter
import com.genflowly.service.DeveloperKeyCaller
import com.genflowly.service.GraphService
import com.genflowly.service.InstructionService
import com.genflowly.service.ItemLists
import com.genflowly.service.ItemReaders
import com.genflowly.service.PartService
import com.genflowly.service.PurgeJobRunner
import com.genflowly.service.PurgeJobWorker
import com.genflowly.service.SharedUsersResolver
import io.mockk.mockk
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable

/**
 * A deletion takes several writes, and the server can stop after any of them. Whichever it was, the same
 * deletion asked for again goes through, and every Mac that held the item lets go of it.
 */
@Tag("contract")
class HalfDeletedContractTest {
    private val logger = KotlinLogging.logger("HalfDeletedContractTest")
    private val clock = SequenceClock()
    private val ada = "CU-ada"
    private val bob = "CU-bob"

    /** One run of the server, which stops for good before its write number [stopsAt], or runs [between] before its write number [at]. */
    private inner class Server(private val stopsAt: Int = Int.MAX_VALUE, private val at: Int = 0, private val between: suspend () -> Unit = {}) {
        /** How long each sync number takes. */
        @Volatile var slowMs = 0L
        /** Whose sync numbers can't be taken. */
        @Volatile var unnumbered: String? = null
        /** While it is set, nobody can read who an item is shared with. */
        @Volatile var sharesUnread = false
        @Volatile private var writes = 0
        val stopped get() = writes >= stopsAt
        val reached get() = writes >= at
        private val background = CoroutineScope(Job() + Dispatchers.IO)
        private val ddb = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(DynamoDbClient::class.java)) { proxy, method, args ->
            if (method.name == "queryPaginator") return@newProxyInstance QueryIterable(proxy as DynamoDbClient, args!!.first() as QueryRequest)
            if (sharesUnread && (args?.firstOrNull() as? QueryRequest)?.tableName() == SHARED_INSTRUCTIONS_TABLE) throw DynamoDbException.builder().message("busy").statusCode(500).build()
            if (unnumbered != null && (args?.firstOrNull() as? TransactWriteItemsRequest)?.transactItems()?.first()?.update()?.key()?.get("customerId")?.s() == unnumbered) {
                throw DynamoDbException.builder().message("busy").statusCode(500).build()
            }
            if (method.name == "transactWriteItems") Thread.sleep(slowMs)
            if (method.name in WRITES && ++writes == at) runBlocking { between() }
            if (stopped) throw DynamoDbException.builder().message("stopped").statusCode(400).build()
            try { method.invoke(DynamoDbLocal.client, *args.orEmpty()) } catch (e: InvocationTargetException) { throw e.targetException }
        } as DynamoDbClient

        private val reads = ConversationReads()
        private val lists = ItemLists(ddb, reads)
        val sequence = BuildSyncSequenceRepository(ddb, logger, background = background, now = clock)
        val feed = SyncChangeRepository(ddb, sequence)
        val graphs = GraphRepository(ddb, logger)
        private val followers = PartFollowerRepository(ddb)
        val parts = PartService(lists.partRepository, lists.shares, mockk(relaxed = true), ContentFilter(emptyList()), null, lists.versions, followers = followers, syncChanges = feed)
        val instructions = InstructionService(
            lists.instructionRepository, lists.shares, mockk(relaxed = true), SharedUsersResolver(lists.shares, CustomerProfileRepository(ddb, logger)), mockk(), mockk(), mockk(), mockk(relaxed = true),
            com.genflowly.di.AppScope(), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()), lists.versions, parts, followers, syncChanges = feed,
        )
        val agents = GraphService(graphs, lists.instructionRepository, mockk(relaxed = true), mockk(relaxed = true), versions = lists.versions, buildSync = sequence, reads = reads)
        private val sync = BuildSyncService(
            ConversationRepository(ddb, logger, mockk(relaxed = true), sequence, reads), ProjectRepository(ddb, logger, sequence), mockk(), mockk(), graphs, agents,
            AgentSpecService(agents, mockk(relaxed = true), lists.instructionRepository, lists.instructions, reads = reads), sequence,
            parts = parts, instructions = instructions, syncChanges = feed,
        )

        suspend fun agent(id: String, type: String = "CODING_AGENT") {
            graphs.createCustomerGraphNode(ada, "NOD-$id", type, "Step", """{"prompt":"Do it."}""")
            graphs.createCustomerGraph(ada, id, "Agent $id", isDefault = false, nodeIds = listOf("NOD-$id"), edges = """{"edges":[]}""", entryPoint = "NOD-$id", category = "CODE")
            sequence.allocate(ada) { seq -> listOf(graphs.syncStamp(id, seq)) }
        }

        suspend fun instruction(id: String) {
            for (version in 1..2) lists.instructionRepository.saveInstruction(Instruction(id, ada, "Name", "Text $version", version))
            lists.shares.shareEntityWithCustomer(id, bob, ada, ShareRole.VIEW)
            instructions.changed(id, ada)
        }

        suspend fun part(id: String) {
            for (version in 1..2) lists.versions.transact(listOf(lists.partRepository.versionPut(Part(id, ada, "Name", "Text $version", version))), "part")
            lists.shares.shareEntityWithCustomer(id, bob, ada, ShareRole.VIEW)
            parts.changed(id, ada)
        }

        /** What is new for [mac]'s account, taken in by it. */
        suspend fun pull(mac: Mac) {
            do {
                val page = reads.leased("mac") { sync.pull(mac.account, mac.cursor, 200) }
                mac.takes(page)
            } while (page.getValue("hasMore").jsonPrimitive.content == "true")
        }

        private val jobs = PurgeJobRepository(ddb)

        /** One sweep of the jobs that tell people later. */
        suspend fun sweep() {
            val owner: suspend (String) -> String? = { if (it.startsWith("PRT-")) lists.partRepository.getLatest(it, consistent = true)?.creator else instructions.latestRow(it)?.creator }
            PurgeJobWorker(jobs, PurgeJobRunner(jobs), mapOf(PurgeJobType.READERS to ItemReaders(lists.shares, null, feed, owner)), com.genflowly.di.AppScope()).processDueJobs()
        }

        suspend fun waiting(): List<PurgeJob> = jobs.dueJobs(Instant.now().plusSeconds(864_000), 100)

        val readers = ItemReaders(lists.shares, null, feed)
        val purge = PurgeRepository(ddb, logger)

        fun sharedWith(id: String) = runBlocking { lists.shares.getSharesForEntity(id).map { it.first } }

        suspend fun unshare(id: String) = lists.shares.unshareEntityWithCustomer(id, bob)

        /** An account's deletion as [com.genflowly.service.AccountDeletionService] does it: what its creator still has, taken away. */
        suspend fun deleteAccountsItems(account: String) {
            purge.instructionIdsByCreator(account).forEach { id -> readers.takingAway(id, owner = null) { purge.deleteInstruction(id) } }
            purge.partIdsByCreator(account).forEach { id -> readers.takingAway(id, owner = null) { purge.deletePart(id) } }
        }

        fun stop() = background.cancel()
    }

    private class Mac(val account: String) {
        var cursor: String? = null
        val held = mutableSetOf<Pair<String, String>>()
        private fun JsonObject.rows(name: String) = this[name]?.jsonArray.orEmpty().map { it.jsonObject }
        private fun JsonObject.field(name: String) = getValue(name).jsonPrimitive.content
        fun takes(page: JsonObject) {
            for (table in listOf("agents", "instructions", "parts")) page.rows(table).forEach { held += table to it.field("id") }
            page.rows("tombstones").forEach { held -= it.field("table") to it.field("id") }
            cursor = page.field("cursor")
        }
    }

    @BeforeEach
    fun setUp() {
        ItemLists.recreateTables()
        DynamoDbLocal.recreate(
            CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, CUSTOMER_AGENT_USAGE_TABLE, CUSTOMER_HELPERS_TABLE, CUSTOMER_PREFERENCES_TABLE,
            CONVERSATION_TABLE, MESSAGE_TABLE, CUSTOMER_PROJECTS_TABLE, PART_FOLLOWERS_TABLE, PURGE_JOBS_TABLE,
        )
    }

    /** Stops [delete] before each of its writes in turn, with a pull after it, then asks for it again. */
    private fun atEveryPoint(table: String, holders: List<String>, make: suspend Server.(String) -> Unit, delete: suspend Server.(String) -> Unit) = runBlocking<Unit> {
        var points = 0
        while (true) {
            val id = "${PREFIXES.getValue(table)}${++points}"
            Server().run { make(id); stop() }
            val macs = holders.map { Mac(it) }.onEach { Server().run { pull(it); stop() }; assertTrue(table to id in it.held, "${it.account} holds it") }
            val server = Server(stopsAt = points)
            val failed = runCatching { server.delete(id) }.isFailure
            server.stop()
            Server().run {
                macs.forEach { pull(it) }
                delete(id)
                macs.forEach { pull(it) }
                stop()
            }
            assertEquals(emptyList(), macs.filter { table to id in it.held }.map { it.account }, "still hold it, stopped before write $points (failed: $failed)")
            if (!server.stopped) break
        }
        assertTrue(points > 2, "only $points points")

        points = 0
        while (true) {
            val id = "${PREFIXES.getValue(table)}between-${++points}"
            Server().run { make(id); stop() }
            val macs = holders.map { Mac(it) }.onEach { Server().run { pull(it); stop() } }
            val server = Server(at = points, between = { Server().run { macs.forEach { pull(it) }; stop() } })
            server.delete(id)
            server.stop()
            Server().run { macs.forEach { pull(it) }; stop() }
            assertEquals(emptyList(), macs.filter { table to id in it.held }.map { it.account }, "still hold it after a pull before write $points")
            if (!server.reached) break
        }
    }

    @Test
    fun `an agent`() = atEveryPoint("agents", listOf(ada), { agent(it) }, { agents.deleteAgent(ada, it) })

    @Test
    fun `an instruction, for everyone it is shared with`() =
        atEveryPoint("instructions", listOf(ada, bob), { instruction(it) }, { instructions.deleteInstruction(ada, it) })

    @Test
    fun `a part, for everyone it is shared with`() = atEveryPoint("parts", listOf(ada, bob), { part(it) }, { parts.deletePart(ada, it) })

    /** What a server from before deletions were numbered in one left: the steps gone and the agent not, or both and no number. */
    @Test
    fun `an agent an earlier version half deleted`() = runBlocking<Unit> {
        for ((id, graphToo) in listOf("GRP-steps" to false, "GRP-both" to true)) {
            val server = Server()
            server.agent(id)
            val mac = Mac(ada).also { server.pull(it) }
            server.graphs.deleteCustomerGraphNode("NOD-$id")
            if (graphToo) server.graphs.deleteCustomerGraph(id)
            server.pull(mac)
            assertTrue("agents" to id in mac.held, id)

            assertFailsWith<NotFoundException> { server.agents.deleteAgent(bob, id) }
            server.pull(mac)
            assertTrue("agents" to id in mac.held, "$id, asked for by someone else")
            server.agents.deleteAgent(ada, id)

            server.pull(mac)
            assertEquals(emptySet(), mac.held, id)
        }
    }

    @Test
    fun `an agent whose coding step is taken out leaves the Macs, and is deleted there too if one still has it`() = runBlocking<Unit> {
        val server = Server()
        server.agent("GRP-1")
        val mac = Mac(ada).also { server.pull(it) }
        val current = server.agents.publishedAgent("GRP-1")!!
        val step = EditorGraphNode("answer", "RESPONSE_GENERATOR", "Answer", """{"output_key":"generated_response","input_template":"Hi"}""")
        val ordinary = current.snapshot.copy(category = null, entryPoint = "answer", edges = """{"edges":[]}""", nodes = listOf(step))
        val plan = server.agents.planAgentCommit(ada, "GRP-1", current, ordinary, current.version + 1, isDefault = false, validate = false)
        assertTrue(server.agents.commitAgent(ada, plan, current, VersionReason.COMMITTED))

        val late = Mac(ada).also { it.cursor = mac.cursor; it.held += mac.held }
        server.pull(mac)
        assertEquals(emptySet(), mac.held)
        server.agents.deleteAgent(ada, "GRP-1")
        server.pull(late)
        assertEquals(emptySet(), late.held)
    }

    @Test
    fun `a developer key deletes no agent with a coding step, half deleted or with a step nobody knows`() = runBlocking<Unit> {
        val server = Server()
        for (id in listOf("GRP-whole", "GRP-half", "GRP-unknown")) server.agent(id)
        server.graphs.deleteCustomerGraphNode("NOD-GRP-half")
        DynamoDbLocal.client.deleteItem {
            it.tableName(CUSTOMER_GRAPH_NODES_TABLE).key(mapOf("nodeId" to AttributeValue.fromS("NOD-GRP-unknown"), "version" to AttributeValue.fromN("0")))
        }

        for (id in listOf("GRP-whole", "GRP-half", "GRP-unknown")) {
            assertFailsWith<InvalidInputException>(id) { withContext(DeveloperKeyCaller) { server.agents.deleteAgent(ada, id) } }
            assertTrue(server.graphs.getCustomerGraph(id) != null, id)
            server.agents.deleteAgent(ada, id)
        }
    }

    @Test
    fun `an agent no Mac ever had takes no number`() = runBlocking<Unit> {
        val server = Server()
        server.graphs.createCustomerGraphNode(ada, "NOD-1", "RESPONSE_GENERATOR", "Step", "{}")
        server.graphs.createCustomerGraph(ada, "GRP-1", "Agent", isDefault = false, nodeIds = listOf("NOD-1"), edges = "{}", entryPoint = "NOD-1", category = "CONVERSATION")

        server.agents.deleteAgent(ada, "GRP-1")

        assertEquals(null, server.graphs.getCustomerGraph("GRP-1"))
        assertEquals(0, server.sequence.current(ada))
    }

    @Test
    fun `nothing is deleted while nobody can read who to tell`() = runBlocking<Unit> {
        val server = Server()
        server.instruction("INS-1")
        server.part("PRT-1")
        server.sharesUnread = true

        assertFailsWith<DynamoDbException> { server.instructions.deleteInstruction(ada, "INS-1") }
        assertFailsWith<DynamoDbException> { server.parts.deletePart(ada, "PRT-1") }

        server.sharesUnread = false
        val mac = Mac(bob).also { server.pull(it) }
        assertEquals(setOf("instructions" to "INS-1", "parts" to "PRT-1"), mac.held)
    }

    @Test
    fun `a change whose readers couldn't be read reaches their Macs once they can, after a restart too`() = runBlocking<Unit> {
        val server = Server()
        server.instruction("INS-1")
        server.part("PRT-1")
        val before = server.sequence.current(bob)
        val owners = server.sequence.current(ada)

        server.sharesUnread = true
        server.instructions.changed("INS-1", ada)
        server.parts.changed("PRT-1", ada)
        assertEquals(before to owners + 2, server.sequence.current(bob) to server.sequence.current(ada), "the owner hears at once")
        server.sweep()
        assertEquals(before, server.sequence.current(bob), "still unread")
        server.stop()
        assertEquals(setOf("INS-1", "PRT-1"), Server().waiting().map { it.itemId!!.substringBeforeLast('#') }.toSet())

        makeDue()
        Server().run { sweep(); stop() }

        val again = Server()
        assertEquals(before + 2 to owners + 4, again.sequence.current(bob) to again.sequence.current(ada))
        assertEquals(emptyList(), again.waiting())
        again.sweep()
        assertEquals(before + 2, again.sequence.current(bob), "told once")
    }

    @Test
    fun `a reader whose number couldn't be taken hears after a restart, and one whose account went meanwhile takes none`() = runBlocking<Unit> {
        val server = Server()
        for (id in listOf("INS-1", "INS-2")) server.instruction(id)
        val before = server.sequence.current(bob)
        server.unnumbered = bob
        server.instructions.changed("INS-1", ada)
        withTimeout(20_000) { while (server.waiting().isEmpty()) delay(50) }
        server.stop()

        val job = Server().waiting().single()
        assertEquals(bob to "INS-1", job.customerId to job.itemId!!.substringBeforeLast('#'))
        Server().run { sweep(); stop() }
        assertEquals(before + 1, Server().sequence.current(bob))

        val late = Server().also { it.unnumbered = bob }
        late.instructions.changed("INS-2", ada)
        withTimeout(20_000) { while (late.waiting().isEmpty()) delay(50) }
        late.stop()
        val now = Instant.now()
        PurgeJobRepository(DynamoDbLocal.client).createIfAbsent(PurgeJob(PurgeJobType.ACCOUNT, bob, requestedAt = now), now.plusSeconds(3_600))
        Server().run { sweep(); stop() }

        assertEquals(before + 1, Server().sequence.current(bob), "the account is going")
        assertEquals(listOf(PurgeJobType.ACCOUNT), Server().waiting().map { it.type })
    }

    @Test
    fun `an item deleted before its readers could be told stays gone for them, and the job ends`() = runBlocking<Unit> {
        val server = Server()
        server.instruction("INS-1")
        val mac = Mac(bob).also { server.pull(it) }
        server.sharesUnread = true
        server.instructions.changed("INS-1", ada)
        server.sharesUnread = false
        server.instructions.deleteInstruction(ada, "INS-1")

        server.sweep()

        assertEquals(emptyList(), server.waiting())
        server.pull(mac)
        assertEquals(emptySet(), mac.held)
        server.stop()
    }

    /** The reader that can't be numbered: their item is taken away all the same, and they hear of it once they can be. */
    @Test
    fun `an item is taken away from a person who can't be told, who is told later`() = runBlocking<Unit> {
        val made = Server()
        made.instruction("INS-1")
        made.part("PRT-1")
        val mac = Mac(bob).also { made.pull(it) }
        val server = Server().also { it.unnumbered = bob }

        server.deleteAccountsItems(ada)

        assertEquals(emptySet(), server.purge.instructionIdsByCreator(ada) + server.purge.partIdsByCreator(ada))
        assertEquals(emptyList(), server.sharedWith("INS-1") + server.sharedWith("PRT-1"))
        server.stop()
        makeDue()
        Server().run { sweep(); pull(mac); stop() }
        assertEquals(emptySet(), mac.held)
    }

    @Test
    fun `an account's deletion stopped after any write, and run again, leaves no Mac an item and no share`() = runBlocking<Unit> {
        for ((table, prefix) in listOf("instructions" to "INS-", "parts" to "PRT-")) {
            var points = 0
            while (true) {
                val id = "$prefix${++points}"
                Server().run { if (table == "parts") part(id) else instruction(id); stop() }
                val mac = Mac(bob).also { Server().run { pull(it); stop() } }
                // Bob's Mac pulls just before the server's last write.
                val server = Server(stopsAt = points + 1, at = points, between = { Server().run { pull(mac); stop() } })
                runCatching { server.deleteAccountsItems(ada) }
                server.stop()
                Server().run { deleteAccountsItems(ada); stop() }
                makeDue()
                Server().run { sweep(); pull(mac); stop() }

                assertFalse(table to id in mac.held, "$id: still held, stopped after write $points")
                assertEquals(emptyList(), Server().sharedWith(id), "$id: stopped after write $points")
                if (!server.stopped) break
            }
            assertTrue(points > 3, "only $points points")
        }
    }

    @Test
    fun `nothing of an instruction's shares is left when its owner deletes it`() = runBlocking<Unit> {
        val server = Server()
        server.instruction("INS-1")
        server.instructions.deleteInstruction(ada, "INS-1")
        assertEquals(emptyList(), server.sharedWith("INS-1"))
        server.stop()
    }

    @Test
    fun `whose share of a part was ended is answered the same whether the part is there or not`() = runBlocking<Unit> {
        val server = Server()
        server.part("PRT-1")
        server.unshare("PRT-1")

        server.parts.deletePart(bob, "PRT-1")
        assertEquals(setOf("PRT-1"), server.purge.partIdsByCreator(ada), "it takes nothing from anyone")
        server.parts.deletePart(ada, "PRT-1")
        server.parts.deletePart(bob, "PRT-1")
        assertFailsWith<NotFoundException> { server.parts.deletePart("CU-eve", "PRT-1") }
        server.stop()
    }

    @Test
    fun `readers are told at once, not one after another`() = runBlocking<Unit> {
        val server = Server()
        val friends = (1..10).map { "CU-friend$it" }
        server.slowMs = 700
        val from = System.nanoTime()
        server.feed.mark(friends, "parts", "PRT-1")
        assertTrue(System.nanoTime() - from < 3_000_000_000, "ten writes of 0.7 s each")
        server.stop()
    }

    private fun makeDue() = DynamoDbLocal.client.scan { it.tableName(PURGE_JOBS_TABLE) }.items().filter { "pendingShard" in it }.forEach { row ->
        DynamoDbLocal.client.updateItem {
            it.tableName(PURGE_JOBS_TABLE).key(mapOf("jobKey" to row.getValue("jobKey"))).updateExpression("SET dueAt = :d")
                .expressionAttributeValues(mapOf(":d" to AttributeValue.fromS("2026-01-01T00:00:00Z")))
        }
    }

    /** Someone the item was shared with, asking for the deletion of one that is gone, learns nothing and takes nothing from anyone. */
    @Test
    fun `a deletion of what is gone is the same for whoever had it, and unknown to everyone else`() = runBlocking<Unit> {
        val server = Server()
        server.part("PRT-1")
        assertFailsWith<ForbiddenException> { server.parts.deletePart(bob, "PRT-1") }
        server.parts.deletePart(ada, "PRT-1")

        server.parts.deletePart(bob, "PRT-1")
        assertFailsWith<NotFoundException> { server.parts.deletePart("CU-eve", "PRT-1") }
        val eve = server.sequence.current("CU-eve")
        server.instructions.deleteInstruction("CU-eve", "INS-none")
        assertEquals(0L to 0L, eve to server.sequence.current("CU-eve"))
    }

    private companion object {
        val PREFIXES = mapOf("agents" to "GRP-", "instructions" to "INS-", "parts" to "PRT-")
        val WRITES = setOf("putItem", "updateItem", "deleteItem", "batchWriteItem", "transactWriteItems")
    }
}
