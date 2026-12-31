package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ItemLimits
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.models.Instruction
import com.genflowly.models.Part
import com.genflowly.models.PartScope
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import com.genflowly.models.api.InstructionResponse
import com.genflowly.observability.Metrics
import com.genflowly.providers.SearchAnswer
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.CustomerBlock
import com.genflowly.utils.HeapWeight
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import java.time.Instant
import java.util.concurrent.CompletableFuture
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

/**
 * Lists of instructions and parts past what an instance answers at once, on DynamoDB Local through
 * the real services and repositories (UA-804). The limits are small so the tests are quick;
 * `heap/ItemListHeapTest` runs the real ones.
 */
@Tag("contract")
class ItemListLimitsTest {

    private val mib = 1024L * 1024
    /** A text this long weighs about 300 KB in a list: held, and written twice (its text and its one block). */
    private val long = "x".repeat(100_000)

    /** Every row the services read whole: those with a text. */
    private val read = mutableListOf<String>()
    private val ddb = DynamoDbLocal.client
    private val counting = mockk<DynamoDbClient>().also { client ->
        fun note(rows: Collection<Map<String, AttributeValue>>) = synchronized(read) {
            rows.filter { "instructions" in it || "text" in it }.forEach { row -> read += "${(row["instructionId"] ?: row["partId"])?.s()}#${row["version"]?.n()}" }
        }
        every { client.query(any<QueryRequest>()) } answers { ddb.query(firstArg<QueryRequest>()).also { note(it.items()) } }
        every { client.batchGetItem(any<BatchGetItemRequest>()) } answers { ddb.batchGetItem(firstArg<BatchGetItemRequest>()).also { note(it.responses().values.flatten()) } }
        every { client.getItem(any<GetItemRequest>()) } answers { ddb.getItem(firstArg<GetItemRequest>()).also { note(listOf(it.item())) } }
        every { client.queryPaginator(any<QueryRequest>()) } answers { ddb.queryPaginator(firstArg<QueryRequest>()) }
    }
    private val limits = ItemLimits(publicHeapBytes = 4 * mib, publicItems = 40)
    private val conversations = ConversationLimits(readHeapBytes = 2 * mib, wait = 50.milliseconds)
    private val lists = ItemLists(counting, conversations, limits)
    /** Writes the fixtures, past [counting]. */
    private val writer = ItemLists(ddb)
    private val metrics = PrometheusMeterRegistry(PrometheusConfig.DEFAULT)

    private val ada = "CU-ada"
    private val bob = "CU-bob"
    private val eve = "CU-eve"
    private val public = "PUBLIC"

    @BeforeEach
    fun setUp() {
        ItemLists.recreateTables()
        Metrics.init(metrics, service = "test")
    }

    private suspend fun instruction(id: String, creator: String = ada, version: Int = 1, text: String = "$id v$version") =
        writer.instructionRepository.saveInstruction(Instruction(id, creator, "Name of $id", text, version))

    private suspend fun part(id: String, creator: String = ada, version: Int = 1, text: String = "$id v$version") =
        writer.versions.transact(listOf(writer.partRepository.versionPut(Part(id, creator, "Name of $id", text, version))), "part")

    /** Shares [id], the [n]th thing shared in this test. */
    private suspend fun share(id: String, with: String, by: String, n: Int, role: ShareRole = ShareRole.VIEW) {
        writer.shares.shareEntityWithCustomer(id, with, by, role)
        ddb.updateItem {
            it.tableName("SharedInstructions")
                .key(mapOf("sharedWithCustomerId" to AttributeValue.fromS(with), "instructionId" to AttributeValue.fromS(id)))
                .updateExpression("SET createdAt = :at, updatedAt = :at")
                .expressionAttributeValues(mapOf(":at" to AttributeValue.fromS(Instant.parse("2026-01-01T00:00:00Z").plusSeconds(n.toLong()).toString())))
        }
    }

    private suspend fun list(customerId: String): List<InstructionResponse> = lists.instructions.listInstructions(customerId).instructions

    private fun refused(message: ServerMessage, block: suspend () -> Unit) {
        val e = assertFailsWith<ListRefusedException> { runBlocking { block() } }
        assertEquals(413 to message, e.status.value to e.serverMessage)
        assertEquals(0L, lists.reads.inUse, "a refused list holds nothing")
    }

