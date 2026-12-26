package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.models.PartScope
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PartFollower
import com.genflowly.repository.PartFollowerRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Parts in the versioning system, on the pattern of instructions: v1 on
 * create, drafts per editor that commit as the next row, the share table's
 * roles, the lists, and deletion by the creator only.
 */
class PartVersionsTest {

    private val owner = "CU1"
    private val editor = "CU2"
    private val viewer = "CU3"
    private val stranger = "CU4"
    private val prt = "PRT-1"

    private val parts = FakePartStore()
    private val store = FakeVersionStore(onPut = { table, item -> parts.onPut(table, item) })
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also {
        coEvery { it.getCustomerProfileByCustomerId(owner) } returns mapOf(DynamoDBConstants.USERNAME_KEY to AttributeValue.builder().s("maria").build())
    }
    private val followers = mockk<PartFollowerRepository>().also {
        coEvery { it.followersOf(any()) } returns emptyList()
        coEvery { it.deleteForPart(any()) } returns 0
    }
    private val instructionNames = mapOf("INS-mine" to ("Mine" to true), "INS-theirs" to ("Theirs" to false))
    private val frozen = mutableListOf<Pair<String, String>>()
    private val users = object : PartUsers {
        override suspend fun of(customerId: String, instructionId: String) = instructionNames[instructionId]
        override suspend fun freeze(customerId: String, instructionId: String, partId: String) {
            frozen += instructionId to partId
        }
    }
    private val purge = mockk<com.genflowly.repository.PurgeRepository>(relaxed = true)
    private val service = PartService(
        parts.repo, parts.shareRepo, blocks, ContentFilter(listOf("badword")), profiles, store.repo,
        followers = followers, users = users, purge = purge,
    )
    private val versioning = VersioningService(store.repo, null, listOf(PartVersionAdapter(service)))

    private fun draft(text: String, name: String = "Citations") = PartSnapshot(name, text).toJson()

    private fun seedShared(vararg texts: String) {
        parts.seed(prt, owner, "Citations", *texts)
        parts.share(prt, editor, ShareRole.EDIT)
        parts.share(prt, viewer, ShareRole.VIEW)
    }

    @Test
    fun `a new part gets a PRT id the server mints, v1 and its CREATED version`() = runTest {
        val created = service.createPart(owner, "  Citations ", "Cite every claim.", fromInstructionId = "INS-9")
        val second = service.createPart(owner, "Citations", "Cite every claim.")

        assertTrue(Regex("PRT-[0-9a-f-]{36}").matches(created.id), created.id)
        assertNotEquals(created.id, second.id)
        assertEquals(listOf(1, 1), listOf(created.version, second.version))
        assertEquals("Citations", parts.rows.getValue(created.id to 1).name)
        val v1 = store.versionsOf(VersionedType.PART, created.id).single()
        assertEquals("CREATED" to mapOf("fromInstruction" to "INS-9"), v1.reason to v1.details)
        assertEquals(Triple(ShareRole.OWNER, PartVisibility.PRIVATE, "maria"), Triple(created.role, created.visibility, created.creatorName))
    }

    @Test
    fun `a part needs a name of at most 200 characters and some text`() = runTest {
        assertEquals(PartMessage.PART_TEXT_BLANK, assertFailsWith<InvalidInputException> { service.createPart(owner, "Name", "  \n") }.serverMessage)
        assertEquals(PartMessage.PART_NAME_BLANK, assertFailsWith<InvalidInputException> { service.createPart(owner, " ", "text") }.serverMessage)
        val long = assertFailsWith<InvalidInputException> { service.createPart(owner, "n".repeat(201), "text") }
        assertEquals(PartMessage.PART_NAME_TOO_LONG to mapOf("max" to "200"), long.serverMessage to long.params)
        assertTrue(parts.rows.isEmpty())
    }

    @Test
    fun `existing rows keep their numbers when the history starts`() = runTest {
        parts.seed(prt, owner, "Citations", "one", "two")

        val history = versioning.history(owner, VersionedType.PART, prt, null, 10)

        assertEquals(listOf(2 to "BASELINE", 1 to "BASELINE"), history.versions.map { it.version to it.reason })
        assertEquals("Citations\n\none", versioning.version(owner, VersionedType.PART, prt, 1).text)
    }

    @Test
    fun `a draft commits as the next row, and both versions stay readable`() = runTest {
        val created = service.createPart(owner, "Citations", "one")
        val saved = versioning.saveDraft(owner, VersionedType.PART, created.id, SaveDraftRequest(1, null, draft("two")))

        val committed = versioning.commit(owner, VersionedType.PART, created.id, CommitRequest(saved.draft!!.rev, "Shorter"))

        assertEquals(2, committed.version)
        assertEquals("two", service.getPart(owner, created.id)!!.text)
        assertEquals("one", service.getPartVersion(owner, created.id, 1)!!.text)
        val history = versioning.history(owner, VersionedType.PART, created.id, null, 10).versions
        assertEquals(listOf(2 to "COMMITTED", 1 to "CREATED"), history.map { it.version to it.reason })
        assertEquals("Shorter", history.first().message)
    }

