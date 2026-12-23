package com.genflowly.service

import com.genflowly.models.Part
import com.genflowly.models.PartScope
import com.genflowly.models.ShareRole
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchNotConfiguredException
import com.genflowly.providers.SearchSetupReason
import com.genflowly.providers.SearchUnavailableException
import com.genflowly.providers.SearchVectorHit
import com.genflowly.repository.EntityVersionRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

/**
 * The picker's part search: a blank query lists the scope; otherwise parts
 * not yet in the vector index are keyword-matched and listed first, then the
 * vector hits over the scope's allow-list in their order; a search that
 * couldn't run is passed on; blocked creators' parts are in no scope.
 */
class PartSearchTest {

    private val me = "CU-1"
    private val friend = "CU-2"
    private val author = "CU-3"
    private val blocked = "CU-4"

    private val store = FakePartStore()
    private val retrieval = mockk<RetrievalServerClient>()
    private var entitlements = ALL_ENTITLEMENTS
    private var hidden = emptySet<String>()
    private val blocks = mockk<BlockService>().also {
        coEvery { it.relatedCustomerIds(any()) } answers { hidden }
        coEvery { it.isBlockedEitherWay(any(), any()) } answers { secondArg<String>() in hidden || firstArg<String>() in hidden }
    }

    private val versions = mockk<EntityVersionRepository>().also {
        coEvery { it.draftIdsOf(any(), any()) } returns emptyList()
        coEvery { it.getDrafts(any(), any(), any()) } returns emptyMap()
    }

    private val service = PartService(
        store.repo, store.shareRepo, blocks, ContentFilter(emptyList()), null, versions,
        retrieval = retrieval,
        entitlements = CustomerEntitlementService(
            mockk { coEvery { getEntitlements(any()) } answers { entitlements } }, mockk(), mockk()
        ),
    )

    private fun part(id: String, creator: String, name: String, text: String, updatedAt: String, synced: Boolean = true, version: Int = 1) {
        store.rows[id to version] = Part(id, creator, name, text, version, createdAt = updatedAt, updatedAt = updatedAt, syncedWithVectorDb = synced)
    }

    private fun vectorHits(vararg ids: String) {
        coEvery { retrieval.search(any(), any(), any(), any(), any()) } returns ids.map {
            SearchVectorHit(type = "parts", key = it, title = "", score = 0.5, snippet = "", matchedChunks = 1, createdAt = "")
        }
    }

    private suspend fun ids(scope: PartScope, query: String, limit: Int = 50) =
        service.searchParts(me, scope, query, limit).parts.map { it.id }

    /** Mine: PRT-mine and PRT-old; shared by name: PRT-shared; the Library: PRT-public and PRT-blocked. */
    private fun everyScope() {
        part("PRT-mine", me, "Citations", "Cite every claim.", "2026-12-20T00:00:00Z")
        part("PRT-old", me, "Tone", "Be warm.", "2026-12-01T00:00:00Z")
        part("PRT-shared", friend, "Glossary", "Define terms.", "2026-12-21T00:00:00Z")
        part("PRT-public", author, "Sources", "Link the source.", "2026-12-22T00:00:00Z")
        part("PRT-blocked", blocked, "Sources too", "Link the source.", "2026-12-23T00:00:00Z")
        store.share("PRT-shared", me, ShareRole.VIEW)
        store.share("PRT-public", "PUBLIC", ShareRole.VIEW)
        store.share("PRT-blocked", "PUBLIC", ShareRole.VIEW)
        hidden = setOf(blocked)
    }

