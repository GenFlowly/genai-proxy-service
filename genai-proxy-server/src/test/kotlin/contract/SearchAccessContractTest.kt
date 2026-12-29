package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_BLOCKS_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE
import com.genflowly.models.Instruction
import com.genflowly.models.Part
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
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
import com.genflowly.service.SharedUsersResolver
import com.genflowly.service.UnifiedSearchService
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * Search on DynamoDB Local: whatever the index still holds, an instruction or a part is shown only
 * to who may open it now, by the name it has now; a hit whose item is gone is no result of any kind.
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
    private val conversations = mockk<ConversationRepository> { coEvery { getConversationById(any()) } returns null }
    private val memories = mockk<MemoryRepository> { coEvery { getMemory(any(), any()) } returns null }
    private var found = emptyList<SearchVectorHit>()
    private val search = UnifiedSearchService(
        mockk<RetrievalServerClient> { coEvery { search(any(), any(), any(), any()) } answers { found } }, conversations, memories,
        mockk(relaxed = true),
        instructions = ReadableInstructions(instructionRows) { reader, id, creator -> instructions.canRead(reader, id, creator) },
        parts = PartService(partRows, shares, blocks, ContentFilter(emptyList()), null, versions),
    )

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(INSTRUCTION_TABLE, PART_TABLE, ENTITY_VERSIONS_TABLE, SHARED_INSTRUCTIONS_TABLE, CUSTOMER_BLOCKS_TABLE)

    private fun hit(kind: String, key: String) = SearchVectorHit(
        type = kind, key = key, title = "indexed title", score = 0.9, snippet = "indexed text", matchedChunks = 1, createdAt = "2026-11-05T10:00:00Z",
    )

    /** What [who] is shown when the index answers every kind with a hit on [keys]. */
    private suspend fun shownTo(who: String, vararg keys: Pair<String, String>): List<SearchResultItem> {
        found = keys.map { (kind, key) -> hit(kind, key) }
        return search.search(who, "plan", 50, null, Space.CHAT)
    }

    private suspend fun titles(who: String, id: String) = shownTo(who, "instructions" to "INS-$id", "parts" to "PRT-$id").map { it.type to it.title }

    private suspend fun store(id: String, owner: String, name: String, version: Int = 1) {
        instructionRows.saveInstruction(Instruction(id = "INS-$id", creator = owner, name = name, instructions = "text", version = version))
        versions.transact(listOf(partRows.versionPut(Part("PRT-$id", owner, name, "text", version))), "part $id")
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
        assertEquals(listOf("indexed text", "indexed text"), shownTo("CU-owner", "instructions" to "INS-1", "parts" to "PRT-1").map { it.snippet })

        instructionRows.deleteInstruction("INS-1")
        partRows.delete("PRT-1")
        assertEquals(emptyList(), titles("CU-owner", "1"))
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
    fun `a hit whose item is gone is no result, but for an email, which is in no table`(): Unit = runBlocking {
        val kinds = search.kinds + "notes" + "calendar"

        assertEquals(listOf("email" to "indexed title"), shownTo("CU-owner", *kinds.map { it to "gone" }.toTypedArray()).map { it.type to it.title })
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
        instructionRows.saveInstruction(Instruction(id = "INS-2", creator = "CU-owner", name = "", instructions = "text", version = 1))

        val shown = shownTo("CU-owner", "instructions" to "INS-1", "instructions" to "INS-2")

        assertEquals(512, shown[0].title?.length)
        assertNull(shown[1].title)
    }
}
