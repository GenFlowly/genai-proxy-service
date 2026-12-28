package com.genflowly.service

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.di.AppScope
import com.genflowly.models.CustomerProfile
import com.genflowly.models.Instruction
import com.genflowly.models.PartBlock
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.repository.CacheVersionRepository.Resource
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.InstructionUsageCount
import io.mockk.clearMocks
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The instructions list, latest only with the caller's use and drafts; the
 * templates; a part's followers as the caller sees them; and the cache
 * versions every change bumps for the owner, the sharees and, for public
 * items, everyone.
 */
class InstructionListTest {

    private val owner = "CU1"
    private val sharee = "CU2"
    private val stranger = "CU3"

    private val rows = sortedMapOf<Pair<String, Int>, Instruction>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })
    private val parts = FakePartStore()
    private val followers = FakeFollowers()
    private val cache = FakeCacheVersions()
    private val builder = InstructionRepository(mockk(relaxed = true), mockk(relaxed = true))
    private val store = FakeVersionStore(
        onPut = { table, item ->
            if (!parts.onPut(table, item) && table == INSTRUCTION_TABLE) builder.itemToInstruction(item)!!.let { rows[it.id to it.version!!] = it }
        },
        onUpdate = followers::onUpdate,
        onDelete = followers::onDelete,
    )
    private val usage = mutableMapOf<String, InstructionUsageCount>()
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any(), any()) } answers { rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second } }
        coEvery { repo.getInstruction(any(), any(), any()) } answers { rows[firstArg<String>() to secondArg<Int>()] }
        repo.answersFrom { rows.values }
        coEvery { repo.instructionPut(any()) } answers { builder.instructionPut(firstArg()) }
        coEvery { repo.saveInstruction(any()) } answers { firstArg<Instruction>().let { rows[it.id to it.version!!] = it } }
        coEvery { repo.deleteInstruction(any()) } answers { rows.keys.removeAll { it.first == firstArg<String>() } }
        coEvery { repo.getInstructionUsages(any()) } answers { if (firstArg<String>() == owner) usage else emptyMap() }
    }
    private val resolver = mockk<SharedUsersResolver>().also {
        it.answersRoles { id -> parts.shares[id].orEmpty().toList() }
        coEvery { it.getUsersWithSharedEntity(any()) } answers {
            parts.shares[firstArg()].orEmpty().map { (id, role) -> CustomerProfile(customerId = id, sub = "", client = "", role = role) }
        }
        coEvery { it.mayShareWith(any(), any()) } returns true
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true)
    private val partService = PartService(
        parts.repo, parts.shareRepo, blocks, ContentFilter(emptyList()), profiles, store.repo,
        followers = followers.repo, cacheVersions = cache.service,
    )
    private val service = InstructionService(
        instructionRepo, parts.shareRepo, profiles, resolver, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), AppScope(), entitlementServiceWith(), blocks, ContentFilter(emptyList()),
        store.repo, parts = partService, followers = followers.repo, cacheVersions = cache.service,
    )
    private val versioning = VersioningService(store.repo, null, listOf(InstructionVersionAdapter(service), PartVersionAdapter(partService)))

    private fun seed(id: String, creator: String, vararg createdAt: String) = createdAt.forEachIndexed { i, at ->
        rows[id to i + 1] = Instruction(id, creator, "$id name", "$id v${i + 1}", version = i + 1, createdAt = at)
    }

    @Test
    fun `the list is the latest of each instruction, newest first, with the caller's use and draft`() = runTest {
        seed("INS-old", owner, "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z")
        seed("INS-new", owner, "2026-12-05T00:00:00Z")
        seed("INS-theirs", sharee, "2026-12-02T00:00:00Z")
        parts.share("INS-theirs", owner, ShareRole.EDIT)
        usage["INS-old"] = InstructionUsageCount(44, "2026-12-20T10:00:00Z")
        versioning.saveDraft(owner, VersionedType.INSTRUCTION, "INS-new", SaveDraftRequest(1, null, InstructionSnapshot("n", "draft").toJson()))

        val listed = service.listInstructions(owner).instructions

        assertEquals(listOf("INS-new" to 1, "INS-old" to 2, "INS-theirs" to 1), listed.map { it.id to it.version })
        assertEquals(listOf(0, 44, 0), listed.map { it.usageCount })
        assertEquals("2026-12-20T10:00:00Z", listed[1].lastUsedAt)
        assertEquals(1, listed[0].draft!!.baseVersion)
        assertNull(listed[1].draft)
        assertEquals(ShareRole.EDIT, listed[2].role)
        assertEquals(4, service.getCustomerInstructions(owner).instructions.size)
    }

    @Test
    fun `a signed-out list is the public set, without use or drafts`() = runTest {
        seed("INS-public", owner, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")
        parts.share("INS-public", "PUBLIC")

        val listed = service.listInstructions("PUBLIC").instructions

        assertEquals(listOf("INS-public" to 2), listed.map { it.id to it.version })
        assertNull(listed.single().usageCount)
    }

    @Test
    fun `a public instruction stored as EDIT lists as View, signed in or out (F-06 follow-up)`() = runTest {
        seed("INS-public", owner, "2026-12-01T00:00:00Z")
        parts.share("INS-public", "PUBLIC", ShareRole.EDIT)

        assertEquals(ShareRole.VIEW, service.listInstructions("PUBLIC").instructions.single().role)
        assertEquals(ShareRole.VIEW, service.listInstructions("CU-READER").instructions.single { it.id == "INS-public" }.role)
    }

    @Test
    fun `the templates are the latest System and public instructions, newest first, without blocked creators, with their blocks`() = runTest {
        seed("INS-system", DynamoDBConstants.SYSTEM_GRAPH_OWNER, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")
        seed("INS-public", sharee, "2026-12-04T00:00:00Z")
        seed("INS-blocked", stranger, "2026-12-05T00:00:00Z")
        seed("INS-private", sharee, "2026-12-06T00:00:00Z")
        parts.share("INS-public", "PUBLIC")
        parts.share("INS-blocked", "PUBLIC")
        coEvery { blocks.relatedCustomerIds(owner) } returns setOf(stranger)

        val templates = service.templates(owner).instructions

        assertEquals(listOf("INS-public" to 1, "INS-system" to 2), templates.map { it.id to it.version })
        assertEquals(listOf(TextBlock("INS-system v2")), templates[1].blocks)
        assertEquals(ShareRole.VIEW, templates[0].role)
    }

    @Test
    fun `a part's followers are the instructions the caller can see that place it, the count of the rest, and the refused ones`() = runTest {
        parts.seed("PRT-1", owner, "Citations", "Cite.")
        parts.share("PRT-1", "PUBLIC")
        val mine = service.createInstruction(owner, "Mine", "", null, blocks = listOf(PartBlock("PRT-1"))).id
        val pinned = service.createInstruction(owner, "Pinned", "", null, blocks = listOf(TextBlock("x"), PartBlock("PRT-1", 1))).id
        service.createInstruction(stranger, "Hidden", "", null, blocks = listOf(PartBlock("PRT-1")))
        followers.rows[("PRT-1" to mine)] = followers.of("PRT-1", mine)!!.copy(pendingRender = 2, failedCode = "CONTENT_BLOCKED")

        val seen = service.partFollowers(owner, "PRT-1")!!

        assertEquals(listOf(Triple(mine, "latest", null), Triple(pinned, "pinned", 1)), seen.followers.map { Triple(it.instructionId, it.mode, it.pinnedVersion) })
        assertEquals(listOf("Mine", "Pinned"), seen.followers.map { it.name })
        assertEquals(1, seen.hidden)
        assertEquals(listOf(Triple(mine, "Mine", "CONTENT_BLOCKED")), seen.failed.map { Triple(it.instructionId, it.name, it.code) })
        parts.shares.remove("PRT-1")
        assertNull(service.partFollowers(sharee, "PRT-1"))
    }

    @Test
    fun `a commit, a share, an unshare and a delete bump the owner's and the sharees' instructions version`() = runTest {
        seed("INS-1", owner, "2026-12-01T00:00:00Z")
        parts.share("INS-1", sharee, ShareRole.EDIT)

        versioning.commitSnapshot(owner, VersionedType.INSTRUCTION, "INS-1", InstructionSnapshot("n", "two").toJson(), VersionReason.COMMITTED)
        assertEquals(1L to 1L, cache.of(owner, Resource.INSTRUCTIONS) to cache.of(sharee, Resource.INSTRUCTIONS))

        service.shareInstruction("INS-1", stranger, owner, ShareRole.VIEW)
        assertEquals(1L, cache.of(stranger, Resource.INSTRUCTIONS))
        service.unshareInstruction("INS-1", stranger, owner)
        assertEquals(2L, cache.of(stranger, Resource.INSTRUCTIONS))

        service.deleteInstruction(owner, "INS-1")
        assertEquals(4L to 4L, cache.of(owner, Resource.INSTRUCTIONS) to cache.of(sharee, Resource.INSTRUCTIONS))
    }

    @Test
    fun `leaving an instruction bumps its owner and the leaver only when it was shared with them`() = runTest {
        seed("INS-1", owner, "2026-12-01T00:00:00Z")
        seed("INS-public", owner, "2026-12-01T00:00:00Z")
        parts.share("INS-1", sharee, ShareRole.VIEW)
        parts.share("INS-public", "PUBLIC")

        listOf("INS-1", "INS-public", "INS-nowhere").forEach { service.unshareInstruction(it, stranger, stranger) }
        assertEquals(emptyMap(), cache.counters)

        service.unshareInstruction("INS-1", sharee, sharee)
        assertEquals(1L to 1L, cache.of(owner, Resource.INSTRUCTIONS) to cache.of(sharee, Resource.INSTRUCTIONS))
    }

    @Test
    fun `a draft that places someone's private part describes it as one that doesn't exist`() = runTest {
        parts.seed("PRT-private", stranger, "Secret", "Private text.")
        coEvery { profiles.getCustomerProfileByCustomerId(stranger) } returns
            mapOf(DynamoDBConstants.USERNAME_KEY to AttributeValue.builder().s("sam").build())
        val boxes = listOf("PRT-private", "PRT-nowhere").map { partId ->
            val id = service.newId()
            versioning.startDraft(owner, VersionedType.INSTRUCTION, id, InstructionSnapshot("n", blocks = listOf(PartBlock(partId))).toJson())
            service.listInstructions(owner).instructions.single { it.id == id }.parts.single().also { assertEquals(partId, it.partId) }.copy(partId = "")
        }

        assertEquals(boxes[1], boxes[0])
        assertEquals(Triple(true, true, null), Triple(boxes[0].unavailable, boxes[0].deleted, boxes[0].creatorName))
    }

    @Test
    fun `a public item's change bumps the System counter, which every customer's value folds in`() = runTest {
        seed("INS-1", owner, "2026-12-01T00:00:00Z")
        service.shareInstruction("INS-1", "PUBLIC", owner, ShareRole.VIEW)
        parts.seed("PRT-1", owner, "Citations", "Cite.")
        parts.share("PRT-1", "PUBLIC")
        val rev = versioning.saveDraft(owner, VersionedType.PART, "PRT-1", SaveDraftRequest(1, null, PartSnapshot("Citations", "Cite more.").toJson())).draft!!.rev

        versioning.commit(owner, VersionedType.PART, "PRT-1", com.genflowly.models.api.CommitRequest(rev))

        assertEquals(1L to 1L, cache.system(Resource.INSTRUCTIONS) to cache.system(Resource.PARTS))
        assertEquals(0L, cache.of(stranger, Resource.INSTRUCTIONS))
        val versions = cache.service.getCacheVersions(stranger)!!
        assertEquals(1L to 1L, versions.instructions to versions.parts)
        assertEquals(2L to 3L, cache.of(owner, Resource.PARTS) to cache.service.getCacheVersions(owner)!!.parts)
    }

    @Test
    fun `starting and discarding a new instruction or part bumps the drafter's list`() = runTest {
        val id = service.newId()
        val started = versioning.startDraft(owner, VersionedType.INSTRUCTION, id, InstructionSnapshot("n", "x").toJson())
        versioning.discardDraft(owner, VersionedType.INSTRUCTION, id, started.draft!!.rev)
        versioning.startDraft(owner, VersionedType.PART, partService.newId(), PartSnapshot("n", "x").toJson())

        assertEquals(2L to 1L, cache.of(owner, Resource.INSTRUCTIONS) to cache.of(owner, Resource.PARTS))
        assertTrue(cache.counters.keys.all { it.first == owner })
    }

    @Test
    fun `the list reads each part its instructions place once, however many place it, and describes every box as one at a time did`() = runTest {
        parts.seed("PRT-a", owner, "Citations", "Cite.")
        parts.seed("PRT-b", sharee, "Tone", "Be kind.", "Be kinder.")
        parts.share("PRT-b", owner, ShareRole.VIEW)
        coEvery { profiles.getCustomerProfileByCustomerId(sharee) } returns
            mapOf(DynamoDBConstants.USERNAME_KEY to AttributeValue.builder().s("bo").build())
        repeat(5) { n ->
            service.createInstruction(owner, "Both $n", "", null, blocks = listOf(TextBlock("$n."), PartBlock("PRT-a"), PartBlock("PRT-b", 1)))
        }
        clearMocks(parts.repo, parts.shareRepo, profiles, blocks, answers = false)

        val listed = service.listInstructions(owner).instructions

        assertEquals(5, listed.size)
        listed.forEach { row ->
            assertEquals(listOf("PRT-a", "PRT-b"), row.parts.map { it.partId })
            val (citations, tone) = row.parts
            assertEquals(listOf(ShareRole.OWNER, ShareRole.VIEW), listOf(citations.role, tone.role))
            assertEquals(listOf(PartVisibility.PRIVATE, PartVisibility.SHARED), listOf(citations.visibility, tone.visibility))
            assertEquals(listOf(null, 1), listOf(citations.version, tone.version))
            assertEquals(listOf(1, 2), listOf(tone.renderedVersion, tone.latestVersion))
            assertEquals("bo", tone.creatorName)
            assertEquals("Be kind.", tone.text)
        }
        coVerify(exactly = 1) { parts.repo.heads(match { it.toSet() == setOf("PRT-a", "PRT-b") }) }
        coVerify(exactly = 0) { parts.repo.getLatest(any(), any()) }
        coVerify(exactly = 0) { parts.repo.getLatestHead(any()) }
        coVerify(exactly = 1) { parts.shareRepo.getSharesForEntity("PRT-a") }
        coVerify(exactly = 1) { parts.shareRepo.getSharesForEntity("PRT-b") }
        coVerify(exactly = 1) { profiles.getCustomerProfileByCustomerId(sharee) }
        coVerify(exactly = 1) { blocks.isBlockedEitherWay(owner, sharee) }
    }
}
