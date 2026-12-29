package com.genflowly.service

import com.genflowly.models.Conversation
import com.genflowly.models.Space
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.SearchResultItem
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchNotConfiguredException
import com.genflowly.providers.SearchSetupReason
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.MemoryRepository
import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.assertThrows
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Unified search (UA-637): the engine's hybrid hits in their fused order, each
 * enriched and checked for visibility; a keyword-only hit keeps its match and
 * loses its score; the search runs without an embedding key and never without
 * a vector DB. A kind without a rule is never searched nor returned
 * ([com.genflowly.contract.SearchAccessContractTest] has what each rule shows).
 */
class UnifiedSearchServiceTest {

    private val retrieval = mockk<RetrievalServerClient>()
    private val conversations = mockk<ConversationRepository>(relaxed = true)
    private val memories = mockk<MemoryRepository>(relaxed = true)
    private var entitlements = ALL_ENTITLEMENTS
    private val service = UnifiedSearchService(
        retrieval, conversations, memories,
        CustomerEntitlementService(
            mockk { coEvery { getEntitlements(any()) } answers { entitlements } }, mockk(), mockk()
        ),
        instructions = mockk(), parts = mockk(),
    )

    private fun hit(type: String, key: String, score: Double, match: String = "semantic") = SearchVectorHit(
        type = type, key = key, title = "", score = score, snippet = "chunk", matchedChunks = 1, createdAt = "2026-11-05T10:00:00Z",
        match = match
    )

    private fun ownConversation(id: String, title: String, space: Space = Space.CHAT, archived: Boolean = false) {
        coEvery { conversations.getConversationById(id, any()) } returns
            Conversation(conversationId = id, customerId = "CU1", client = "web", space = space)
        coEvery { conversations.isConversationArchived(id, "CU1") } returns archived
        coEvery { conversations.getConversationTitle(id, "CU1") } returns title
    }

    @Test
    fun `hits come in the engine's order, a keyword-only one marked so and without a score`() = runTest {
        ownConversation("C-words", "Taxes 2026")
        ownConversation("C-vector", "Old chat")
        coEvery { retrieval.search("CU1", "home office", 10 + 50, listOf("conversation")) } returns
            listOf(hit("conversation", "C-words", 0.0, "keyword"), hit("conversation", "C-vector", 0.8))

        val results = service.search("CU1", "home office", 10, listOf("conversation"))

        assertEquals(listOf("C-words" to SearchResultItem.MATCH_KEYWORD, "C-vector" to SearchResultItem.MATCH_SEMANTIC),
            results.map { it.key to it.match })
        assertEquals(listOf(null, 0.8), results.map { it.score })
        assertEquals("Taxes 2026", results[0].title)
    }

    @Test
    fun `every kind the engine can return has a rule, but for notes, which no app has, and emails, which no table has`() {
        val named = Regex("KNOWN_TYPE_TOKENS = \\(([^)]*)\\)")
        for (list in listOf("../genai-engine/ports/cloud/vectors.py", "../encoding-library/src/encoding_library/utils/vector_db.py")) {
            val kinds = named.find(File(list).readText())!!.groupValues[1].split(',').map { it.trim().trim('"') }.filter { it.isNotEmpty() }

            assertEquals(kinds.toSet() - "notes" - "email", service.kinds, "A kind in $list needs its rule in UnifiedSearchService")
        }
    }

    @Test
    fun `an app that asks for a kind without a rule gets the others it names, and nothing of that kind`() = runTest {
        ownConversation("C1", "Taxes 2026")
        val asked = mutableListOf<List<String>>()
        coEvery { retrieval.search(any(), any(), any(), capture(asked)) } returns
            listOf(hit("notes", "N1", 0.9), hit("email", "E1", 0.9), hit("calendar", "D1", 0.9), hit("conversation", "C1", 0.8))

        assertEquals(listOf("C1"), service.search("CU1", "taxes", 10, listOf("notes", "conversation")).map { it.key })
        assertEquals(listOf("C1"), service.search("CU1", "taxes", 10).map { it.key })
        assertEquals(listOf("conversation"), asked[0])
        assertEquals(service.kinds, asked[1].toSet())
    }