    private fun leftOut(kind: String) = metrics.find("public_items_left_out_total").tag("kind", kind).counter()?.count() ?: 0.0

    // ─── The caller's own, and what they were given by name ───────────────────

    @Test
    fun `instructions with many large versions are listed by reading only the newest of each`() = runBlocking<Unit> {
        for (n in 1..4) for (version in 1..10) instruction("INS-$n", version = version, text = "v$version $long")

        val listed = list(ada)

        assertEquals((1..4).map { "INS-$it" to "v10 $long" }, listed.map { it.id to it.instruction }.sortedBy { it.first })
        assertEquals((1..4).map { "INS-$it#10" }.toSet(), read.toSet())
        read.clear()
        coEvery { lists.retrieval.search(any(), any(), any(), any(), any()) } returns SearchAnswer(listOf(hit("INS-2")))
        assertEquals(listOf("INS-2" to 10), lists.instructions.searchInstructions(ada, "words").instructions.map { it.id to it.version })
        assertTrue(read.all { it == "INS-2#10" }, "a search reads its hits only: $read")

        // The developer API's all=true still means every version, so here it is more than one answer may take.
        read.clear()
        refused(InstructionMessage.INSTRUCTIONS_TOO_LARGE) { lists.instructions.getCustomerInstructions(ada) }
        assertTrue(read.distinct().size < 40, "it stopped after ${read.distinct().size} of 40")
        instruction("INS-few", bob, 1, "one")
        instruction("INS-few", bob, 2, "two")
        assertEquals(listOf(2 to "two", 1 to "one"), lists.instructions.getCustomerInstructions(bob).instructions.map { it.version to it.instruction })
        assertEquals(0L, lists.reads.inUse)
    }

    @Test
    fun `someone's own instructions past the limit are refused with a code, never cut short, and still open one by one`() = runBlocking<Unit> {
        repeat(12) { instruction("INS-%02d".format(it), text = long) }

        refused(InstructionMessage.INSTRUCTIONS_TOO_LARGE) { list(ada) }
        assertTrue(read.distinct().size < 12, "it stopped after ${read.distinct().size} of 12")
        refused(InstructionMessage.INSTRUCTIONS_TOO_LARGE) { lists.instructions.templates(ada).also { assertEquals(0, it.instructions.size) }; list(ada) }
        refused(InstructionMessage.INSTRUCTIONS_TOO_LARGE) { lists.instructions.getLatestCustomerInstructions(ada) }
        assertEquals(long, lists.instructions.latestFor(ada, "INS-03")!!.first.instructions)
        assertEquals(emptyList(), list(bob), "nobody else notices")
    }

    @Test
    fun `instructions shared by name count like one's own and are never left out silently`() = runBlocking<Unit> {
        instruction("INS-mine", bob)
        instruction("INS-view", ada)
        instruction("INS-edit", ada)
        share("INS-view", bob, ada, 1)
        share("INS-edit", bob, ada, 2, ShareRole.EDIT)
        assertEquals(
            mapOf("INS-mine" to ShareRole.OWNER, "INS-view" to ShareRole.VIEW, "INS-edit" to ShareRole.EDIT),
            list(bob).associate { it.id to it.role },
        )

        repeat(12) { instruction("INS-%02d".format(it), text = long); share("INS-%02d".format(it), bob, ada, it) }

        refused(InstructionMessage.INSTRUCTIONS_TOO_LARGE) { list(bob) }
    }

    @Test
    fun `what is shared by name counts before any of it is read`() = runBlocking<Unit> {
        val small = ItemLists(counting, conversations.copy(readHeapBytes = 60 * HeapWeight.HEAD_BYTES), limits)
        // Their instructions are gone, so nothing but the shares is there to count.
        repeat(100) { share("INS-gone%03d".format(it), bob, ada, it) }

        val e = assertFailsWith<ListRefusedException> { small.instructions.listInstructions(bob) }
        assertEquals(InstructionMessage.INSTRUCTIONS_TOO_LARGE, e.serverMessage)
        assertEquals(emptyList(), small.instructions.listInstructions(ada).instructions)
    }

