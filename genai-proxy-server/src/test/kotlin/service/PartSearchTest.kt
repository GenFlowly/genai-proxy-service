package com.genflowly.service

import com.genflowly.models.CustomerEntitlements
import com.genflowly.models.Part
import com.genflowly.models.PartScope
import com.genflowly.models.ShareRole
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.SearchAnswer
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
 * The picker's part search: a blank query lists the scope; otherwise the
 * index's hybrid hits over the scope's allow-list, in their order (which of them
 * are results: [ItemSearchTest]); a search
 * that couldn't run is passed on; blocked creators' parts are in no scope.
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
        coEvery { it.blockedAmong(any(), any()) } answers { secondArg<Collection<String>>().filter { who -> who in hidden }.toSet() }
        coEvery { it.isBlockedEitherWay(any(), any()) } answers { secondArg<String>() in hidden || firstArg<String>() in hidden }
    }

    private val versions = mockk<EntityVersionRepository>().also {
        coEvery { it.draftIdsOf(any(), any()) } returns emptyList()
        coEvery { it.draftInfos(any(), any()) } returns emptyMap()
    }

    private val service = PartService(
        store.repo, store.shareRepo, blocks, ContentFilter(emptyList()), null, versions,
        retrieval = retrieval,
        entitlements = CustomerEntitlementService(
            mockk { coEvery { getEntitlements(any()) } answers { entitlements } }, mockk(), mockk(), path = EmbeddingPath(byTheIndex = false)
        ),
    )

    private fun part(id: String, creator: String, name: String, text: String, updatedAt: String, synced: Boolean = true, version: Int = 1) {
        store.rows[id to version] = Part(id, creator, name, text, version, createdAt = updatedAt, updatedAt = updatedAt, syncedWithVectorDb = synced)
    }

    /** A hit on part [id] by the text it has now. */
    private fun hit(id: String) = SearchVectorHit(
        type = "parts", key = id, title = "", score = 0.5, snippet = store.rows.values.lastOrNull { it.id == id }?.text.orEmpty(), matchedChunks = 1, createdAt = "",
    )

    private fun answer(vararg ids: String, mode: String? = null) = SearchAnswer(ids.map(::hit), mode)

    private fun vectorHits(vararg ids: String, mode: String? = null) {
        coEvery { retrieval.search(any(), any(), any(), any(), any()) } returns answer(*ids, mode = mode)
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
    fun `the vector search runs over the scope's part ids, by who made each, and keeps its order`() = runTest {
        everyScope()
        val allowed = slot<Map<String, Map<String, List<String>>>>()
        coEvery { retrieval.search(me, "sources", 50 + 50, listOf("parts"), capture(allowed)) } returns
            answer("PRT-shared", "PRT-mine", "PRT-public")

        assertEquals(listOf("PRT-shared", "PRT-mine", "PRT-public"), ids(PartScope.ALL, " sources "))
        assertEquals(
            mapOf(me to setOf("PRT-mine", "PRT-old"), friend to setOf("PRT-shared"), author to setOf("PRT-public")),
            allowed.captured.getValue("parts").mapValues { (_, ids) -> ids.toSet() }
        )
    }

    @Test
    fun `the allow-list is the scope's alone`() = runTest {
        everyScope()
        val allowed = mutableListOf<Map<String, Map<String, List<String>>>>()
        coEvery { retrieval.search(any(), any(), any(), any(), capture(allowed)) } returns answer()

        ids(PartScope.MINE, "tone")
        ids(PartScope.SHARED, "tone")
        ids(PartScope.LIBRARY, "tone")

        assertEquals(
            listOf(setOf("PRT-mine", "PRT-old"), setOf("PRT-shared"), setOf("PRT-public")),
            allowed.map { it.getValue("parts").values.flatten().toSet() },
        )
    }

    @Test
    fun `the index answers in its fused order and a hit outside the scope is dropped`() = runTest {
        part("PRT-new", me, "Visa rules", "Explains H1B visa timelines", "2026-12-22T00:00:00Z", synced = false)
        part("PRT-indexed", me, "Visa expert", "visa", "2026-12-21T00:00:00Z")
        vectorHits("PRT-new", "PRT-indexed", "PRT-gone", "PRT-someone-elses")

        assertEquals(listOf("PRT-new", "PRT-indexed"), ids(PartScope.MINE, "h1b visa"))
    }

    @Test
    fun `blocked creators' parts are in no scope, listed or searched`() = runTest {
        everyScope()
        store.share("PRT-blocked", me, ShareRole.EDIT)
        part("PRT-blocked-new", blocked, "Sources draft", "Link the source.", "2026-12-23T00:00:00Z", synced = false)
        store.share("PRT-blocked-new", me, ShareRole.VIEW)
        val allowed = mutableListOf<Map<String, Map<String, List<String>>>>()
        coEvery { retrieval.search(any(), any(), any(), any(), capture(allowed)) } returns answer("PRT-blocked", "PRT-public")

        for (scope in PartScope.entries) {
            val listed = ids(scope, "")
            val found = ids(scope, "source")
            assertTrue("PRT-blocked" !in listed && "PRT-blocked-new" !in listed, "$scope lists $listed")
            assertTrue("PRT-blocked" !in found && "PRT-blocked-new" !in found, "$scope finds $found")
        }
        allowed.forEach { assertTrue(it.getValue("parts").values.flatten().none { id -> id.startsWith("PRT-blocked") }, "$it") }
    }

    @Test
    fun `nothing in scope searches nothing`() = runTest {
        everyScope()
        store.shares.remove("PRT-shared")

        assertEquals(emptyList<String>(), ids(PartScope.SHARED, "glossary"))
        coVerify(exactly = 0) { retrieval.search(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `an account without a key and a vector DB finds its parts by words, and one without a key alone is told what it adds`() = runTest {
        part("PRT-1", me, "Visa rules", "h1b visa", "2026-12-22T00:00:00Z", synced = false)
        entitlements = CustomerEntitlements()
        vectorHits("PRT-1", mode = "keyword_only")

        val found = service.searchParts(me, PartScope.MINE, "visa", 50)

        assertEquals(listOf("PRT-1"), found.parts.map { it.id })
        assertEquals("keyword_only" to null, found.mode to found.notice)

        entitlements = CustomerEntitlements(isVectorDbStoringEnabled = true)
        assertEquals("SEARCH_KEYWORD_ONLY", service.searchParts(me, PartScope.MINE, "visa", 50).notice)
        val listed = service.searchParts(me, PartScope.MINE, "", 50)
        assertEquals(null to null, listed.mode to listed.notice)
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
        coEvery { retrieval.search(me, "visa", 3 + 50, any(), any()) } returns
            answer(*(5 downTo 1).map { "PRT-$it" }.toTypedArray())

        assertEquals(listOf("PRT-5", "PRT-4", "PRT-3"), ids(PartScope.MINE, "visa", limit = 3))
        assertEquals(1, ids(PartScope.MINE, "", limit = 0).size)
    }
}
