package com.genflowly.service

import com.genflowly.config.ConversationLimits
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.ListRefusedException
import com.genflowly.models.Instruction
import com.genflowly.models.Part
import com.genflowly.models.PartScope
import com.genflowly.models.ShareRole
import com.genflowly.models.Space
import com.genflowly.models.api.SearchResultItem.Companion.MATCH_KEYWORD
import com.genflowly.models.api.SearchResultItem.Companion.MATCH_SEMANTIC
import com.genflowly.providers.SearchAnswer
import com.genflowly.providers.SearchUnavailableException
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.CustomerBlock
import io.mockk.coEvery
import io.mockk.mockk
import java.io.File
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Tag

/**
 * Every search of instructions and parts, on DynamoDB Local with an index that still holds older texts: a hit is a
 * result when the item's current text answers the query, for its owner and for whoever it is shared with, and one that
 * doesn't leaves its place to the next.
 */
@Tag("contract")
class ItemSearchTest {
    private val mib = 1024L * 1024
    private val lists = ItemLists(DynamoDbLocal.client, ConversationLimits(readHeapBytes = 2 * mib))
    private val bar = UnifiedSearchService(
        lists.retrieval, mockk(), mockk(), mockk(relaxed = true),
        ReadableInstructions(lists.instructionRepository) { reader, id, creator -> lists.instructions.canRead(reader, id, creator) }, lists.parts, lists.reads,
    )
    private val owner = "CU-owner"
    private val reader = "CU-reader"

    /** What the index holds, best first; it gives as many as it is asked for, as the engine does. */
    private var index = emptyList<SearchVectorHit>()
    private var mode: String? = null
    private var partFailed = false

    /** What happens while the engine searches. */
    private var meanwhile: suspend () -> Unit = {}

    @BeforeTest
    fun setUp() {
        ItemLists.recreateTables()
        coEvery { lists.retrieval.search(any(), any(), any(), any(), any()) } coAnswers {
            meanwhile()
            SearchAnswer(index.filter { it.type in arg<List<String>>(3) }.take(arg(2)), mode, partFailed)
        }
    }

    /** Version [version] of item [id], an instruction and a part, made by the owner. */
    private suspend fun store(id: String, name: String, text: String, version: Int = 1, category: String? = null, tags: List<String>? = null) {
        lists.instructionRepository.saveInstruction(Instruction("INS-$id", owner, name, text, version, category = category, tags = tags))
        lists.versions.transact(listOf(lists.partRepository.versionPut(Part("PRT-$id", owner, name, text, version))), "part $id")
    }

    private suspend fun share(id: String) =
        listOf("INS-$id", "PRT-$id").forEach { lists.shares.shareEntityWithCustomer(it, reader, owner, ShareRole.VIEW) }

    private fun hits(id: String, indexed: String, match: String) = listOf("instructions" to "INS-$id", "parts" to "PRT-$id").map { (type, key) ->
        SearchVectorHit(type, key, "", if (match == MATCH_KEYWORD) null else 0.9, indexed, 1, NOW, match)
    }

    /** The items each search answers [who] with: the instructions', the parts' and the search bar's for either kind. */
    private suspend fun found(who: String, query: String, limit: Int = 10): Map<String, List<String>> = mapOf(
        "instructions" to lists.instructions.searchInstructions(who, query).instructions.map { it.id },
        "parts" to lists.parts.searchParts(who, PartScope.ALL, query, limit).parts.map { it.id },
        "bar, instructions" to bar.search(who, query, limit, listOf("instructions"), Space.CHAT).results.map { it.key },
        "bar, parts" to bar.search(who, query, limit, listOf("parts"), Space.CHAT).results.map { it.key },
    ).mapValues { (_, ids) -> ids.map { it.drop("INS-".length) } }

    private fun everywhere(vararg ids: String) =
        listOf("instructions", "parts", "bar, instructions", "bar, parts").associateWith { ids.toList() }

    @Test
    fun `an item is found by what it says now, by its owner and by whoever it is shared with`(): Unit = runBlocking {
        val before = "The key is under the blue pot. Water the plants on Mondays."
        store("1", "House", before)
        share("1")
        for (match in listOf(MATCH_KEYWORD, MATCH_SEMANTIC)) for (who in listOf(owner, reader)) {
            index = hits("1", before, match)
            assertEquals(everywhere("1"), found(who, "blue pot"), "$who, $match")
        }

        store("1", "House", "Water the plants on Mondays.", version = 2)
        for (who in listOf(owner, reader)) {
            index = hits("1", before, MATCH_KEYWORD)
            assertEquals(everywhere(), found(who, "blue pot"), "$who, by words")
            assertEquals(everywhere("1"), found(who, "plants"), "$who, by words that are left")
            index = hits("1", "The key is under the blue pot.", MATCH_SEMANTIC)
            assertEquals(everywhere(), found(who, "where is it hidden"), "$who, by meaning")
            index = hits("1", "Water the plants on Mondays.", MATCH_SEMANTIC)
            assertEquals(everywhere("1"), found(who, "gardening"), "$who, by the meaning of what is left")
        }
    }

