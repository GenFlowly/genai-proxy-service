package com.genflowly.service

import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.di.AppScope
import com.genflowly.messages.ConflictException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.models.CustomerProfile
import com.genflowly.models.Instruction
import com.genflowly.models.InstructionBlock
import com.genflowly.models.PartBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.coVerifyOrder
import io.mockk.mockk
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.test.runTest
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A part's commit re-rendered into the instructions that follow it: the
 * followers index each instruction version keeps, the system commits
 * (PART_UPDATED, the part's committer as author), pinned instructions left
 * alone, marks that heal on the next read, the draft rebase rule, and
 * PART_REMOVED when the part is deleted.
 */
class PartRenderCascadeTest {

    private val author = "CU1"
    private val other = "CU2"
    private val prt = "PRT-cite"

    /** Instructions rows by (id, version). */
    private val rows = sortedMapOf<Pair<String, Int>, Instruction>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })
    private val parts = FakePartStore()
    private val followers = FakeFollowers()
    private val builder = InstructionRepository(mockk(relaxed = true), mockk(relaxed = true))
    private val store = FakeVersionStore(
        onPut = { table, item ->
            if (!parts.onPut(table, item) && table == INSTRUCTION_TABLE) builder.itemToInstruction(item)!!.let { rows[it.id to it.version!!] = it }
        },
        onUpdate = followers::onUpdate,
        onDelete = followers::onDelete,
    )
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any(), any()) } answers {
            rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second }
        }
        coEvery { repo.getInstruction(any(), any(), any()) } answers { rows[firstArg<String>() to secondArg<Int>()] }
        coEvery { repo.listInstructionVersions(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
        repo.answersFrom { rows.values }
        coEvery { repo.instructionPut(any()) } answers { builder.instructionPut(firstArg()) }
        coEvery { repo.deleteInstruction(any()) } answers { rows.keys.removeAll { it.first == firstArg<String>() } }
    }

    /** Instruction shares: who each instruction is shared with, and how. */
    private val instructionShares = mutableMapOf<String, List<Pair<String, ShareRole>>>()
    private val resolver = mockk<SharedUsersResolver>().also {
        it.answersRoles { id -> instructionShares[id].orEmpty() }
        coEvery { it.getUsersWithSharedEntity(any()) } answers {
            instructionShares[firstArg()].orEmpty().map { (id, role) -> CustomerProfile(customerId = id, sub = "", client = "", role = role) }
        }
        coEvery { it.mayShareWith(any(), any()) } returns true
    }
    private val instructionShareRepo = mockk<ShareRepository>(relaxed = true).also {
        coEvery { it.getSharesForEntity(any()) } answers { instructionShares[firstArg()].orEmpty() }
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private val executor = mockk<GenerationAgentExecutor>(relaxed = true)
    private val encoding = mockk<EncodingServerClient>(relaxed = true)
    private val scope = AppScope()
    private val cache = FakeCacheVersions()
    private lateinit var cascade: PartRenderCascade
    private val filter = ContentFilter(listOf("badword"))
    private val partService = PartService(
        parts.repo, parts.shareRepo, blocks, filter, mockk<CustomerProfileRepository>(relaxed = true), store.repo,
        followers = followers.repo,
        users = object : PartUsers {
            override suspend fun of(customerId: String, instructionId: String) =
                service.latestFor(customerId, instructionId)?.let { (row, role) -> row.name to role.canEdit }

            override suspend fun freeze(customerId: String, instructionId: String, partId: String) =
                cascade.freeze(customerId, instructionId, partId)
        },
    )
    private val service: InstructionService = InstructionService(
        instructionRepo, instructionShareRepo, mockk(relaxed = true), resolver, mockk(relaxed = true),
        executor, encoding, mockk(relaxed = true), scope,
        entitlementServiceWith(), blocks, filter, store.repo, parts = partService, followers = followers.repo,
        healer = RenderHealer { cascade.heal(it) }, cacheVersions = cache.service,
    )
    private val versioning = VersioningService(
        store.repo, null, listOf(InstructionVersionAdapter(service), PartVersionAdapter(partService, cascade = { cascade })),
    )

    init {
        cascade = PartRenderCascade(followers.repo, service, versioning)
        parts.seed(prt, author, "Citations", "Cite sources.")
        parts.share(prt, other, ShareRole.VIEW)
    }

    private suspend fun create(owner: String, name: String, vararg content: InstructionBlock): String =
        service.createInstruction(owner, name, "", null, blocks = content.toList()).id

    private suspend fun commitPart(text: String): Int {
        val rev = versioning.draft(author, VersionedType.PART, prt).draft?.rev
        val base = versioning.draft(author, VersionedType.PART, prt).publishedVersion
        val saved = versioning.saveDraft(author, VersionedType.PART, prt, SaveDraftRequest(base, rev, PartSnapshot("Citations", text).toJson()))
        return versioning.commit(author, VersionedType.PART, prt, CommitRequest(saved.draft!!.rev)).version
    }

    private fun latest(id: String) = rows.filterKeys { it.first == id }.values.maxBy { it.version!! }

    private suspend fun backgroundWorkDone() = scope.coroutineContext[Job]!!.children.toList().joinAll()

    @Test
    fun `a part's commit re-renders the instructions that follow it, and leaves pinned ones alone`() = runTest {
        val mine = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        val theirs = create(other, "Theirs", PartBlock(prt), TextBlock("Then answer."))
        val pinned = create(author, "Pinned", TextBlock("Old."), PartBlock(prt, 1))

        assertEquals(2, commitPart("Cite every source."))

        assertEquals("Be brief.\n\nCite every source.", latest(mine).instructions)
        assertEquals(2, latest(mine).version)
        assertEquals(other to "Cite every source.\n\nThen answer.", latest(theirs).let { it.creator to it.instructions })
        assertEquals(1, latest(pinned).version)
        val automatic = store.versionsOf(VersionedType.INSTRUCTION, theirs).last()
        assertEquals("PART_UPDATED" to author, automatic.reason to automatic.authorId)
        assertEquals(mapOf("partId" to prt, "from" to "1", "to" to "2", "by" to author), automatic.details)
        assertEquals(other, automatic.ownerId)
        assertTrue(followers.rows.values.all { it.pendingRender == null })
    }

    @Test
    fun `an unshared follower keeps the text it had and reads unavailable, and a re-share with the part's next commit renders it again`() = runTest {
        val theirs = create(other, "Theirs", PartBlock(prt))
        parts.shares.getValue(prt).remove(other)

        commitPart("Cite every source.")

        assertEquals(1 to "Cite sources.", latest(theirs).let { it.version to it.instructions })
        val box = service.getInstructionVersion(other, theirs, 1, withParts = true)!!.parts.single()
        assertEquals(Triple(true, "Cite sources.", null), Triple(box.unavailable, box.text, box.latestVersion))
        assertNull(followers.of(prt, theirs)!!.pendingRender)

        parts.share(prt, other, ShareRole.VIEW)
        commitPart("Cite every claim.")

        assertEquals("Cite every claim.", latest(theirs).instructions)
        assertFalse(service.getInstructionVersion(other, theirs, latest(theirs).version!!, withParts = true)!!.parts.single().unavailable)
    }

    @Test
    fun `an instruction that placed the part from the Library gets its next commit, and keeps its text once the part leaves the Library`() = runTest {
        val stranger = "CU3"
        partService.sharePart(prt, "PUBLIC", author, ShareRole.VIEW)
        val theirs = create(stranger, "From the Library", TextBlock("Be brief."), PartBlock(prt))

        commitPart("Cite every source.")

        assertEquals(stranger to "Be brief.\n\nCite every source.", latest(theirs).let { it.creator to it.instructions })
        val automatic = store.versionsOf(VersionedType.INSTRUCTION, theirs).last()
        assertEquals("PART_UPDATED" to stranger, automatic.reason to automatic.ownerId)

        partService.unsharePart(prt, "PUBLIC", author)
        commitPart("Cite every claim.")

        assertEquals(2 to "Be brief.\n\nCite every source.", latest(theirs).let { it.version to it.instructions })
        val box = service.getInstructionVersion(stranger, theirs, 2, withParts = true)!!.parts.single()
        assertEquals(true to "Cite every source.", box.unavailable to box.text)
    }

    @Test
    fun `every re-render bumps the instructions version of the follower's owner`() = runTest {
        create(other, "Theirs", PartBlock(prt))
        val before = cache.of(other, com.genflowly.repository.CacheVersionRepository.Resource.INSTRUCTIONS)

        commitPart("Cite every source.")

        assertEquals(before + 1, cache.of(other, com.genflowly.repository.CacheVersionRepository.Resource.INSTRUCTIONS))
    }

    @Test
    fun `a re-render neither indexes for search nor generates a persona`() = runTest {
        create(author, "Mine", PartBlock(prt))

        commitPart("Cite every source.")
        backgroundWorkDone()

        coVerify(exactly = 0) { executor.executeWithCustomerFailover<Any>(any(), any(), any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { encoding.encodeInstruction(any(), any()) }
        coVerify(exactly = 0) { instructionRepo.updatePersona(any(), any(), any()) }
    }

    @Test
    fun `the index follows each version, keeping when a placement was made, dropping a removed part, recording a pin`() = runTest {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        val made = followers.of(prt, id)!!
        assertEquals("latest", made.mode)

        versioning.commitSnapshot(author, VersionedType.INSTRUCTION, id,
            InstructionSnapshot("Mine", blocks = listOf(TextBlock("Be brief."), PartBlock(prt, 1))).toJson(), com.genflowly.models.VersionReason.COMMITTED)
        assertEquals(Triple("pinned", 1, made.createdAt), followers.of(prt, id)!!.let { Triple(it.mode, it.pinnedVersion, it.createdAt) })

        versioning.commitSnapshot(author, VersionedType.INSTRUCTION, id,
            InstructionSnapshot("Mine", blocks = listOf(TextBlock("Be brief."))).toJson(), com.genflowly.models.VersionReason.COMMITTED)
        assertNull(followers.of(prt, id))

        versioning.commitSnapshot(author, VersionedType.INSTRUCTION, id,
            InstructionSnapshot("Mine", blocks = listOf(PartBlock(prt))).toJson(), com.genflowly.models.VersionReason.COMMITTED)
        service.deleteInstruction(author, id)
        assertTrue(followers.rows.isEmpty())
    }

    @Test
    fun `a follower whose re-render fails keeps its mark, and its next latest read finishes it`() = runTest {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        store.refuseCommits = { it == "INSTRUCTION#$id" }

        commitPart("Cite every source.")

        assertEquals(1, latest(id).version)
        assertEquals(2 to author, followers.of(prt, id)!!.let { it.pendingRender to it.pendingBy })
        store.refuseCommits = { false }

        val (read, _) = service.latestFor(author, id)!!

        assertEquals(2 to "Be brief.\n\nCite every source.", read.version to read.instructions)
        assertEquals("PART_UPDATED", store.versionsOf(VersionedType.INSTRUCTION, id).last().reason)
        assertNull(followers.of(prt, id)!!.pendingRender)
    }

    /** Runs [change] once, after the [n]th read of instruction [id] from now. */
    private fun afterReading(id: String, n: Int, change: suspend () -> Unit) {
        var reads = 0
        coEvery { instructionRepo.getInstruction(id, any(), any()) } coAnswers { rows[id to secondArg<Int>()].also { if (++reads == n) change() } }
    }

    private suspend fun save(id: String, vararg content: InstructionBlock) = versioning.commitSnapshot(
        author, VersionedType.INSTRUCTION, id, InstructionSnapshot("Mine", blocks = content.toList()).toJson(), com.genflowly.models.VersionReason.COMMITTED,
    )

    @Test
    fun `a box taken out while its part is re-rendered stays out`() = runTest {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        var saved = 0
        afterReading(id, 1) { saved = save(id, TextBlock("Be very brief.")) }

        commitPart("Cite every source.")

        assertEquals(saved to listOf(TextBlock("Be very brief.")), latest(id).let { it.version to it.content })
        assertNull(followers.of(prt, id)?.pendingRender)
    }

    @Test
    fun `a change saved while a part is deleted keeps its place, with the part's text in it`() = runTest {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        afterReading(id, 2) { save(id, TextBlock("Be very brief."), PartBlock(prt)) }

        partService.deletePart(author, prt, freezeOwn = true)

        assertEquals(3 to "Be very brief.\n\nCite sources.", latest(id).let { it.version to it.instructions })
        assertTrue(latest(id).content.all { it is TextBlock })
    }

    @Test
    fun `a part goes although its instruction changes seven times meanwhile, and stays when it never rests (UA-848)`() = runTest {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        var tries = 0
        store.refuseCommits = { it == "INSTRUCTION#$id" && ++tries > 0 }

        val refused = assertFailsWith<ConflictException> { partService.deletePart(author, prt, freezeOwn = true) }

        assertEquals(VersionMessage.VERSION_DRAFT_CHANGED to 8, refused.serverMessage to tries)
        assertEquals("Cite sources.", parts.latestOf(prt)?.text)
        assertEquals(1, latest(id).version)

        tries = 0
        store.refuseCommits = { it == "INSTRUCTION#$id" && ++tries < 8 }
        partService.deletePart(author, prt, freezeOwn = true)

        assertTrue(parts.rows.isEmpty())
        assertEquals(2 to "Be brief.\n\nCite sources.", latest(id).let { it.version to it.instructions })
    }

    @Test
    fun `an instruction deleted while its part is deleted doesn't keep the part (UA-848)`() = runTest {
        for (read in 1..3) {
            parts.seed(prt, author, "Citations", "Cite sources.")
            val gone = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
            val stays = create(author, "Other", PartBlock(prt))
            var deleted = false
            afterReading(gone, read) { service.deleteInstruction(author, gone); deleted = true }

            partService.deletePart(author, prt, freezeOwn = true)

            assertTrue(deleted, "after read $read")
            assertTrue(parts.rows.isEmpty(), "after read $read")
            assertTrue(rows.keys.none { it.first == gone }, "after read $read")
            assertEquals(listOf<InstructionBlock>(TextBlock("Cite sources.")), latest(stays).content)
        }
    }

    /** A follower whose re-render failed, still marked for the part's v2, and when it was marked. */
    private suspend fun leftMarked(): Pair<String, Instant> {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        store.refuseCommits = { it == "INSTRUCTION#$id" }
        commitPart("Cite every source.")
        store.refuseCommits = { false }
        return id to Instant.parse(followers.of(prt, id)!!.pendingAt!!)
    }

    @Test
    fun `a sweep finishes a mark left more than a minute ago, and leaves a fresh one`() = runTest {
        val (id, markedAt) = leftMarked()

        assertEquals(0, cascade.sweep(markedAt.plusSeconds(10)))
        assertEquals(1, latest(id).version)
        assertEquals(1, cascade.sweep(markedAt.plusSeconds(120)))

        assertEquals(2 to "Be brief.\n\nCite every source.", latest(id).let { it.version to it.instructions })
        assertEquals("PART_UPDATED" to author, store.versionsOf(VersionedType.INSTRUCTION, id).last().let { it.reason to it.authorId })
        assertNull(followers.of(prt, id)!!.pendingRender)
    }

    @Test
    fun `two sweeps that read the same mark make one version`() = runTest {
        val (id, markedAt) = leftMarked()
        val later = markedAt.plusSeconds(120)
        val due = followers.repo.pendingBefore(later.minusSeconds(60).toString(), 50)
        coEvery { followers.repo.pendingBefore(any(), any()) } returns due

        assertEquals(1 to 0, cascade.sweep(later) to cascade.sweep(later))
        assertEquals(2, latest(id).version)
        assertEquals(2, store.versionsOf(VersionedType.INSTRUCTION, id).size)
    }

    @Test
    fun `a sweep leaves a re-render the content filter refused`() = runTest {
        val shared = create(author, "Shared", PartBlock(prt))
        instructionShares[shared] = listOf("CU9" to ShareRole.VIEW)
        parts.shares.remove(prt)
        commitPart("A badword here.")

        assertEquals(0, cascade.sweep(Instant.now().plusSeconds(600)))
        assertEquals(1, latest(shared).version)
        assertEquals("CONTENT_BLOCKED", followers.of(prt, shared)!!.failedCode)
    }

    @Test
    fun `a re-render the content filter refuses keeps its mark with the code, and the next clean commit clears it`() = runTest {
        val shared = create(author, "Shared", PartBlock(prt))
        val private = create(author, "Private", PartBlock(prt))
        instructionShares[shared] = listOf("CU9" to ShareRole.VIEW)
        parts.shares.remove(prt)

        commitPart("A badword here.")

        assertEquals(1, latest(shared).version)
        assertEquals(2 to "CONTENT_BLOCKED", followers.of(prt, shared)!!.let { it.pendingRender to it.failedCode })
        assertEquals("A badword here.", latest(private).instructions)
        assertEquals(1, service.latestFor(author, shared)!!.first.version)

        commitPart("All clean.")

        assertEquals("All clean.", latest(shared).instructions)
        assertEquals(null to null, followers.of(prt, shared)!!.let { it.pendingRender to it.failedCode })
    }

    @Test
    fun `a draft from before automatic versions only commits onto the latest, and one from before a person's commit is refused`() = runTest {
        val id = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        val draft = versioning.saveDraft(author, VersionedType.INSTRUCTION, id,
            SaveDraftRequest(1, null, InstructionSnapshot("Mine", blocks = listOf(TextBlock("Be very brief."), PartBlock(prt))).toJson()))
        commitPart("Cite every source.")
        commitPart("Cite every claim.")
        commitPart("Cite everything.")

        assertTrue(versioning.draft(author, VersionedType.INSTRUCTION, id).rebaseable)
        val committed = versioning.commit(author, VersionedType.INSTRUCTION, id, CommitRequest(draft.draft!!.rev))

        assertEquals(5, committed.version)
        assertEquals("Be very brief.\n\nCite everything.", latest(id).instructions)

        val behindAPerson = versioning.saveDraft(author, VersionedType.INSTRUCTION, id, SaveDraftRequest(4, null,
            InstructionSnapshot("Mine", blocks = listOf(TextBlock("Again."), PartBlock(prt))).toJson()))
        assertFalse(behindAPerson.rebaseable)
        val e = assertFailsWith<ConflictException> { versioning.commit(author, VersionedType.INSTRUCTION, id, CommitRequest(behindAPerson.draft!!.rev)) }
        assertEquals(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, e.serverMessage)
    }

    @Test
    fun `deleting a part its creator's instructions use turns each box into its text, and anyone else's refuses`() = runTest {
        val mine = create(author, "Mine", TextBlock("Be brief."), PartBlock(prt))
        val pinned = create(author, "Pinned", PartBlock(prt, 1))
        val theirs = create(other, "Theirs", PartBlock(prt))
        instructionShares[theirs] = listOf(author to ShareRole.VIEW)

        val refused = assertFailsWith<ConflictException> { partService.deletePart(author, prt, freezeOwn = true) }
        assertEquals(PartMessage.PART_IN_USE to mapOf("names" to "Theirs", "count" to "3", "blocking" to "1"), refused.serverMessage to refused.params)

        service.deleteInstruction(other, theirs)
        partService.deletePart(author, prt, freezeOwn = true)

        assertEquals(listOf<InstructionBlock>(TextBlock("Be brief.\n\nCite sources.")), latest(mine).content)
        assertEquals("Be brief.\n\nCite sources.", latest(mine).instructions)
        assertEquals("Cite sources.", latest(pinned).instructions)
        val removed = store.versionsOf(VersionedType.INSTRUCTION, mine).last()
        assertEquals("PART_REMOVED" to mapOf("partId" to prt), removed.reason to removed.details)
        assertTrue(parts.rows.isEmpty())
        assertTrue(followers.rows.isEmpty())
    }

    @Test
    fun `twenty followers are all marked first, in placement order, then re-render at most four at once`() = runTest {
        val ids = (1..20).map { n -> create(author, "Follower $n", TextBlock("Follower $n."), PartBlock(prt)) }
        var inFlight = 0
        var most = 0
        var markedBeforeRendering: Int? = null
        coEvery { instructionRepo.getLatestInstructionVersion(any(), any()) } coAnswers {
            if (markedBeforeRendering == null) markedBeforeRendering = followers.rows.values.count { it.pendingRender == 2 }
            inFlight++
            most = maxOf(most, inFlight)
            delay(10)
            inFlight--
            rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second }
        }

        assertEquals(2, commitPart("Cite every source."))

        assertEquals(PartRenderCascade.RENDER_PARALLELISM, most)
        assertEquals(20, markedBeforeRendering)
        coVerifyOrder { ids.forEach { followers.repo.markPending(prt, it, 2, author, any()) } }
        ids.forEachIndexed { i, id ->
            assertEquals(2, latest(id).version)
            assertEquals("Follower ${i + 1}.\n\nCite every source.", latest(id).instructions)
        }
        assertTrue(followers.rows.values.none { it.pendingRender != null })
    }

    @Test
    fun `a cascade run reads the part and its shares the same number of times however many follow it`() = runTest {
        var partReads = 0
        var shareReads = 0
        coEvery { parts.repo.getLatest(prt, any()) } answers { partReads++; parts.latestOf(prt) }
        coEvery { parts.shareRepo.getSharesForEntity(prt) } answers { shareReads++; parts.shares[prt].orEmpty().map { it.key to it.value } }
        suspend fun readsOfCommit(text: String): Pair<Int, Int> {
            partReads = 0
            shareReads = 0
            commitPart(text)
            return partReads to shareReads
        }
        repeat(2) { n -> create(author, "First $n", TextBlock("First $n."), PartBlock(prt)) }
        val withTwo = readsOfCommit("Cite every source.")
        repeat(6) { n -> create(other, "Then $n", TextBlock("Then $n."), PartBlock(prt)) }
        val withEight = readsOfCommit("Cite every claim.")

        assertEquals(withTwo, withEight)
        assertTrue(rows.values.filter { it.name.startsWith("First") || it.name.startsWith("Then") }.groupBy { it.id }.values
            .all { versions -> versions.maxBy { it.version!! }.instructions.endsWith("Cite every claim.") })
    }
}
