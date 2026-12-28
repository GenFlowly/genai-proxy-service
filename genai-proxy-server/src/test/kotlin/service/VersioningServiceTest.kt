package com.genflowly.service

import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.VersionMessage
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.EntityVersionRepository.DraftRow
import com.genflowly.repository.EntityVersionRepository.VersionRow
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

/**
 * The versioning system over an in-memory store and a fake kind of item
 * (a text with an owner): drafts, Commit, history, Restore and the
 * refusals, the same for every kind.
 */
class VersioningServiceTest {

    private val type = VersionedType.INSTRUCTION
    private val id = "ITEM1"

    /** The published item: its owner, version and text. */
    private var owner = "CU1"
    private var publishedVersion = 3
    private var publishedText = "v3 text"
    private val published = mutableListOf<String>()

    private val adapter = object : VersionedAdapter {
        override val type = VersionedType.INSTRUCTION

        override suspend fun published(customerId: String, id: String): Published? =
            if (id != this@VersioningServiceTest.id || customerId == "STRANGER") null
            else Published(owner, publishedVersion, text(publishedText), editable = customerId == owner, createdAt = "2026-12-01T00:00:00Z")

        override fun normalize(snapshot: JsonElement): JsonElement {
            val value = (snapshot as? JsonObject)?.get("text") as? JsonPrimitive
                ?: throw InvalidInputException(VersionMessage.VERSION_DRAFT_INVALID, mapOf("problem" to "no text"))
            return text(value.content)
        }

        override suspend fun publish(authorId: String, id: String, published: Published?, snapshot: JsonElement, version: Int, bearerToken: String?) =
            Publication(emptyList(), snapshot, afterCommit = {
                this@VersioningServiceTest.published += snapshot.jsonObject.getValue("text").let { (it as JsonPrimitive).content }
            })

        override suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String) =
            (snapshot.jsonObject.getValue("text") as JsonPrimitive).content

