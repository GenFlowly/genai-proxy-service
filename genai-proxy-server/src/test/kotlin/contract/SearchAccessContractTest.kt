package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CONVERSATION_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.MESSAGE_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.GeneralMessage
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Instruction
import com.genflowly.models.Message
import com.genflowly.models.Part
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchAnswer
import com.genflowly.providers.SearchUnavailableException
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.CustomerBlock
import com.genflowly.repository.CustomerBlockRepository
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.PartRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.service.BlockService
import com.genflowly.service.ContentFilter
import com.genflowly.service.InstructionService
import com.genflowly.service.PartService
import com.genflowly.service.ReadableInstructions
import com.genflowly.service.ReadableItems
import com.genflowly.service.SharedUsersResolver
import com.genflowly.service.UnifiedSearchService
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import java.time.Instant
import java.util.UUID
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds

/**
 * Search on DynamoDB Local: whatever the index still holds, an instruction or a part is shown only
 * to who may open it now, by the name and with the text it has now; a hit whose item is gone is no result of any kind.
 */
@Tag("contract")
class SearchAccessContractTest {
    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("SearchAccessContractTest")
    private val versions = EntityVersionRepository(ddb, logger)
    private val instructionRows = InstructionRepository(ddb, logger)
    private val partRows = PartRepository(ddb, logger)
    private val shares = ShareRepository(ddb, logger)
    private val blockRows = CustomerBlockRepository(ddb, logger)
    private val blocks = BlockService(blockRows, shares, mockk(), mockk(), instructionRows, mockk())
    private val instructions = InstructionService(
        instructionRows, shares, mockk(), SharedUsersResolver(shares, mockk()), mockk(), mockk(), mockk(), mockk(), mockk(), mockk(), blocks,
        ContentFilter(emptyList()),
    )
    private val conversations = mockk<ConversationRepository> { coEvery { getConversationById(any(), any()) } returns null }
    private val memories = mockk<MemoryRepository> { coEvery { getMemory(any(), any()) } returns null }
    private var found = emptyList<SearchVectorHit>()
    private val readableInstructions = ReadableInstructions(instructionRows) { reader, id, creator -> instructions.canRead(reader, id, creator) }
    private val parts = PartService(partRows, shares, blocks, ContentFilter(emptyList()), null, versions)
    private val readableItems = ReadableItems.by(readableInstructions, parts)
    private var answeredBy: String? = null
    private var partFailed = false
    private val search = UnifiedSearchService(
        mockk<RetrievalServerClient> { coEvery { search(any(), any(), any(), any()) } answers { SearchAnswer(found, answeredBy, partFailed) } }, conversations, memories,
        mockk(relaxed = true),
        instructions = readableInstructions, parts = parts,
    )

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(INSTRUCTION_TABLE, PART_TABLE, ENTITY_VERSIONS_TABLE, SHARED_INSTRUCTIONS_TABLE, CUSTOMER_BLOCKS_TABLE)

    private fun hit(kind: String, key: String, indexed: String = "text", match: String = SearchResultItem.MATCH_SEMANTIC) = SearchVectorHit(
        type = kind, key = key, title = "indexed title", score = 0.9, snippet = indexed, matchedChunks = 1, createdAt = "2026-11-05T10:00:00Z",
        match = match,
    )

    /** What [who] is shown when the index answers every kind with a hit on [keys]. */
    private suspend fun shownTo(who: String, vararg keys: Pair<String, String>): List<SearchResultItem> {
        found = keys.map { (kind, key) -> hit(kind, key) }
        return search.search(who, "plan", 50, null, Space.CHAT).results
    }

    private suspend fun titles(who: String, id: String) = shownTo(who, "instructions" to "INS-$id", "parts" to "PRT-$id").map { it.type to it.title }

    private suspend fun store(id: String, owner: String, name: String, version: Int = 1, text: String = "text") {
        instructionRows.saveInstruction(Instruction(id = "INS-$id", creator = owner, name = name, instructions = text, version = version))
        versions.transact(listOf(partRows.versionPut(Part("PRT-$id", owner, name, text, version))), "part $id")
    }