    @Test
    fun `each editor keeps a draft, and one from before the latest commit is refused`() = runTest {
        seedShared("one")
        val mine = versioning.saveDraft(owner, VersionedType.PART, prt, SaveDraftRequest(1, null, draft("owner's")))
        val theirs = versioning.saveDraft(editor, VersionedType.PART, prt, SaveDraftRequest(1, null, draft("editor's")))
        versioning.commit(editor, VersionedType.PART, prt, CommitRequest(theirs.draft!!.rev))

        val e = assertFailsWith<ConflictException> { versioning.commit(owner, VersionedType.PART, prt, CommitRequest(mine.draft!!.rev)) }

        assertEquals(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, e.serverMessage)
        assertEquals(owner to "editor's", parts.rows.getValue(prt to 2).let { it.creator to it.text })
    }

    @Test
    fun `a viewer reads it but can't draft, and a stranger can't see it`() = runTest {
        seedShared("one")

        assertEquals(ShareRole.VIEW, service.getPart(viewer, prt)!!.role)
        assertEquals(PartVisibility.SHARED, service.getPart(viewer, prt)!!.visibility)
        assertFailsWith<ForbiddenException> { versioning.saveDraft(viewer, VersionedType.PART, prt, SaveDraftRequest(1, null, draft("mine"))) }
        assertNull(service.getPart(stranger, prt))
        assertNull(service.getPartVersion(stranger, prt, 1))
        assertFailsWith<NotFoundException> { versioning.history(stranger, VersionedType.PART, prt, null, 10) }
    }

    @Test
    fun `blank text and an over-long name can't be committed`() = runTest {
        parts.seed(prt, owner, "Citations", "one")
        val blank = versioning.saveDraft(owner, VersionedType.PART, prt, SaveDraftRequest(1, null, draft("  ")))
        assertEquals(PartMessage.PART_TEXT_BLANK, assertFailsWith<InvalidInputException> {
            versioning.commit(owner, VersionedType.PART, prt, CommitRequest(blank.draft!!.rev))
        }.serverMessage)

        assertEquals(PartMessage.PART_NAME_TOO_LONG, assertFailsWith<InvalidInputException> {
            versioning.saveDraft(owner, VersionedType.PART, prt, SaveDraftRequest(1, blank.draft!!.rev, draft("ok", "n".repeat(201))))
        }.serverMessage)
    }

    @Test
    fun `a shared part's commit must pass the content rules`() = runTest {
        seedShared("one")
        val saved = versioning.saveDraft(owner, VersionedType.PART, prt, SaveDraftRequest(1, null, draft("a badword here")))

        assertFailsWith<ContentBlockedException> { versioning.commit(owner, VersionedType.PART, prt, CommitRequest(saved.draft!!.rev)) }
        assertNull(parts.rows[prt to 2])
    }

    @Test
    fun `the lists answer the latest of each part by scope, without blocked creators`() = runTest {
        parts.seed("PRT-mine", owner, "Mine", "a", "b")
        parts.seed("PRT-shared", editor, "Shared", "s")
        parts.share("PRT-shared", owner, ShareRole.EDIT)
        parts.seed("PRT-public", viewer, "Public", "p")
        parts.share("PRT-public", "PUBLIC")
        parts.seed("PRT-blocked", stranger, "Blocked", "x")
        parts.share("PRT-blocked", "PUBLIC")
        coEvery { blocks.relatedCustomerIds(owner) } returns setOf(stranger)

        suspend fun list(scope: PartScope) = service.listParts(owner, scope, null, 50).parts.map { Triple(it.id, it.version, it.role) }

        assertEquals(listOf(Triple("PRT-mine", 2, ShareRole.OWNER)), list(PartScope.MINE))
        assertEquals(listOf(Triple("PRT-shared", 1, ShareRole.EDIT)), list(PartScope.SHARED))
        assertEquals(listOf(Triple("PRT-public", 1, ShareRole.VIEW)), list(PartScope.LIBRARY))
        assertEquals(setOf("PRT-mine", "PRT-shared", "PRT-public"), list(PartScope.ALL).map { it.first }.toSet())
        assertEquals(PartVisibility.PUBLIC, service.listParts(owner, PartScope.LIBRARY, null, 50).parts.single().visibility)
    }

    @Test
    fun `a list pages with its cursor`() = runTest {
        (1..3).forEach { parts.seed("PRT-$it", owner, "P$it", "text") }

        val first = service.listParts(owner, PartScope.MINE, null, 2)
        val second = service.listParts(owner, PartScope.MINE, first.nextCursor, 2)

        assertEquals(2, first.parts.size)
        assertEquals("2", first.nextCursor)
        assertEquals(1, second.parts.size)
        assertNull(second.nextCursor)
        assertEquals(setOf("PRT-1", "PRT-2", "PRT-3"), (first.parts + second.parts).map { it.id }.toSet())
        assertFailsWith<InvalidInputException> { service.listParts(owner, PartScope.MINE, "nope", 2) }
    }