        override suspend fun publishedForSystem(id: String): Published? =
            if (id != this@VersioningServiceTest.id) null else Published(owner, publishedVersion, text(publishedText), editable = false)
    }

    // ── The store ───────────────────────────────────────────────────────────
    private val versions = sortedMapOf<Int, VersionRow>()
    private val drafts = mutableMapOf<String, DraftRow>()
    private var refuseCommit = false

    private val repo = mockk<EntityVersionRepository>(relaxed = true).also { repo ->
        coEvery { repo.hasVersion(any(), any(), any()) } answers { thirdArg<Int>() in versions }
        coEvery { repo.putVersionIfAbsent(any(), any(), any()) } answers {
            val row = thirdArg<VersionRow>()
            if (row.version in versions) false else { versions[row.version] = row; true }
        }
        coEvery { repo.getVersion(any(), any(), any()) } answers { versions[thirdArg()] }
        coEvery { repo.listVersions(any(), any(), anyNullable(), any()) } answers {
            val before = thirdArg<Int?>()
            versions.values.reversed().filter { before == null || it.version < before }.take(arg(3)).map { it.copy(snapshot = null) }
        }
        coEvery { repo.getDraft(any(), any(), any()) } answers { drafts[thirdArg()] }
        coEvery { repo.saveDraft(any(), any(), any(), any(), any(), anyNullable(), anyNullable()) } answers {
            val author = thirdArg<String>()
            val expected = arg<Long?>(5)
            if (drafts[author]?.rev != expected) return@answers null
            DraftRow(author, arg(3), (expected ?: 0) + 1, "now", arg(4), arg(6)).also { drafts[author] = it }
        }
        coEvery { repo.deleteDraft(any(), any(), any(), anyNullable()) } answers {
            val expected = arg<Long?>(3)
            val draft = drafts[thirdArg()]
            if (expected != null && draft?.rev != expected) false else { drafts.remove(thirdArg<String>()); true }
        }
        coEvery { repo.draftDelete(any(), any(), any(), any()) } returns mockk<TransactWriteItem>()
        coEvery { repo.commitVersion(any(), any(), any(), any(), any(), anyNullable()) } answers {
            if (refuseCommit) return@answers false
            val row = thirdArg<VersionRow>()
            versions[row.version] = row
            drafts.clear()
            publishedVersion = row.version
            publishedText = Json.parseToJsonElement(row.snapshot!!).jsonObject.getValue("text").let { (it as JsonPrimitive).content }
            true
        }
    }

    private val service = VersioningService(repo, null, listOf(adapter))

    private fun text(value: String): JsonElement = JsonObject(mapOf("text" to JsonPrimitive(value)))

    @Test
    fun `a draft is saved normalized, and a stale rev is refused`() = runTest {
        val saved = service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, JsonObject(mapOf("text" to JsonPrimitive("new"), "extra" to JsonPrimitive(1)))))

        assertEquals(1L, saved.draft?.rev)
        assertEquals(text("new"), saved.snapshot)
        val e = assertFailsWith<ConflictException> { service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("other"))) }
        assertEquals(VersionMessage.VERSION_DRAFT_CHANGED, e.serverMessage)
        assertEquals(2L, service.saveDraft("CU1", type, id, SaveDraftRequest(3, 1, text("other"))).draft?.rev)
    }

    @Test
    fun `the item's version from before the system is recorded the first time it's touched`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("new")))

        assertEquals(listOf(3), versions.keys.toList())
        assertEquals("BASELINE" to "v3 text", versions.getValue(3).reason to Json.parseToJsonElement(versions.getValue(3).snapshot!!).jsonObject.getValue("text").let { (it as JsonPrimitive).content })
    }

    @Test
    fun `commit makes the next version, publishes it and ends the draft`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("v4 text")))

        val committed = service.commit("CU1", type, id, CommitRequest(rev = 1, message = "  Shorter intro  "))

        assertEquals(4, committed.version)
        val row = versions.getValue(4)
        assertEquals(listOf("COMMITTED", "Shorter intro", "CU1"), listOf(row.reason, row.message, row.authorId))
        assertEquals(listOf("v4 text"), published)
        assertNull(service.draft("CU1", type, id).draft)
    }

    @Test
    fun `a commit from a draft that started before the latest version is refused`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(2, null, text("old base")))

        val e = assertFailsWith<ConflictException> { service.commit("CU1", type, id, CommitRequest(rev = 1)) }
        assertEquals(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, e.serverMessage)
        assertEquals(mapOf("base" to "2", "current" to "3"), e.params)
        assertEquals(emptyList(), published)
    }

    @Test
    fun `a commit the store refuses, and one from a changed draft, are conflicts`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("new")))
        assertFailsWith<ConflictException> { service.commit("CU1", type, id, CommitRequest(rev = 7)) }

        refuseCommit = true
        val e = assertFailsWith<ConflictException> { service.commit("CU1", type, id, CommitRequest(rev = 1)) }
        assertEquals(VersionMessage.VERSION_DRAFT_CHANGED, e.serverMessage)
    }

    @Test
    fun `a draft with no changes has nothing to commit, and is dropped`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("v3 text")))

        val e = assertFailsWith<InvalidInputException> { service.commit("CU1", type, id, CommitRequest(rev = 1)) }
        assertEquals(VersionMessage.VERSION_NOTHING_TO_COMMIT, e.serverMessage)
        assertNull(drafts["CU1"])
        assertFailsWith<InvalidInputException> { service.commit("CU1", type, id, CommitRequest(rev = 1)) }
    }

    @Test
    fun `a message over the limit is refused`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("new")))

        val e = assertFailsWith<InvalidInputException> { service.commit("CU1", type, id, CommitRequest(rev = 1, message = "x".repeat(501))) }
        assertEquals(VersionMessage.VERSION_MESSAGE_TOO_LONG, e.serverMessage)
    }

    @Test
    fun `restore puts an old version into the draft, and its commit says so`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("v4 text")))
        service.commit("CU1", type, id, CommitRequest(rev = 1))

        val draft = service.restore("CU1", type, id, RestoreRequest(version = 3))

        assertEquals(text("v3 text"), draft.snapshot)
        assertEquals(3, draft.draft?.restoredFrom)
        assertEquals(4, draft.draft?.baseVersion)
        service.commit("CU1", type, id, CommitRequest(rev = draft.draft!!.rev))
        assertEquals("RESTORED" to mapOf("restoredFrom" to "3"), versions.getValue(5).reason to versions.getValue(5).details)
        assertFailsWith<NotFoundException> { service.restore("CU1", type, id, RestoreRequest(version = 9)) }
    }

    @Test
    fun `history lists versions newest first, a page at a time, with the caller's draft`() = runTest {
        service.saveDraft("CU1", type, id, SaveDraftRequest(3, null, text("v4 text")))
        service.commit("CU1", type, id, CommitRequest(rev = 1))
        service.saveDraft("CU1", type, id, SaveDraftRequest(4, null, text("v5 text")))
        service.commit("CU1", type, id, CommitRequest(rev = 1))
        service.saveDraft("CU1", type, id, SaveDraftRequest(5, null, text("draft")))

        val first = service.history("CU1", type, id, before = null, limit = 2)
        val rest = service.history("CU1", type, id, before = first.nextBefore, limit = 2)

        assertEquals(5, first.publishedVersion)
        assertEquals(listOf(5, 4), first.versions.map { it.version })
        assertEquals(4, first.nextBefore)
        assertEquals(listOf(3), rest.versions.map { it.version })
        assertNull(rest.nextBefore)
        assertEquals(5, first.draft?.baseVersion)
        assertEquals("v4 text", service.version("CU1", type, id, 4).text)
    }

    @Test
    fun `a reader may see the history but not change it, and a stranger sees nothing`() = runTest {
        assertEquals(3, service.history("CU2", type, id, null, 10).publishedVersion)
        assertNull(service.history("CU2", type, id, null, 10).draft)
        assertFailsWith<ForbiddenException> { service.saveDraft("CU2", type, id, SaveDraftRequest(3, null, text("x"))) }
        assertFailsWith<ForbiddenException> { service.restore("CU2", type, id, RestoreRequest(3)) }
        assertFailsWith<NotFoundException> { service.history("STRANGER", type, id, null, 10) }
        coVerify(exactly = 0) { repo.commitVersion(any(), any(), any(), any(), any(), anyNullable()) }
    }

    @Test
    fun `a reader sees whose versions they are by name only to the item's editors, and the author's id only as the author (UA-688)`() = runTest {
        val profiles = mockk<com.genflowly.repository.CustomerProfileRepository>()
        coEvery { profiles.getCustomerProfileByCustomerId("CU1") } returns
            mapOf(com.genflowly.DynamoDBConstants.USERNAME_KEY to software.amazon.awssdk.services.dynamodb.model.AttributeValue.builder().s("ana").build())
        val named = VersioningService(repo, profiles, listOf(adapter))
        versions[3] = VersionRow(3, owner, owner, "t", "BASELINE", snapshot = text("v3 text").toString())

        val asReader = named.history("CU2", type, id, null, 10).versions.single()
        assertEquals("" to null, asReader.authorId to asReader.authorName)
        val readerDetail = named.version("CU2", type, id, 3).summary
        assertEquals("" to null, readerDetail.authorId to readerDetail.authorName)

        val asAuthor = named.history("CU1", type, id, null, 10).versions.single()
        assertEquals("CU1" to "ana", asAuthor.authorId to asAuthor.authorName)

        versions[3] = VersionRow(3, owner, "System", "t", "PART_UPDATED", snapshot = text("v3 text").toString())
        assertEquals("System", named.history("CU2", type, id, null, 10).versions.single().authorId)
    }

    @Test
    fun `a system commit skips whose item it is and nothing else`() = runTest {
        versions[3] = VersionRow(3, owner, owner, "t", "BASELINE", snapshot = text("v3 text").toString())

        assertFailsWith<ForbiddenException> {
            service.commitSnapshot("READER", type, id, text("theirs"), com.genflowly.models.VersionReason.COMMITTED)
        }
        val version = service.commitSystem("STRANGER", type, id, 3, text("re-rendered"), com.genflowly.models.VersionReason.PART_UPDATED, mapOf("partId" to "PRT-1"))

        assertEquals(4, version)
        assertEquals(Triple("PART_UPDATED", "STRANGER", owner), versions.getValue(4).let { Triple(it.reason, it.authorId, it.ownerId) })
        assertEquals(mapOf("partId" to "PRT-1"), versions.getValue(4).details)
        assertEquals(listOf("re-rendered"), published)
        assertEquals(4, service.commitSystem("STRANGER", type, id, 4, text("re-rendered"), com.genflowly.models.VersionReason.PART_UPDATED))
        assertFailsWith<InvalidInputException> {
            service.commitSystem("STRANGER", type, id, 4, JsonObject(emptyMap()), com.genflowly.models.VersionReason.PART_UPDATED)
        }
        for (stale in listOf("made from v3", "re-rendered")) {
            val overtaken = assertFailsWith<ConflictException> { service.commitSystem("STRANGER", type, id, 3, text(stale), com.genflowly.models.VersionReason.PART_UPDATED) }
            assertEquals(VersionMessage.VERSION_DRAFT_CHANGED, overtaken.serverMessage)
        }
        assertEquals(4, versions.keys.max())
        refuseCommit = true
        assertFailsWith<ConflictException> { service.commitSystem("STRANGER", type, id, 4, text("again"), com.genflowly.models.VersionReason.PART_UPDATED) }
        assertFailsWith<NotFoundException> { service.commitSystem("STRANGER", type, "OTHER", 1, text("x"), com.genflowly.models.VersionReason.PART_UPDATED) }
    }
}