    @Test
    fun `a kind without a rule is an empty answer, with or without a vector DB`() = runTest {
        for (hasVectorDb in listOf(true, false)) {
            entitlements = ALL_ENTITLEMENTS.copy(isVectorDbStoringEnabled = hasVectorDb)
            assertEquals(emptyList(), service.search("CU1", "taxes", 10, listOf("notes", "email", "calendar")))
        }
        coVerify(exactly = 0) { retrieval.search(any(), any(), any(), any()) }
    }

    @Test
    fun `a search keeps only the conversations of its space, and drops archived and foreign ones`() = runTest {
        ownConversation("C-chat", "Chat")
        ownConversation("C-build", "Build", Space.BUILD)
        ownConversation("C-archived", "Gone", archived = true)
        coEvery { conversations.getConversationById("C-theirs", any()) } returns
            Conversation(conversationId = "C-theirs", customerId = "CU2", client = "web", space = Space.CHAT)
        coEvery { retrieval.search(any(), any(), any(), any()) } returns listOf(
            hit("conversation", "C-chat", 0.9), hit("conversation", "C-build", 0.8),
            hit("conversation", "C-archived", 0.7), hit("conversation", "C-theirs", 0.6),
        )

        assertEquals(listOf("C-chat"), service.search("CU1", "home office", 10, listOf("conversation")).map { it.key })
        assertEquals(listOf("C-build"), service.search("CU1", "home office", 10, listOf("conversation"), Space.BUILD).map { it.key })
    }

    @Test
    fun `a memory answers with its current text and category, a forgotten one is dropped`() = runTest {
        coEvery { memories.getMemory("CU1", "MEM#1") } returns CustomerMemory(
            memoryId = "MEM#1", text = "Prefers window seats", kind = MemoryKind.EPISODIC, category = "travel",
            sourceType = MemorySourceType.CONVERSATION, createdAt = "t", updatedAt = "t"
        )
        coEvery { memories.getMemory("CU1", "MEM#gone") } returns null
        coEvery { retrieval.search(any(), any(), any(), any()) } returns listOf(hit("memory", "MEM#1", 0.9), hit("memory", "MEM#gone", 0.8))

        val results = service.search("CU1", "seats", 10, listOf("memory"))

        assertEquals(listOf("MEM#1"), results.map { it.key })
        assertEquals("Prefers window seats" to "travel", results[0].title to results[0].snippet)
    }

    @Test
    fun `hits that can't be shown make room for the next ones, which are looked up only then`() = runTest {
        (1..30).forEach { ownConversation("C$it", "Chat $it") }
        val found = (1..30).map { hit("conversation", "C$it", 1.0 / it) }
        coEvery { retrieval.search(any(), any(), any(), any()) } returns found

        assertEquals((1..10).map { "C$it" }, service.search("CU1", "taxes", 10, listOf("conversation")).map { it.key })
        coVerify(exactly = 0) { conversations.getConversationById("C11", any()) }

        // Ten looked up at once, also for fewer results.
        clearMocks(conversations, answers = false)
        assertEquals(listOf("C1", "C2"), service.search("CU1", "taxes", 2, listOf("conversation")).map { it.key })
        coVerify(exactly = 10) { conversations.getConversationById(any(), any()) }

        (1..12).forEach { ownConversation("C$it", "Gone", archived = true) }
        assertEquals((13..22).map { "C$it" }, service.search("CU1", "taxes", 10, listOf("conversation")).map { it.key })
    }

    @Test
    fun `without a vector DB nothing is searched, without an embedding key the engine is asked`() = runTest {
        entitlements = ALL_ENTITLEMENTS.copy(isVectorDbStoringEnabled = false)
        assertEquals(SearchSetupReason.VECTOR_DB, assertThrows<SearchNotConfiguredException> { service.search("CU1", "x", 10) }.reason)
        coVerify(exactly = 0) { retrieval.search(any(), any(), any(), any()) }

        entitlements = ALL_ENTITLEMENTS.copy(isEmbeddingCreationEnabled = false)
        coEvery { retrieval.search("CU1", "x", 10 + 50, service.kinds.toList()) } returns emptyList()
        assertEquals(emptyList(), service.search("CU1", "x", 10))
        coVerify(exactly = 1) { retrieval.search("CU1", "x", 10 + 50, service.kinds.toList()) }
    }
}