    private suspend fun share(id: String, with: String) =
        listOf("INS-$id", "PRT-$id").forEach { shares.shareEntityWithCustomer(it, with, "CU-owner", ShareRole.VIEW) }

    private suspend fun unshare(id: String, with: String) = listOf("INS-$id", "PRT-$id").forEach { shares.unshareEntityWithCustomer(it, with) }

    private fun both(title: String) = listOf("instructions" to title, "parts" to title)

    @Test
    fun `its owner finds an item by the name it has now, until it is deleted`(): Unit = runBlocking {
        store("1", "CU-owner", "Old name")
        store("1", "CU-owner", "New name", version = 2)

        assertEquals(both("New name"), titles("CU-owner", "1"))
        assertEquals(listOf("text", "text"), shownTo("CU-owner", "instructions" to "INS-1", "parts" to "PRT-1").map { it.snippet })

        instructionRows.deleteInstruction("INS-1")
        partRows.delete("PRT-1")
        assertEquals(emptyList(), titles("CU-owner", "1"))
    }

    /** What [who] is shown of the text of item [id], an instruction and a part, for a search for [query] that found [indexed]. */
    private suspend fun textShown(who: String, id: String, indexed: String, query: String = "holiday", match: String = SearchResultItem.MATCH_SEMANTIC,
                                  mode: String? = null): List<String> {
        answeredBy = mode
        found = listOf(hit("instructions", "INS-$id", indexed, match), hit("parts", "PRT-$id", indexed, match))
        return search.search(who, query, 50, null, Space.CHAT).results.map { it.snippet }
    }

    @Test
    fun `an edited item shows its text of now, and isn't found by what was taken out`(): Unit = runBlocking {
        val before = "The key is under the blue pot. Water the plants on Mondays."
        store("1", "CU-owner", "House", text = before)
        share("1", "CU-reader")
        for (who in listOf("CU-owner", "CU-reader")) assertEquals(List(2) { before }, textShown(who, "1", before))

        store("1", "CU-owner", "House", version = 2, text = "Water the plants on Mondays.")
        for (who in listOf("CU-owner", "CU-reader")) {
            assertEquals(List(2) { "Water the plants on Mondays." }, textShown(who, "1", before), who)
            assertEquals(emptyList(), textShown(who, "1", "The key is under the blue pot."), who)
            assertEquals(emptyList(), textShown(who, "1", before, query = "blue pot", match = SearchResultItem.MATCH_KEYWORD), who)
            assertEquals(List(2) { "Water the plants on Mondays." }, textShown(who, "1", before, query = "plants", match = SearchResultItem.MATCH_KEYWORD), who)
        }

        unshare("1", "CU-reader")
        assertEquals(emptyList(), textShown("CU-reader", "1", before))
        assertEquals(emptyList(), textShown("CU-reader", "1", "Water the plants on Mondays."))
        assertEquals(emptyList(), textShown("CU-else", "1", "Water the plants on Mondays."))
    }

    @Test
    fun `a sentence taken out is not confirmed by the unified index's old chunk of it, and what is left is found`(): Unit = runBlocking {
        val before = "The key is under the blue pot. Water the plants on Mondays."
        store("1", "CU-owner", "House", text = before)
        store("1", "CU-owner", "House", version = 2, text = "Water the plants on Mondays.")
        suspend fun shown(who: String, query: String, indexed: String = before, match: String = SearchResultItem.MATCH_KEYWORD, mode: String? = "hybrid") =
            textShown(who, "1", indexed, query = query, match = match, mode = mode)

        assertEquals(emptyList(), shown("CU-owner", "the blue pot"))
        assertEquals(emptyList(), shown("CU-owner", "the blue pot", "The key is under the blue pot.", SearchResultItem.MATCH_SEMANTIC))
        assertEquals(emptyList(), shown("CU-owner", "the blue pot", mode = "keyword_only"))
        for (query in listOf("water the pla", "plants, Mondays!")) {
            assertEquals(List(2) { "Water the plants on Mondays." }, shown("CU-owner", query), query)
            assertEquals(emptyList(), shown("CU-else", query), query)
        }
        assertEquals(emptyList(), shown("CU-owner", "plants, Mondays!", mode = null))

        partFailed = true
        assertFailsWith<SearchUnavailableException> { shown("CU-owner", "the blue pot") }
        assertEquals(List(2) { "Water the plants on Mondays." }, shown("CU-owner", "plants"))
    }