    @Test
    fun `a new instruction's draft counts too, and only its author gets it`() = runBlocking<Unit> {
        writer.versions.saveDraft(VersionedType.INSTRUCTION, "INS-new", ada, 0, """{"name":"New","blocks":[{"type":"text","text":"mine"}]}""", expectedRev = null)
        assertEquals(listOf("INS-new" to 0), list(ada).map { it.id to it.version })
        assertEquals(emptyList(), list(bob))

        repeat(8) { writer.versions.saveDraft(VersionedType.INSTRUCTION, "INS-$it", ada, 0, """{"name":"N","blocks":[{"type":"text","text":"$long"}]}""", expectedRev = null) }

        refused(InstructionMessage.INSTRUCTIONS_TOO_LARGE) { list(ada) }
    }

    // ─── What anyone can publish ──────────────────────────────────────────────

    @Test
    fun `public instructions past the limit are left out, System's never and those public longest last, and counted`() = runBlocking<Unit> {
        val small = ItemLists(ddb, conversations.copy(readHeapBytes = 64 * mib), ItemLimits(publicHeapBytes = 2 * mib))
        instruction("INS-system", SYSTEM_GRAPH_OWNER)
        share("INS-system", public, SYSTEM_GRAPH_OWNER, 100)
        // One customer publishes five of 200 KB; a quarter of 2 MiB is two of them.
        for (n in 1..5) instruction("INS-eve$n", eve, text = "x".repeat(70_000)).also { share("INS-eve$n", public, eve, 10 + n) }
        // Six others publish one each, the last of them first.
        for (n in 1..6) instruction("INS-$n", "CU-$n", text = "x".repeat(120_000)).also { share("INS-$n", public, "CU-$n", 30 - n) }
        instruction("INS-mine", bob)

        val before = leftOut("ins")
        val expected = setOf("INS-system", "INS-eve1", "INS-eve2", "INS-6", "INS-5", "INS-4", "INS-3")
        assertEquals(expected, small.instructions.listInstructions(public).instructions.map { it.id }.toSet())
        assertEquals(5.0, leftOut("ins") - before)
        assertEquals(expected + "INS-mine", small.instructions.listInstructions(bob).instructions.map { it.id }.toSet())
        assertEquals(expected, small.instructions.templates(bob).instructions.map { it.id }.toSet())

        // Published later, so it takes nobody's place.
        instruction("INS-0", "CU-0", text = "x".repeat(120_000))
        share("INS-0", public, "CU-0", 90)
        assertEquals(expected, small.instructions.listInstructions(public).instructions.map { it.id }.toSet())
        assertEquals(expected + "INS-0", small.instructions.listInstructions("CU-0").instructions.map { it.id }.toSet(), "its author still has it")
        assertEquals(setOf("kind", "service"), metrics.find("public_items_left_out_total").counters().flatMap { c -> c.id.tags.map { it.key } }.toSet())
    }

    @Test
    fun `an answer looks at a limited number of public ones, a quarter of them one customer's at most`() = runBlocking<Unit> {
        for (n in 1..60) instruction("INS-eve%02d".format(n), eve).also { share("INS-eve%02d".format(n), public, eve, n) }
        for (n in 1..5) instruction("INS-$n", "CU-$n").also { share("INS-$n", public, "CU-$n", 100 + n) }

        val shown = (1..10).map { "INS-eve%02d".format(it) }.toSet() + (1..5).map { "INS-$it" }
        assertEquals(shown, list(public).map { it.id }.toSet())
        assertEquals(shown, read.map { it.substringBefore('#') }.toSet(), "the others' texts aren't read")
        assertEquals(60, list(eve).count { it.role == ShareRole.OWNER }, "her own are hers")

        // Sixty now, nobody past their own quarter: the 40 public the longest.
        for (who in 1..5) for (n in 1..9) instruction("INS-$who-$n", "CU-$who").also { share("INS-$who-$n", public, "CU-$who", 200 + 10 * who + n) }
        val first = shown + (1..2).flatMap { who -> (1..9).map { "INS-$who-$it" } } + (1..7).map { "INS-3-$it" }
        assertEquals(40, first.size)
        assertEquals(first, list(public).map { it.id }.toSet())

        // System's come before all of them, published last or not.
        instruction("INS-system", SYSTEM_GRAPH_OWNER)
        share("INS-system", public, SYSTEM_GRAPH_OWNER, 900)
        assertEquals(first - "INS-3-7" + "INS-system", list(public).map { it.id }.toSet())
    }