    @Test
    fun `a chunk that stands in part is found by the words that are left, whichever way the index found it`(): Unit = runBlocking {
        val before = "House\nKeys\nhidden\n\nThe key is under the blue pot. Water the plants on Mondays."
        store("1", "House", "Water the plants on Mondays.", category = "Garden", tags = listOf("weekly"))
        share("1")
        for (by in listOf(null, "hybrid")) for (match in listOf(MATCH_SEMANTIC, MATCH_KEYWORD)) for (who in listOf(owner, reader)) {
            mode = by
            index = hits("1", before, match)
            for (query in listOf("blue pot", "Blue", "where is the blue pot?", "\"pot\", plants", "keys", "hidden", "pot water")) {
                assertEquals(everywhere(), found(who, query, limit = 1), "$who, $by, $match, $query")
            }
            assertEquals(everywhere("1"), found(who, "water plants", limit = 1), "$who, $by, $match")
        }
        index = hits("1", before, MATCH_SEMANTIC)
        for (who in listOf(owner, reader)) assertEquals(everywhere("1"), found(who, "gardening", limit = 1), who)
    }

    @Test
    fun `what may be shown is decided after the index answered`(): Unit = runBlocking {
        val text = "Water the plants on Mondays."
        val changes: Map<String, suspend (String) -> Unit> = mapOf(
            "a share that ended" to { id -> listOf("INS-$id", "PRT-$id").forEach { lists.shares.unshareEntityWithCustomer(it, reader) } },
            "a block by the owner" to { _ -> lists.blocks.block(CustomerBlock(owner, reader, null, null, NOW)) },
            "a block by the reader" to { _ -> lists.blocks.block(CustomerBlock(reader, owner, null, null, NOW)) },
            "a new text" to { id -> store(id, "House", "Nothing to do.", version = 2) },
        )
        val searches: List<suspend () -> List<String>> = listOf(
            { lists.instructions.searchInstructions(reader, "plants").instructions.map { it.id } },
            { lists.parts.searchParts(reader, PartScope.ALL, "plants", 10).parts.map { it.id } },
        )
        index = hits("1", text, MATCH_SEMANTIC)
        for ((change, make) in changes) for (search in searches) {
            meanwhile = {}
            ItemLists.recreateTables()
            store("1", "House", text)
            share("1")
            assertEquals(1, search().size, change)
            meanwhile = { make("1") }
            assertEquals(emptyList(), search(), change)
        }
    }

    @Test
    fun `the role shown is the one the reader has when the index has answered`(): Unit = runBlocking {
        store("1", "House", "Water the plants.")
        suspend fun mayEdit() =
            listOf("INS-1", "PRT-1").forEach { lists.shares.shareEntityWithCustomer(it, reader, owner, ShareRole.EDIT) }
        index = hits("1", "Water the plants.", MATCH_KEYWORD)
        val searches = listOf<suspend () -> List<ShareRole?>>(
            { lists.instructions.searchInstructions(reader, "plants").instructions.map { it.role } },
            { lists.parts.searchParts(reader, PartScope.ALL, "plants", 10).parts.map { it.role } },
        )
        for (search in searches) {
            meanwhile = {}
            mayEdit()
            assertEquals(listOf<ShareRole?>(ShareRole.EDIT), search())
            meanwhile = { share("1") }
            assertEquals(listOf<ShareRole?>(ShareRole.VIEW), search())
        }
    }

    @Test
    fun `an item is found by its name, its category and its tags as they are now`(): Unit = runBlocking {
        store("1", "Lisbon notes", "Book the train.", category = "Travel", tags = listOf("railway"))
        store("1", "Porto notes", "Book the train.", version = 2, category = "Trips", tags = listOf("slow"))
        share("1")
        index = hits("1", "Lisbon notes\nTravel\nrailway\n\nBook the train.", MATCH_KEYWORD)

        for (who in listOf(owner, reader)) {
            assertEquals(everywhere("1"), found(who, "porto"), who)
            for (old in listOf("lisbon", "travel", "railway")) assertEquals(everywhere(), found(who, old), "$who, $old")
            for (label in listOf("trips", "slow")) {
                assertEquals(listOf("1"), found(who, label).getValue("instructions"), "$who, $label")
                assertEquals(listOf("1"), found(who, label).getValue("bar, instructions"), "$who, $label")
            }
        }
        index = hits("1", "Porto notes", MATCH_SEMANTIC)
        assertEquals(everywhere("1"), found(reader, "where shall we go"))
    }

    @Test
    fun `the next hits take the place of those that are no results, in the index's order`(): Unit = runBlocking {
        val current = (1..60).filter { it % 2 == 0 || it > 40 }
        for (n in 1..60) {
            store("$n", "Item $n", if (n in current) "About plants." else "About nothing.")
            share("$n")
        }
        index = (1..60).flatMap { hits("$it", "About plants.", MATCH_KEYWORD) }

        for (who in listOf(owner, reader)) {
            val shown = found(who, "plants", limit = 12)
            assertEquals(current.take(25).map { "$it" }, shown.getValue("instructions"), who)
            for (search in listOf("parts", "bar, instructions", "bar, parts")) assertEquals(current.take(12).map { "$it" }, shown.getValue(search), "$who, $search")
            assertEquals(current.take(1).map { "$it" }, found(who, "plants", limit = 1).getValue("parts"), who)
        }
    }

