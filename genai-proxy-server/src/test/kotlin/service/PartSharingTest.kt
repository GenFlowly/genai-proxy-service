package com.genflowly.service

import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.PartMessage
import com.genflowly.models.CustomerProfile
import com.genflowly.models.PartScope
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import com.genflowly.models.api.ContentReportResponse
import com.genflowly.models.api.CreateContentReportRequest
import com.genflowly.models.api.ReportAction
import com.genflowly.models.api.ReportReason
import com.genflowly.models.api.ReportStatus
import com.genflowly.models.api.ReportedEntityType
import com.genflowly.models.api.ResolveContentReportRequest
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.ContentReportRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PurgeRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Sharing a part is sharing an instruction: its creator and EDIT sharees
 * share, anyone takes themselves off, blocks refuse, a first share passes the
 * content rules; PUBLIC is the Library; a part can be reported and made
 * private like a shared instruction.
 */
class PartSharingTest {

    private val owner = "CU1"
    private val editor = "CU2"
    private val viewer = "CU3"
    private val stranger = "CU4"
    private val hidden = "CU5"
    private val prt = "PRT-1"

    private val parts = FakePartStore()
    private val store = FakeVersionStore(onPut = { table, item -> parts.onPut(table, item) })
    private val cache = FakeCacheVersions()
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
        coEvery { it.ensureNotBlocked(any(), any()) } returns Unit
    }
    private val resolver = mockk<SharedUsersResolver>().also {
        coEvery { it.getUsersWithSharedEntity(any()) } answers {
            parts.shares[firstArg()].orEmpty().map { (id, role) -> CustomerProfile(customerId = id, sub = "", client = "", role = role) }
        }
        coEvery { it.mayShareWith(any(), any()) } answers { secondArg<String>() != hidden }
    }
    private val service = PartService(
        parts.repo, parts.shareRepo, blocks, ContentFilter(listOf("badword")), mockk<CustomerProfileRepository>(relaxed = true),
        store.repo, cacheVersions = cache.service, sharedUsers = resolver,
    )

    init {
        parts.seed(prt, owner, "Citations", "Cite every source.")
    }

    @Test
    fun `its creator and an EDIT sharee share it, a viewer can't, and a stranger doesn't see it`() = runTest {
        service.sharePart(prt, editor, owner, ShareRole.EDIT)
        service.sharePart(prt, viewer, editor, ShareRole.VIEW)

        assertEquals(listOf(prt to ShareRole.VIEW), service.listParts(viewer, PartScope.SHARED, null, 50).parts.map { it.id to it.role })
        assertEquals(PartVisibility.SHARED, service.getPart(viewer, prt)!!.visibility)
        assertEquals(PartMessage.PART_SHARE_FORBIDDEN, assertFailsWith<ForbiddenException> { service.sharePart(prt, stranger, viewer, ShareRole.VIEW) }.serverMessage)
        assertEquals(PartMessage.PART_NOT_FOUND, assertFailsWith<NotFoundException> { service.sharePart(prt, viewer, stranger, ShareRole.VIEW) }.serverMessage)
        assertEquals(setOf(editor, viewer), service.getSharedUsers(owner, prt).map { it.customerId }.toSet())
        assertFailsWith<ForbiddenException> { service.getSharedUsers(viewer, prt) }
    }

    @Test
    fun `anyone takes themselves off, and taking someone else off needs its creator or EDIT`() = runTest {
        service.sharePart(prt, viewer, owner, ShareRole.VIEW)
        service.sharePart(prt, stranger, owner, ShareRole.VIEW)

        assertFailsWith<ForbiddenException> { service.unsharePart(prt, stranger, viewer) }
        service.unsharePart(prt, viewer, viewer)
        service.unsharePart(prt, stranger, owner)

        assertNull(service.getPart(viewer, prt))
        assertNull(service.getPart(stranger, prt))
    }

    @Test
    fun `an EDIT sharee can't publish it, grant EDIT or ask for OWNER, and nobody can grant OWNER (F-06)`() = runTest {
        parts.share(prt, editor, ShareRole.EDIT, by = owner)

        assertFailsWith<ForbiddenException> { service.sharePart(prt, "PUBLIC", editor, ShareRole.VIEW) }
        assertFailsWith<ForbiddenException> { service.sharePart(prt, viewer, editor, ShareRole.EDIT) }
        assertFailsWith<InvalidInputException> { service.sharePart(prt, viewer, editor, ShareRole.OWNER) }
        assertFailsWith<InvalidInputException> { service.sharePart(prt, viewer, owner, ShareRole.OWNER) }

        assertEquals<Map<String, ShareRole>?>(mapOf(editor to ShareRole.EDIT), parts.shares[prt])
    }

    @Test
    fun `an EDIT sharee takes off only the people they added, never the Library (F-06)`() = runTest {
        parts.share(prt, editor, ShareRole.EDIT, by = owner)
        parts.share(prt, "PUBLIC", ShareRole.VIEW, by = owner)
        parts.share(prt, stranger, ShareRole.VIEW, by = owner)
        service.sharePart(prt, viewer, editor, ShareRole.VIEW)

        assertFailsWith<ForbiddenException> { service.unsharePart(prt, "PUBLIC", editor) }
        assertFailsWith<ForbiddenException> { service.unsharePart(prt, stranger, editor) }
        service.unsharePart(prt, viewer, editor)

        assertEquals(setOf(editor, "PUBLIC", stranger), parts.shares.getValue(prt).keys)
    }

    @Test
    fun `a person the sharer may not name is refused as a block is, and no share is written (F-50)`() = runTest {
        assertFailsWith<UserBlockedException> { service.sharePart(prt, hidden, owner, ShareRole.VIEW) }
        assertTrue(hidden !in parts.shares[prt].orEmpty())
        parts.share(prt, hidden, ShareRole.VIEW, by = owner)
        service.sharePart(prt, hidden, owner, ShareRole.EDIT)
        assertEquals(ShareRole.EDIT, parts.shares.getValue(prt)[hidden])
    }

    @Test
    fun `the Library share is VIEW only, the creator's included, and one stored as EDIT reads as VIEW (F-06 follow-up)`() = runTest {
        assertFailsWith<ForbiddenException> { service.sharePart(prt, "PUBLIC", owner, ShareRole.EDIT) }
        assertTrue("PUBLIC" !in parts.shares[prt].orEmpty())
        parts.share(prt, "PUBLIC", ShareRole.EDIT, by = owner)
        assertEquals(ShareRole.VIEW, service.getPart(stranger, prt)!!.role)
        for (scope in listOf(PartScope.LIBRARY, PartScope.ALL)) {
            assertEquals(listOf(ShareRole.VIEW), service.listParts(stranger, scope, null, 50).parts.map { it.role }, scope.name)
        }
    }

    @Test
    fun `only its creator sees a part's creator id (F-10 follow-up)`() = runTest {
        service.sharePart(prt, viewer, owner, ShareRole.VIEW)
        service.sharePart(prt, "PUBLIC", owner, ShareRole.VIEW)

        assertEquals(owner, service.getPart(owner, prt)!!.creatorId)
        assertEquals("", service.getPart(viewer, prt)!!.creatorId)
        assertEquals("", service.getPart(stranger, prt)!!.creatorId)
        assertTrue(service.listParts(stranger, PartScope.LIBRARY, null, 50).parts.all { it.creatorId.isEmpty() })
    }

    @Test
    fun `a share with PUBLIC publishes it to the Library, and unpublishing takes it out`() = runTest {
        service.sharePart(prt, "PUBLIC", owner, ShareRole.VIEW)

        val library = service.listParts(stranger, PartScope.LIBRARY, null, 50).parts
        assertEquals(listOf(prt to PartVisibility.PUBLIC), library.map { it.id to it.visibility })
        assertEquals(ShareRole.VIEW, service.getPart(stranger, prt)!!.role)
        assertEquals(1L, cache.system(Resource.PARTS))

        service.unsharePart(prt, "PUBLIC", owner)

        assertTrue(service.listParts(stranger, PartScope.LIBRARY, null, 50).parts.isEmpty())
        assertNull(service.getPart(stranger, prt))
    }

    @Test
    fun `a blocked creator's parts are hidden from the Library and from all`() = runTest {
        service.sharePart(prt, "PUBLIC", owner, ShareRole.VIEW)
        coEvery { blocks.relatedCustomerIds(stranger) } returns setOf(owner)
        coEvery { blocks.isBlockedEitherWay(stranger, owner) } returns true

        assertTrue(service.listParts(stranger, PartScope.LIBRARY, null, 50).parts.isEmpty())
        assertTrue(service.listParts(stranger, PartScope.ALL, null, 50).parts.isEmpty())
        assertNull(service.getPart(stranger, prt))
    }

    @Test
    fun `a block either way refuses a share`() = runTest {
        coEvery { blocks.ensureNotBlocked(owner, stranger) } throws UserBlockedException()

        assertFailsWith<UserBlockedException> { service.sharePart(prt, stranger, owner, ShareRole.VIEW) }
        assertTrue(parts.shares[prt].orEmpty().isEmpty())
    }

    @Test
    fun `a first share, publishing included, must pass the content rules, and a repeat share isn't checked again`() = runTest {
        parts.seed("PRT-bad", owner, "Bad", "a badword here")

        assertFailsWith<ContentBlockedException> { service.sharePart("PRT-bad", viewer, owner, ShareRole.VIEW) }
        assertFailsWith<ContentBlockedException> { service.sharePart("PRT-bad", "PUBLIC", owner, ShareRole.VIEW) }
        parts.share("PRT-bad", viewer, ShareRole.VIEW)
        service.sharePart("PRT-bad", viewer, owner, ShareRole.EDIT)

        assertEquals(ShareRole.EDIT, parts.shares.getValue("PRT-bad")[viewer])
        assertTrue("PUBLIC" !in parts.shares.getValue("PRT-bad"))
    }

    @Test
    fun `a share and an unshare bump the sharee's parts and instructions versions`() = runTest {
        service.sharePart(prt, viewer, owner, ShareRole.VIEW)
        service.unsharePart(prt, viewer, owner)

        assertEquals(2L to 2L, cache.of(viewer, Resource.INSTRUCTIONS) to cache.of(owner, Resource.PARTS))
        assertTrue(cache.of(viewer, Resource.PARTS) >= 2)
    }

    @Test
    fun `leaving a part bumps its creator and the leaver only when it was shared with them`() = runTest {
        parts.seed("PRT-library", owner, "Tone", "Be kind.")
        parts.share("PRT-library", "PUBLIC")
        parts.share(prt, viewer)

        listOf(prt, "PRT-library", "PRT-nowhere").forEach { service.unsharePart(it, stranger, stranger) }
        assertEquals(emptyMap(), cache.counters)

        service.unsharePart(prt, viewer, viewer)
        assertEquals(1L to 1L, cache.of(owner, Resource.PARTS) to cache.of(viewer, Resource.INSTRUCTIONS))
        assertTrue(cache.of(viewer, Resource.PARTS) >= 1)
    }

    @Test
    fun `a part shared with someone can be reported, and made private like a shared instruction`() = runTest {
        service.sharePart(prt, viewer, owner, ShareRole.VIEW)
        val reports = mockk<ContentReportRepository>(relaxed = true)
        val purge = mockk<PurgeRepository>(relaxed = true)
        val moderation = ContentReportService(
            reports, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
            mockk(relaxed = true), purge, parts.shareRepo, mockk(relaxed = true), cache.service, parts = service,
        )
        val saved = slot<ContentReportResponse>()
        coEvery { reports.createIfAbsent(capture(saved), any()) } returns true
        val request = CreateContentReportRequest(ReportedEntityType.PART, prt, reason = ReportReason.HARASSMENT)

        assertTrue(moderation.createReport(viewer, request))
        assertEquals(Triple(owner, "Citations", "Cite every source."), saved.captured.let { Triple(it.ownerCustomerId, it.title, it.contentSnapshot) })
        assertTrue(moderation.ownerOfSharedItem(viewer, ReportedEntityType.PART, prt).canRemove)
        assertFailsWith<ReportNotAllowedException> { moderation.createReport(owner, request) }
        assertFailsWith<ReportNotAllowedException> { moderation.createReport(stranger, request) }

        coEvery { reports.get(prt, viewer) } returns saved.captured.copy(status = ReportStatus.OPEN)
        coEvery { reports.reporterIdsFor(prt) } returns listOf(viewer)
        moderation.resolveReport("ADMIN", prt, viewer, ResolveContentReportRequest(ReportAction.MAKE_PRIVATE))

        coVerify { purge.deleteEntityShares(prt) }
    }
}
