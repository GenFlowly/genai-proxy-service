package com.genflowly.service

import kotlinx.coroutines.flow.emptyFlow
import io.mockk.every
import com.genflowly.models.CustomerEntitlements
import com.genflowly.models.Instruction
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchAnswer
import com.genflowly.providers.SearchNotConfiguredException
import com.genflowly.providers.SearchSetupReason
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

/**
 * Instruction search: a failed search is passed on instead of answering with
 * no instructions (L2-001); the index's hybrid hits come in their order,
 * hydrated from the latest accessible versions; a blank query never searches.
 */
class InstructionSearchErrorTest {

    private val retrievalServerClient = mockk<RetrievalServerClient>()
    private val instructionRepository = mockk<InstructionRepository>()
    private val shareRepository = mockk<ShareRepository>()
    private var entitlements = ALL_ENTITLEMENTS

    private val service = InstructionService(
        instructionRepository, shareRepository, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), retrievalServerClient,
        mockk(relaxed = true),
        CustomerEntitlementService(
            mockk { coEvery { getEntitlements(any()) } answers { entitlements } }, mockk(), mockk(), path = EmbeddingPath(byTheIndex = false)
        ), mockk(relaxed = true), ContentFilter(emptyList())
    )

    private fun instruction(id: String, version: Int, name: String, text: String, synced: Boolean) = Instruction(
        id = id, creator = "CU-1", name = name, instructions = text, version = version, syncedWithVectorDb = synced
    )

    private fun owned(vararg instructions: Instruction) {
        instructionRepository.answersFrom { instructions.toList() }
        every { shareRepository.itemsSharedWith(any(), "INS-") } returns emptyFlow()
    }

    private fun vectorHits(vararg ids: String, indexed: String, mode: String? = null) {
        coEvery { retrievalServerClient.search(any(), any(), any(), any(), any()) } returns SearchAnswer(ids.map {
            SearchVectorHit(type = "instructions", key = it, title = "", score = 0.5, snippet = indexed, matchedChunks = 1, createdAt = "")
        }, mode)
    }

    @Test
    fun `a search that couldn't run is passed on`() = runTest {
        owned(instruction("INS-1", 1, "Tax advisor", "taxes", synced = true))
        coEvery { retrievalServerClient.search(any(), any(), any(), any(), any()) } throws
            SearchNotConfiguredException(SearchSetupReason.VECTOR_DB, "No vector DB")

        val error = assertThrows<SearchNotConfiguredException> { service.searchInstructions("CU-1", "tests") }
        assertEquals(SearchSetupReason.VECTOR_DB, error.reason)
    }

    @Test
    fun `an account without a key and a vector DB finds its instructions by words, and one without a key alone is told what it adds`() = runTest {
        owned(instruction("INS-1", 1, "Tax advisor", "taxes", synced = false))
        entitlements = CustomerEntitlements()
        vectorHits("INS-1", indexed = "taxes", mode = "keyword_only")

        val found = service.searchInstructions("CU-1", "taxes")

        assertEquals(listOf("INS-1"), found.instructions.map { it.id })
        assertEquals("keyword_only" to null, found.mode to found.notice)

        entitlements = CustomerEntitlements(isVectorDbStoringEnabled = true)
        assertEquals("SEARCH_KEYWORD_ONLY", service.searchInstructions("CU-1", "taxes").notice)
    }

    @Test
    fun `a blank query lists every instruction without searching`() = runTest {
        owned(instruction("INS-1", 1, "Tax advisor", "taxes", synced = true))

        assertEquals(listOf("INS-1"), service.searchInstructions("CU-1", "  ").instructions.map { it.id })
        coVerify(exactly = 0) { retrievalServerClient.search(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `the index answers in its fused order, hydrated from the latest accessible versions`() = runTest {
        owned(
            instruction("INS-new", 2, "Immigration helper", "Explains H1B visa rules", synced = false),
            instruction("INS-new", 1, "Old draft", "unrelated", synced = true),
            instruction("INS-old", 1, "Visa expert", "visa", synced = true),
        )
        vectorHits("INS-old", "INS-new", "INS-gone", indexed = "visa")

        val found = service.searchInstructions("CU-1", "h1b visa").instructions

        assertEquals(listOf("INS-old", "INS-new"), found.map { it.id })
        assertEquals(2, found.first { it.id == "INS-new" }.version)
    }
}