    @Test
    fun `its creator deletes every version, draft, share and followers row of it`() = runTest {
        seedShared("one", "two")
        versioning.saveDraft(editor, VersionedType.PART, prt, SaveDraftRequest(2, null, draft("draft")))

        service.deletePart(owner, prt)

        assertTrue(parts.rows.isEmpty())
        assertTrue(store.versionsOf(VersionedType.PART, prt).isEmpty())
        assertTrue(store.drafts.isEmpty())
        assertTrue(parts.shares[prt].orEmpty().isEmpty())
        coVerify { followers.deleteForPart(prt) }
        coVerify(exactly = 1) { purge.scrubReportsOn(prt) }
    }

    @Test
    fun `a refused delete leaves the reports on the part as they are (F-24)`() = runTest {
        seedShared("one")
        assertFailsWith<ForbiddenException> { service.deletePart(editor, prt) }
        parts.seed("PRT-used", owner, "Used", "one")
        coEvery { followers.followersOf("PRT-used") } returns listOf(PartFollower("PRT-used", "INS-theirs", "latest"))
        assertFailsWith<ConflictException> { service.deletePart(owner, "PRT-used", freezeOwn = true) }
        coVerify(exactly = 0) { purge.scrubReportsOn(any()) }
    }

    @Test
    fun `nobody else may delete it`() = runTest {
        seedShared("one")

        assertEquals(PartMessage.PART_DELETE_FORBIDDEN, assertFailsWith<ForbiddenException> { service.deletePart(editor, prt) }.serverMessage)
        assertFailsWith<NotFoundException> { service.deletePart(stranger, prt) }
        assertEquals(1, parts.rows.size)
    }

    @Test
    fun `a part instructions its creator can't edit use is refused with PART_IN_USE naming the ones they can see`() = runTest {
        parts.seed(prt, owner, "Citations", "one")
        coEvery { followers.followersOf(prt) } returns listOf(
            PartFollower(prt, "INS-mine", "latest"),
            PartFollower(prt, "INS-theirs", "latest"),
            PartFollower(prt, "INS-hidden", "pinned", pinnedVersion = 1),
        )

        val e = assertFailsWith<ConflictException> { service.deletePart(owner, prt, freezeOwn = true) }

        assertEquals(PartMessage.PART_IN_USE, e.serverMessage)
        assertEquals(mapOf("names" to "Theirs", "count" to "3", "blocking" to "2"), e.params)
        assertEquals(1, parts.rows.size)
        assertTrue(frozen.isEmpty())
    }

    @Test
    fun `a part only its creator's instructions use asks first, then freezes their boxes and goes`() = runTest {
        parts.seed(prt, owner, "Citations", "one")
        coEvery { followers.followersOf(prt) } returns listOf(PartFollower(prt, "INS-mine", "latest"))

        val ask = assertFailsWith<ConflictException> { service.deletePart(owner, prt) }
        assertEquals(mapOf("names" to "Mine", "count" to "1", "blocking" to "0"), ask.params)

        service.deletePart(owner, prt, freezeOwn = true)

        assertEquals(listOf("INS-mine" to prt), frozen)
        assertTrue(parts.rows.isEmpty())
    }

    @Test
    fun `a new part is its author's draft alone until its first commit makes v1`() = runTest {
        val id = service.newId()
        versioning.startDraft(owner, VersionedType.PART, id, draft("Cite every claim.", name = "Citations"))

        assertEquals(0, versioning.history(owner, VersionedType.PART, id, null, 10).publishedVersion)
        assertFailsWith<NotFoundException> { versioning.draft(stranger, VersionedType.PART, id) }
        assertNull(service.getPart(owner, id))
        val listed = service.listParts(owner, PartScope.MINE, null, 50).parts.single()
        assertEquals(Triple(id, 0, 0), Triple(listed.id, listed.version, listed.draft!!.baseVersion))
        assertTrue(service.listParts(owner, PartScope.LIBRARY, null, 50).parts.isEmpty())

        val rev = versioning.draft(owner, VersionedType.PART, id).draft!!.rev
        assertEquals(1, versioning.commit(owner, VersionedType.PART, id, CommitRequest(rev)).version)

        assertEquals(owner to "Cite every claim.", parts.rows.getValue(id to 1).let { it.creator to it.text })
        assertEquals(listOf("CREATED"), store.versionsOf(VersionedType.PART, id).map { it.reason })
        assertNull(service.listParts(owner, PartScope.MINE, null, 50).parts.single().draft)
    }

    @Test
    fun `a new part's first commit needs a name, and discarding its draft deletes it`() = runTest {
        val id = service.newId()
        val started = versioning.startDraft(owner, VersionedType.PART, id, draft("Cite every claim.", name = ""))

        assertEquals(PartMessage.PART_NAME_BLANK, assertFailsWith<InvalidInputException> {
            versioning.commit(owner, VersionedType.PART, id, CommitRequest(started.draft!!.rev))
        }.serverMessage)
        versioning.discardDraft(owner, VersionedType.PART, id, started.draft!!.rev)

        assertFailsWith<NotFoundException> { versioning.history(owner, VersionedType.PART, id, null, 10) }
        assertTrue(service.listParts(owner, PartScope.MINE, null, 50).parts.isEmpty())
    }
}