    @Test
    fun `a blank query lists each scope, newest first, without searching`() = runTest {
        everyScope()

        assertEquals(listOf("PRT-mine", "PRT-old"), ids(PartScope.MINE, ""))
        assertEquals(listOf("PRT-shared"), ids(PartScope.SHARED, "  "))
        assertEquals(listOf("PRT-public"), ids(PartScope.LIBRARY, ""))
        assertEquals(listOf("PRT-public", "PRT-shared", "PRT-mine", "PRT-old"), ids(PartScope.ALL, ""))
        assertEquals(listOf("PRT-public", "PRT-shared"), ids(PartScope.ALL, "", limit = 2))
        coVerify(exactly = 0) { retrieval.search(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a blank search lists exactly what the parts list lists, in each scope`() = runTest {
        everyScope()
        store.share("PRT-blocked", me, ShareRole.EDIT)

        for (scope in PartScope.entries) {
            assertEquals(
                service.listParts(me, scope, null, 50).parts,
                service.searchParts(me, scope, "", 50).parts,
                "$scope",
            )
        }
    }

    @Test
    fun `a listed part reads as its latest version, with the caller's role and who else can see it`() = runTest {
        everyScope()
        part("PRT-mine", me, "Citations", "Cite every claim, with a link.", "2026-12-20T00:00:00Z", version = 2)

        val listed = service.searchParts(me, PartScope.ALL, "", 50).parts.associateBy { it.id }

        assertEquals(2 to "Cite every claim, with a link.", listed.getValue("PRT-mine").let { it.version to it.text })
        assertEquals(ShareRole.OWNER, listed.getValue("PRT-mine").role)
        assertEquals(ShareRole.VIEW, listed.getValue("PRT-shared").role)
        assertEquals("public", listed.getValue("PRT-public").visibility.name.lowercase())
    }

    @Test
    fun `the vector search runs over the scope's part ids and keeps its order`() = runTest {
        everyScope()
        val allowed = slot<Map<String, List<String>>>()
        coEvery { retrieval.search(me, "sources", 50, listOf("parts"), capture(allowed)) } returns listOf("PRT-shared", "PRT-mine", "PRT-public").map {
            SearchVectorHit(type = "parts", key = it, title = "", score = 0.5, snippet = "", matchedChunks = 1, createdAt = "")
        }

        assertEquals(listOf("PRT-shared", "PRT-mine", "PRT-public"), ids(PartScope.ALL, " sources "))
        assertEquals(setOf("PRT-public", "PRT-shared", "PRT-mine", "PRT-old"), allowed.captured.getValue("parts").toSet())
    }

    @Test
    fun `the allow-list is the scope's alone`() = runTest {
        everyScope()
        val allowed = mutableListOf<Map<String, List<String>>>()
        coEvery { retrieval.search(any(), any(), any(), any(), capture(allowed)) } returns emptyList()

        ids(PartScope.MINE, "tone")
        ids(PartScope.SHARED, "tone")
        ids(PartScope.LIBRARY, "tone")

        assertEquals(
            listOf(setOf("PRT-mine", "PRT-old"), setOf("PRT-shared"), setOf("PRT-public")),
            allowed.map { it.getValue("parts").toSet() },
        )
    }

    @Test
    fun `a part not yet indexed is found by keyword, ahead of the vector hits`() = runTest {
        part("PRT-new", me, "Visa rules", "Explains H1B visa timelines", "2026-12-22T00:00:00Z", synced = false)
        part("PRT-indexed", me, "Visa expert", "visa", "2026-12-21T00:00:00Z")
        part("PRT-other", me, "H1B planner", "visa dates", "2026-12-20T00:00:00Z", synced = false)
        part("PRT-unrelated", me, "Tone", "Be warm", "2026-12-19T00:00:00Z", synced = false)
        vectorHits("PRT-indexed")

        assertEquals(listOf("PRT-new", "PRT-other", "PRT-indexed"), ids(PartScope.MINE, "h1b visa"))
    }

    @Test
    fun `a part found both ways is listed once, as its vector hit`() = runTest {
        part("PRT-1", me, "Visa rules", "h1b visa", "2026-12-22T00:00:00Z", synced = false)
        part("PRT-2", me, "Visa expert", "visa", "2026-12-21T00:00:00Z")
        vectorHits("PRT-2", "PRT-1")

        assertEquals(listOf("PRT-2", "PRT-1"), ids(PartScope.MINE, "h1b visa"))
    }

    @Test
    fun `an indexed part is never keyword-matched, and hits outside the scope are dropped`() = runTest {
        part("PRT-1", me, "Visa expert", "h1b visa", "2026-12-21T00:00:00Z")
        vectorHits("PRT-gone", "PRT-someone-elses")

        assertEquals(emptyList<String>(), ids(PartScope.MINE, "h1b visa"))
    }

    @Test
    fun `blocked creators' parts are in no scope, listed or searched`() = runTest {
        everyScope()
        store.share("PRT-blocked", me, ShareRole.EDIT)
        part("PRT-blocked-new", blocked, "Sources draft", "Link the source.", "2026-12-23T00:00:00Z", synced = false)
        store.share("PRT-blocked-new", me, ShareRole.VIEW)
        val allowed = mutableListOf<Map<String, List<String>>>()
        coEvery { retrieval.search(any(), any(), any(), any(), capture(allowed)) } returns listOf("PRT-blocked", "PRT-public").map {
            SearchVectorHit(type = "parts", key = it, title = "", score = 0.5, snippet = "", matchedChunks = 1, createdAt = "")
        }

        for (scope in PartScope.entries) {
            val listed = ids(scope, "")
            val found = ids(scope, "source")
            assertTrue("PRT-blocked" !in listed && "PRT-blocked-new" !in listed, "$scope lists $listed")
            assertTrue("PRT-blocked" !in found && "PRT-blocked-new" !in found, "$scope finds $found")
        }
        allowed.forEach { assertTrue(it.getValue("parts").none { id -> id.startsWith("PRT-blocked") }, "$it") }
    }

    @Test
    fun `nothing in scope searches nothing`() = runTest {
        everyScope()
        store.shares.remove("PRT-shared")

        assertEquals(emptyList<String>(), ids(PartScope.SHARED, "glossary"))
        coVerify(exactly = 0) { retrieval.search(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a customer without a vector DB or an embedding key is told before anything is searched`() = runTest {
        part("PRT-1", me, "Visa rules", "h1b visa", "2026-12-22T00:00:00Z", synced = false)

        entitlements = ALL_ENTITLEMENTS.copy(isVectorDbStoringEnabled = false)
        assertEquals(SearchSetupReason.VECTOR_DB, assertThrows<SearchNotConfiguredException> { ids(PartScope.MINE, "visa") }.reason)
        entitlements = ALL_ENTITLEMENTS.copy(isEmbeddingCreationEnabled = false)
        assertEquals(SearchSetupReason.EMBEDDING_KEY, assertThrows<SearchNotConfiguredException> { ids(PartScope.MINE, "visa") }.reason)

        coVerify(exactly = 0) { retrieval.search(any(), any(), any(), any(), any()) }
        assertEquals(listOf("PRT-1"), ids(PartScope.MINE, ""))
    }

    @Test
    fun `a search that couldn't run is passed on, never answered as no parts`() = runTest {
        part("PRT-1", me, "Visa rules", "h1b visa", "2026-12-22T00:00:00Z", synced = false)

        coEvery { retrieval.search(any(), any(), any(), any(), any()) } throws
            SearchNotConfiguredException(SearchSetupReason.EMBEDDING_KEY, "No key")
        assertEquals(SearchSetupReason.EMBEDDING_KEY, assertThrows<SearchNotConfiguredException> { ids(PartScope.MINE, "visa") }.reason)

        coEvery { retrieval.search(any(), any(), any(), any(), any()) } throws SearchUnavailableException(500, "Search failed: 500")
        assertThrows<SearchUnavailableException> { ids(PartScope.MINE, "visa") }
    }

    @Test
    fun `the limit bounds the answer and the vector search`() = runTest {
        (1..5).forEach { part("PRT-$it", me, "Visa $it", "visa", "2026-12-0${it}T00:00:00Z", synced = false) }
        coEvery { retrieval.search(me, "visa", 3, any(), any()) } returns emptyList()

        assertEquals(listOf("PRT-5", "PRT-4", "PRT-3"), ids(PartScope.MINE, "visa", limit = 3))
        assertEquals(1, ids(PartScope.MINE, "", limit = 0).size)
    }
}