    @Test
    fun `public ones give way to the caller's own, which are never left out for them`() = runBlocking<Unit> {
        for (n in 1..5) instruction("INS-mine$n", bob, text = long)
        for (n in 1..6) instruction("INS-$n", "CU-$n", text = long).also { share("INS-$n", public, "CU-$n", n) }

        val listed = list(bob)

        assertEquals((1..5).map { "INS-mine$it" }, listed.filter { it.role == ShareRole.OWNER }.map { it.id }.sorted())
        assertEquals(listOf("INS-1"), listed.filter { it.role != ShareRole.OWNER }.map { it.id })
        assertEquals(6, list(public).size)
    }

    @Test
    fun `a public one is view only whatever its row says, a blocked creator's is hidden, and a private one is nobody else's`() = runBlocking<Unit> {
        instruction("INS-public")
        share("INS-public", public, ada, 1, ShareRole.EDIT)
        instruction("INS-eve", eve)
        share("INS-eve", public, eve, 2)
        instruction("INS-eve-named", eve)
        share("INS-eve-named", bob, eve, 3)
        instruction("INS-private")

        val asBob = list(bob).associate { it.id to it.role }
        assertEquals(mapOf("INS-public" to ShareRole.VIEW, "INS-eve" to ShareRole.VIEW, "INS-eve-named" to ShareRole.VIEW), asBob)
        assertEquals(mapOf("INS-public" to ShareRole.VIEW, "INS-eve" to ShareRole.VIEW), list(public).associate { it.id to it.role })

        writer.blocks.block(CustomerBlock(eve, bob, null, null, "2026-01-01T00:00:00Z"))
        coEvery { lists.retrieval.search(any(), any(), any(), any(), any()) } returns
            SearchAnswer(listOf(hit("INS-eve"), hit("INS-private"), hit("INS-public")))

        assertEquals(listOf("INS-public"), list(bob).map { it.id })
        assertEquals(listOf("INS-public"), lists.instructions.templates(bob).instructions.map { it.id })
        assertEquals(listOf("INS-public"), lists.instructions.searchInstructions(bob, "words").instructions.map { it.id })
        assertEquals(listOf("INS-public"), lists.instructions.getCustomerInstructions(bob).instructions.map { it.id })
        coVerify { lists.retrieval.search(bob, "words", any(), any(), mapOf("instructions" to mapOf(ada to listOf("INS-public")))) }
    }

    @Test
    fun `signed-out callers share one client's part of the budget`() = runBlocking<Unit> {
        instruction("INS-public")
        share("INS-public", public, ada, 1)

        lists.reads.leased(public) {
            lists.reads.current()!!.hold(conversations.clientBudgetBytes)
            // On threads of their own, as other callers' requests are: here they would count in this lease.
            val signedOut = CompletableFuture.supplyAsync { runBlocking { runCatching { list(public) }.exceptionOrNull() } }
            val signedIn = CompletableFuture.supplyAsync { runBlocking { list(bob).map { it.id } } }
            assertEquals(GeneralMessage.SERVER_BUSY, (signedOut.get() as ConversationRefusedException).serverMessage)
            assertEquals(listOf("INS-public"), signedIn.get())
        }
    }

    // ─── Parts ────────────────────────────────────────────────────────────────