    @Test
    fun `an account may have in its index what it may read now, and nothing else`(): Unit = runBlocking {
        suspend fun readable(who: String) = listOf(ReadableItems.INSTRUCTIONS to "INS", ReadableItems.PARTS to "PRT").map { (kind, prefix) ->
            readableItems.of(who, kind, listOf("$prefix-mine", "$prefix-theirs", "$prefix-gone", "")).map { it.removePrefix("$prefix-") }.toSet()
        }
        fun each(vararg ids: String) = List(2) { ids.toSet() }
        store("mine", "CU-owner", "Mine")
        store("theirs", "CU-else", "Theirs")
        assertEquals(each("mine"), readable("CU-owner"))
        assertEquals(each("theirs"), readable("CU-else"))
        assertEquals(each(), readable("CU-reader"))

        for (with in listOf("CU-owner", "PUBLIC")) {
            share("theirs", with)
            assertEquals(each("mine", "theirs"), readable("CU-owner"), with)
            unshare("theirs", with)
            assertEquals(each("mine"), readable("CU-owner"), with)
        }

        share("theirs", "CU-owner")
        blockRows.block(CustomerBlock("CU-else", "CU-owner", blockedUsername = null, blockedName = null, createdAt = "2026-12-28T00:00:00Z"))
        assertEquals(each("mine"), readable("CU-owner"))
        blockRows.unblock("CU-else", "CU-owner")
        assertEquals(each("mine", "theirs"), readable("CU-owner"))

        instructionRows.deleteInstruction("INS-theirs")
        partRows.delete("PRT-theirs")
        assertEquals(each("mine"), readable("CU-owner"))
        assertEquals(emptySet(), readableItems.of("CU-owner", ReadableItems.PARTS, listOf("INS-mine")))
        // Longer than a key of the database can be.
        for (kind in ReadableItems.KINDS) assertEquals(emptySet(), readableItems.of("CU-owner", kind, listOf("x".repeat(5_000))), kind)
    }