    @Test
    fun `fewer results than asked for are all there are`(): Unit = runBlocking {
        for (n in 1..12) {
            store("$n", "Item $n", if (n == 3 || n == 11) "About plants." else "About nothing.")
            share("$n")
        }
        index = (1..12).flatMap { hits("$it", "About plants.", MATCH_KEYWORD) }

        for (who in listOf(owner, reader)) assertEquals(everywhere("3", "11"), found(who, "plants"), who)
    }

    @Test
    fun `an answer of the unified index is checked by the words it searches by`(): Unit = runBlocking {
        store("1", "House", "Water the plants on Mondays.")
        share("1")
        index = hits("1", "Water the plants on Mondays.", MATCH_KEYWORD)

        for (who in listOf(owner, reader)) {
            mode = "hybrid"
            for (query in listOf("water the pla", "plants, Mondays!")) assertEquals(everywhere("1"), found(who, query), "$who, $query")
            assertEquals(everywhere(), found(who, "ants"), "$who, inside a word")
            mode = null
            assertEquals(everywhere(), found(who, "plants, Mondays!"), "$who, the collections' search")
            assertEquals(everywhere("1"), found(who, "ants"), "$who, inside a word, the collections' search")
        }
    }

    @Test
    fun `every search says how it searched`(): Unit = runBlocking {
        store("1", "House", "Water the plants.")
        index = hits("1", "Water the plants.", MATCH_KEYWORD)
        for (said in listOf("keyword_only", "hybrid", null)) {
            mode = said
            val modes = listOf(
                lists.instructions.searchInstructions(owner, "plants").mode, lists.parts.searchParts(owner, PartScope.ALL, "plants", 10).mode,
                bar.search(owner, "plants", 10, null, Space.CHAT).mode,
            )
            assertEquals(List(3) { said }, modes)
        }
    }

    @Test
    fun `with nothing to show, a search that partly failed is an error and no empty answer`(): Unit = runBlocking {
        store("1", "House", "Water the plants.")
        share("1")
        partFailed = true
        for (who in listOf(owner, reader)) for (held in listOf(emptyList(), hits("1", "The key is under the blue pot.", MATCH_SEMANTIC))) {
            index = held
            assertFailsWith<SearchUnavailableException> { lists.instructions.searchInstructions(who, "blue pot") }
            assertFailsWith<SearchUnavailableException> { lists.parts.searchParts(who, PartScope.ALL, "blue pot", 10) }
            assertFailsWith<SearchUnavailableException> { bar.search(who, "blue pot", 10, null, Space.CHAT) }
        }
        assertEquals(0L, lists.reads.inUse)
        index = hits("1", "Water the plants.", MATCH_KEYWORD)
        assertEquals(everywhere("1"), found(reader, "plants"))
    }

    @Test
    fun `an item given twice by the index is one result`(): Unit = runBlocking {
        store("1", "House", "Water the plants.")
        index = hits("1", "Water the plants.", MATCH_SEMANTIC) + hits("1", "Water the plants.", MATCH_KEYWORD)

        assertEquals(everywhere("1"), found(owner, "plants"))
    }

    @Test
    fun `only results count towards what an answer may take`(): Unit = runBlocking {
        val long = "x".repeat(100_000)
        for (n in 1..12) store("$n", "Item $n", long)
        store("13", "Item 13", "About plants.")
        index = (1..13).flatMap { hits("$it", "About plants.", MATCH_KEYWORD) }

        assertEquals(everywhere("13"), found(owner, "plants"))
        assertEquals(0L, lists.reads.inUse)

        val refused = assertFailsWith<ListRefusedException> { lists.instructions.searchInstructions(owner, "xxx") }
        assertEquals(InstructionMessage.INSTRUCTIONS_TOO_LARGE, refused.serverMessage)
        val page = lists.parts.searchParts(owner, PartScope.ALL, "xxx", 50).parts.map { it.id }
        assertTrue(page.size in 1..11, "$page")
        assertEquals((1..page.size).map { "PRT-$it" }, page)
    }

    @Test
    fun `the engine's hits are read in one place`() {
        val sources = File("src/main/kotlin").walkTopDown().filter { it.extension == "kt" }.toList()

        assertEquals(listOf("IndexHits.kt"), sources.filter { "UncheckedHits::class" in it.readText() }.map { it.name })
        val client = sources.single { it.name == "RetrievalServerClient.kt" }.readText()
        assertEquals(1, Regex("""@UncheckedHits\s+suspend fun search\(""").findAll(client).count())
        assertEquals(1, Regex("""\): SearchAnswer\b""").findAll(client).count())
    }

    private companion object {
        const val NOW = "2026-12-29T00:00:00Z"
    }
}