    @Test
    fun `a page of large parts ends early and the next goes on from there, each part once`() = runBlocking<Unit> {
        val small = ItemLists(counting, conversations.copy(readHeapBytes = 8 * mib), limits)
        for (n in 1..20) for (v in 1..3) part("PRT-%02d".format(n), version = v, text = "v$v $long")
        writer.versions.saveDraft(VersionedType.PART, "PRT-new", ada, 0, """{"name":"New","text":"$long"}""", expectedRev = null)

        val pages = generateSequence(runBlocking { small.parts.listParts(ada, PartScope.ALL, null, 100) }) { page ->
            page.nextCursor?.let { runBlocking { small.parts.listParts(ada, PartScope.ALL, it, 100) } }
        }.toList()

        assertEquals(listOf("PRT-new") + (20 downTo 1).map { "PRT-%02d".format(it) }, pages.flatMap { page -> page.parts.map { it.id } })
        assertEquals(setOf(0, 3), pages.flatMap { page -> page.parts.map { it.version } }.toSet())
        assertTrue(pages.size in 2..6, "${pages.size} pages")
        assertTrue(read.none { it.endsWith("#1") || it.endsWith("#2") }, "only the newest versions' texts are read")
        assertEquals(20, small.parts.listParts(ada, PartScope.ALL, null, 5).nextCursor!!.toInt() + 15, "a page that isn't cut ends where it did")
        assertEquals(emptyList(), small.parts.listParts(bob, PartScope.ALL, null, 100).parts)
        assertEquals(0L, small.reads.inUse)
    }

    @Test
    fun `the Library shows as many parts as an answer has room for, those public longest first in line`() = runBlocking<Unit> {
        for (n in 1..12) part("PRT-eve%02d".format(n), eve).also { share("PRT-eve%02d".format(n), public, eve, n) }
        part("PRT-1", "CU-1")
        share("PRT-1", public, "CU-1", 50, ShareRole.EDIT)
        part("PRT-private")

        val before = leftOut("prt")
        val library = lists.parts.listParts(bob, PartScope.LIBRARY, null, 100).parts

        assertEquals((1..10).map { "PRT-eve%02d".format(it) }.toSet() + "PRT-1", library.map { it.id }.toSet())
        assertEquals(setOf(ShareRole.VIEW), library.map { it.role }.toSet())
        assertEquals(2.0, leftOut("prt") - before)
        assertEquals(12, lists.parts.listParts(eve, PartScope.LIBRARY, null, 100).parts.count { it.role == ShareRole.OWNER }, "her own are hers")
        writer.blocks.block(CustomerBlock(bob, eve, null, null, "2026-01-01T00:00:00Z"))
        assertEquals(listOf("PRT-1"), lists.parts.listParts(bob, PartScope.LIBRARY, null, 100).parts.map { it.id })
    }

    @Test
    fun `more parts than an instance can sort at once are refused with a code`() = runBlocking<Unit> {
        val tiny = ItemLists(ddb, conversations.copy(readHeapBytes = 20_000), limits)
        for (n in 1..45) part("PRT-%02d".format(n))

        val e = assertFailsWith<ListRefusedException> { tiny.parts.listParts(ada, PartScope.MINE, null, 5) }

        assertEquals(PartMessage.PARTS_TOO_LARGE, e.serverMessage)
        assertEquals(45, lists.parts.listParts(ada, PartScope.MINE, null, 100).parts.size)
    }

    // ─── The caches ───────────────────────────────────────────────────────────

    @Test
    fun `a text too large for the cache is served and not kept`() = runBlocking<Unit> {
        val small = ItemLists(counting, conversations, limits.copy(textCacheBytes = mib))
        instruction("INS-large", text = long)
        instruction("INS-small", text = "small")

        repeat(2) { assertEquals(long, small.instructionRepository.getInstruction("INS-large", 1)!!.instructions) }
        repeat(2) { assertEquals("small", small.instructionRepository.getInstruction("INS-small", 1)!!.instructions) }

        assertEquals(listOf("INS-large#1", "INS-large#1", "INS-small#1"), read)
    }

    @Test
    fun `a deleted instruction is gone from the cache with every version`() = runBlocking<Unit> {
        for (version in 1..3) instruction("INS-gone", version = version)
        instruction("INS-gone2")
        for (version in 1..3) writer.instructionRepository.getInstruction("INS-gone", version)
        writer.instructionRepository.getInstruction("INS-gone2", 1)

        writer.instructionRepository.deleteInstruction("INS-gone")

        for (version in 1..3) assertEquals(null, writer.instructionRepository.getInstruction("INS-gone", version))
        assertEquals("INS-gone2 v1", writer.instructionRepository.getInstruction("INS-gone2", 1)!!.instructions)
    }

    /** A hit by a text that each of these instructions has. */
    private fun hit(id: String) = SearchVectorHit(type = "instructions", key = id, title = "", score = 0.5, snippet = "v1", matchedChunks = 1, createdAt = "")
}