    @Test
    fun `what an account may read is asked with every write before it, and no name is looked up`(): Unit = runBlocking {
        store("theirs", "CU-else", "Theirs")
        share("theirs", "CU-owner")
        val reads = java.util.Collections.synchronizedList(mutableListOf<Triple<String, String?, Boolean?>>())
        val watched = object : DynamoDbClient by ddb {
            override fun getItem(request: GetItemRequest) = ddb.getItem(request.also { reads += Triple(it.tableName(), null, it.consistentRead()) })
            override fun query(request: QueryRequest) = ddb.query(request.also { reads += Triple(it.tableName(), it.indexName(), it.consistentRead()) })
            override fun batchGetItem(request: BatchGetItemRequest) =
                ddb.batchGetItem(request.also { asked -> asked.requestItems().forEach { (table, keys) -> reads += Triple(table, null, keys.consistentRead()) } })
        }
        val shares = ShareRepository(watched, logger)
        val blocks = BlockService(CustomerBlockRepository(watched, logger), shares, mockk(), mockk(), instructionRows, mockk())
        val rows = InstructionRepository(watched, logger)
        val service = InstructionService(
            rows, shares, mockk(), SharedUsersResolver(shares, mockk()), mockk(), mockk(), mockk(), mockk(), mockk(), mockk(), blocks, ContentFilter(emptyList()),
        )
        val items = ReadableItems.by(
            ReadableInstructions(rows) { reader, id, creator -> service.canRead(reader, id, creator) },
            PartService(PartRepository(watched, logger), shares, blocks, ContentFilter(emptyList()), null, versions),
        )

        for ((kind, id, table) in listOf(Triple(ReadableItems.INSTRUCTIONS, "INS-theirs", INSTRUCTION_TABLE), Triple(ReadableItems.PARTS, "PRT-theirs", PART_TABLE))) {
            reads.clear()
            assertEquals(setOf(id), items.of("CU-owner", kind, listOf(id)), kind)
            assertEquals(setOf(table, SHARED_INSTRUCTIONS_TABLE, CUSTOMER_BLOCKS_TABLE), reads.map { it.first }.toSet(), kind)
            assertTrue(reads.all { it.second == null && it.third == true }, "$kind: $reads")
        }

        val more = (1..20).map { "PRT-more$it" }.onEach { id ->
            versions.transact(listOf(partRows.versionPut(Part(id, "CU-else", "More", "text", 1))), id)
            this@SearchAccessContractTest.shares.shareEntityWithCustomer(id, "CU-owner", "CU-else", ShareRole.VIEW)
        }
        reads.clear()
        assertEquals(more.toSet(), items.of("CU-owner", ReadableItems.PARTS, more))
        assertEquals(1, reads.count { it.first == CUSTOMER_BLOCKS_TABLE }, "one read for all of a creator's parts")
    }

    @Test
    fun `an item is shown to others while it is shared with them, or with everyone`(): Unit = runBlocking {
        store("1", "CU-owner", "Plan")
        assertEquals(emptyList(), titles("CU-reader", "1"))

        for (with in listOf("CU-reader", "PUBLIC")) {
            share("1", with)
            assertEquals(both("Plan"), titles("CU-reader", "1"), with)
            unshare("1", with)
            assertEquals(emptyList(), titles("CU-reader", "1"), with)
        }
    }

    @Test
    fun `nothing of somebody blocked is shown, whichever of the two blocked`(): Unit = runBlocking {
        store("1", "CU-owner", "Plan")
        share("1", "PUBLIC")
        for ((blocker, blocked) in listOf("CU-reader" to "CU-owner", "CU-owner" to "CU-reader")) {
            blockRows.block(CustomerBlock(blocker, blocked, blockedUsername = null, blockedName = null, createdAt = "2026-12-28T00:00:00Z"))
            assertEquals(emptyList(), titles("CU-reader", "1"), "$blocker blocked $blocked")
            assertEquals(both("Plan"), titles("CU-else", "1"))
            blockRows.unblock(blocker, blocked)
        }
        assertEquals(both("Plan"), titles("CU-reader", "1"))
    }

    @Test
    fun `a hit whose item is gone is no result, whatever its kind`(): Unit = runBlocking {
        val kinds = search.kinds + listOf("notes", "email", "calendar")

        assertEquals(emptyList(), shownTo("CU-owner", *kinds.map { it to "gone" }.toTypedArray()).map { it.type })
    }

    @Test
    fun `many hits keep the engine's order, those that may not be opened left out`(): Unit = runBlocking {
        (1..50).forEach { store("$it", if (it % 5 == 0) "CU-else" else "CU-owner", "Plan $it") }

        val shown = shownTo("CU-owner", *(1..50).map { (if (it % 2 == 0) "parts" to "PRT-$it" else "instructions" to "INS-$it") }.toTypedArray())

        assertEquals((1..50).filter { it % 5 != 0 }.map { "Plan $it" }, shown.map { it.title })
    }

    @Test
    fun `an instruction named by its whole text gets a title of the index's length`(): Unit = runBlocking {
        instructionRows.saveInstruction(Instruction(id = "INS-1", creator = "CU-owner", name = "a".repeat(5_000), instructions = "text", version = 1))

        assertEquals(512, shownTo("CU-owner", "instructions" to "INS-1").single().title?.length)
    }

    @Test
    fun `an instruction without a name is found without a title, and by nobody else`(): Unit = runBlocking {
        instructionRows.saveInstruction(Instruction(id = "INS-blank", creator = "CU-owner", name = "", instructions = "text", version = 1))
        instructionRows.saveInstruction(Instruction(id = "INS-none", creator = "CU-owner", name = "x", instructions = "text", version = 1))
        ddb.updateItem {
            it.tableName(INSTRUCTION_TABLE).key(mapOf("instructionId" to AttributeValue.fromS("INS-none"), "version" to AttributeValue.fromN("1")))
                .updateExpression("REMOVE #n").expressionAttributeNames(mapOf("#n" to "name"))
        }
        val both = arrayOf("instructions" to "INS-blank", "instructions" to "INS-none")

        assertEquals(listOf("INS-blank" to null, "INS-none" to null), shownTo("CU-owner", *both).map { it.key to it.title })
        assertEquals(emptyList(), shownTo("CU-reader", *both))
    }

    @Test
    fun `whose the found chats are is asked on the person's own share`(): Unit = runBlocking {
        DynamoDbLocal.recreate(CONVERSATION_TABLE, MESSAGE_TABLE)
        val reads = ConversationReads(ConversationLimits(wait = 20.milliseconds))
        fun rows() = ConversationRepository(ddb, logger, mockk(relaxed = true), null, reads)
        val chats = (1..10).map { chatWithTwoRows(rows(), "CU-owner", "Chat $it") }
        // Another instance each time: the first remembers whose a chat is.
        suspend fun titles() = UnifiedSearchService(
            mockk<RetrievalServerClient> { coEvery { search(any(), any(), any(), any()) } returns SearchAnswer(chats.map { hit("conversation", it) }) }, rows(), memories,
            mockk(relaxed = true), instructions = mockk(), parts = mockk(), reads = reads,
        ).search("CU-owner", "plan", 50, null, Space.CHAT).results.map { it.title }
        suspend fun whileFull(client: String, block: suspend () -> Unit) {
            val full = CompletableDeferred<Unit>()
            val done = CompletableDeferred<Unit>()
            val crowd = launch { reads.leased(client) { reads.current()!!.hold(reads.limits.clientBudgetBytes); full.complete(Unit); done.await() } }
            full.await()
            try {
                block()
            } finally {
                done.complete(Unit)
                crowd.join()
            }
        }

        whileFull(ConversationReads.PUBLIC_CLIENT) { assertEquals((1..10).map { "Chat $it" }, titles()) }
        whileFull("CU-owner") { assertEquals(GeneralMessage.SERVER_BUSY, assertFailsWith<ConversationRefusedException> { titles() }.serverMessage) }
        assertEquals((1..10).map { "Chat $it" }, titles())
        assertEquals(0, reads.inUse)
    }

    /** A chat of [owner]'s that somebody else has a row of too: only its messages say whose it is. */
    private suspend fun chatWithTwoRows(rows: ConversationRepository, owner: String, title: String): String {
        val id = UUID.randomUUID().toString()
        rows.createConversation(Conversation(conversationId = id, customerId = owner, client = "REACT_APP"))
        rows.updateConversationTitle(id, owner, title)
        rows.createMessage(
            Message(
                messageId = UUID.randomUUID().toString(), conversationId = id, text = "text", client = "REACT_APP", role = "user", customerId = owner,
                systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.CLAUDE, "claude-haiku")), previousMessageId = "",
            )
        )
        val before = "2020-01-01T00:00:00Z"
        ddb.putItem { put ->
            put.tableName(CONVERSATION_TABLE).item(
                mapOf(
                    "customerId" to "CU-else", "conversationId" to id, "client" to "MAC_APP", "title" to "Theirs",
                    "createdAt" to before, "updatedAt" to Instant.now().toString(), "syncUpdatedAt" to before,
                ).mapValues { AttributeValue.fromS(it.value) }
            )
        }
        return id
    }
}
