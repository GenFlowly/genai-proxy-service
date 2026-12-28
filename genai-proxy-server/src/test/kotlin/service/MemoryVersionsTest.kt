package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.MemoryMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.VersionMessage
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.Project
import com.genflowly.models.api.RestoreRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.repository.EntityVersionRepository
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.MemorySnapshot
import com.genflowly.repository.ProjectRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * Memories in the versioning system: an edit commits from a draft as the
 * memory's next version, a change learned meanwhile makes the draft stale,
 * Restore brings back an older text and where it applied, and only the
 * owner sees it.
 */
class MemoryVersionsTest {

    private val profile = MemoryPlacement(null, MemoryKind.CORE)
    private val inA = MemoryPlacement("PRJa", MemoryKind.EPISODIC)

    /** The CustomerMemory rows, as a commit leaves them. */
    private val rows = mutableMapOf<Pair<String, String>, CustomerMemory>()

    private val store = FakeVersionStore(onUpdate = { update ->
        val key = update.key()["customerId"]!!.s() to update.key()["memoryId"]!!.s()
        val values = update.expressionAttributeValues()
        val current = rows.getValue(key)
        rows[key] = current.copy(
            text = values.getValue(":text").s(),
            placements = values.getValue(":p").m().map { (project, kind) ->
                MemoryPlacement(project.takeUnless { it == "PROFILE" }, MemoryKind.valueOf(kind.s()))
            },
            version = values.getValue(":nv").n().toInt(),
        )
    })

    private val builder = MemoryRepository(mockk(relaxed = true), KotlinLogging.logger {}, EntityVersionRepository(mockk(relaxed = true), KotlinLogging.logger {}))
    private val memoryRepo = mockk<MemoryRepository>(relaxed = true).also { repo ->
        coEvery { repo.getMemory(any(), any()) } answers { rows[firstArg<String>() to secondArg<String>()] }
        coEvery { repo.ensureVersioned(any(), any()) } answers { secondArg<CustomerMemory>().copy(versioned = true) }
        coEvery { repo.memoryRowUpdate(any(), any(), any(), any(), any(), any()) } answers {
            builder.memoryRowUpdate(firstArg(), secondArg(), thirdArg(), arg(3), arg(4), arg(5))
        }
    }
    private val vectors = mockk<MemoryVectorService>(relaxed = true)
    private val projects = mockk<ProjectRepository>().also {
        coEvery { it.getProject("CU1", any()) } answers {
            secondArg<String>().takeIf { id -> id == "PRJa" }?.let { id -> Project(id, "Launch", "t", "t") }
        }
    }
    private val memories = MemoryService(memoryRepo, mockk(), vectors, mockk(relaxed = true), projects, mockk(), AppScope())
    private val versioning = VersioningService(store.repo, null, listOf(MemoryVersionAdapter(memories, memoryRepo)))

    private fun seed(text: String = "Report due Dec 12.", version: Int = 2, vararg placements: MemoryPlacement = arrayOf(inA)) {
        rows["CU1" to "MEM#1"] = CustomerMemory(
            memoryId = "MEM#1", text = text, kind = placements.first().kind, sourceType = MemorySourceType.CONVERSATION,
            createdAt = "t", updatedAt = "t", placements = placements.toList(), version = version, tracked = true, versioned = true,
        )
    }

    private fun draft(text: String, vararg placements: MemoryPlacement = arrayOf(inA)) =
        MemorySnapshot(text, placements.toList()).toJson()

    @Test
    fun `a draft commits as the memory's next version, and the new text is encoded for search`() = runTest {
        seed()
        val saved = versioning.saveDraft("CU1", VersionedType.MEMORY, "MEM#1", SaveDraftRequest(2, null, draft("Report due Dec 15.")))

        val committed = versioning.commit("CU1", VersionedType.MEMORY, "MEM#1", CommitRequest(saved.draft!!.rev, "Moved the deadline"))

        assertEquals(3, committed.version)
        assertEquals("Report due Dec 15." to 3, rows.getValue("CU1" to "MEM#1").let { it.text to it.version })
        val version = store.versionsOf(VersionedType.MEMORY, "MEM#1").single { it.version == 3 }
        assertEquals("COMMITTED" to "Moved the deadline", version.reason to version.message)
        coVerify(timeout = 5_000) { vectors.encode("CU1", match { it.text == "Report due Dec 15." }) }
    }

    @Test
    fun `a change learned while a draft is open makes Commit say so`() = runTest {
        seed()
        val saved = versioning.saveDraft("CU1", VersionedType.MEMORY, "MEM#1", SaveDraftRequest(2, null, draft("My edit.")))
        rows["CU1" to "MEM#1"] = rows.getValue("CU1" to "MEM#1").copy(text = "Learned in a chat.", version = 3)

        val e = assertFailsWith<ConflictException> {
            versioning.commit("CU1", VersionedType.MEMORY, "MEM#1", CommitRequest(saved.draft!!.rev))
        }

        assertEquals(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, e.serverMessage)
        assertEquals(mapOf("base" to "2", "current" to "3"), e.params)
    }

    @Test
    fun `restore brings back an older text and where it applied`() = runTest {
        seed()
        store.repo.putVersionIfAbsent(
            VersionedType.MEMORY, "MEM#1",
            EntityVersionRepository.VersionRow(1, "CU1", "System", "t1", "LEARNED", snapshot = MemorySnapshot("Report due soon.", listOf(profile)).encode()),
        )

        val restored = versioning.restore("CU1", VersionedType.MEMORY, "MEM#1", RestoreRequest(version = 1))
        versioning.commit("CU1", VersionedType.MEMORY, "MEM#1", CommitRequest(restored.draft!!.rev))

        assertEquals(Triple("Report due soon.", listOf(profile), 3), rows.getValue("CU1" to "MEM#1").let { Triple(it.text, it.placements, it.version) })
        assertEquals("RESTORED", store.versionsOf(VersionedType.MEMORY, "MEM#1").last().reason)
    }

    @Test
    fun `a draft with no text, or in a project that's gone, can't be committed`() = runTest {
        seed()
        val blank = versioning.saveDraft("CU1", VersionedType.MEMORY, "MEM#1", SaveDraftRequest(2, null, draft("   ")))
        val e = assertFailsWith<InvalidInputException> {
            versioning.commit("CU1", VersionedType.MEMORY, "MEM#1", CommitRequest(blank.draft!!.rev))
        }
        assertEquals(MemoryMessage.MEMORY_TEXT_BLANK, e.serverMessage)

        val gone = versioning.saveDraft("CU1", VersionedType.MEMORY, "MEM#1", SaveDraftRequest(2, blank.draft!!.rev, draft("Fine.", MemoryPlacement("PRJgone", MemoryKind.CORE))))
        val e2 = assertFailsWith<InvalidInputException> {
            versioning.commit("CU1", VersionedType.MEMORY, "MEM#1", CommitRequest(gone.draft!!.rev))
        }
        assertEquals(MemoryMessage.MEMORY_PROJECT_NOT_FOUND, e2.serverMessage)
        assertEquals(2, rows.getValue("CU1" to "MEM#1").version)
    }

    @Test
    fun `another account sees nothing of it`() = runTest {
        seed()

        assertFailsWith<NotFoundException> { versioning.history("CU2", VersionedType.MEMORY, "MEM#1", null, 10) }
    }

    @Test
    fun `compare shows the text and where it applies, by project name`() = runTest {
        seed()

        val text = MemoryVersionAdapter(memories, memoryRepo).render("CU1", draft("Report due Dec 12.", profile, inA), "CU1")

        assertEquals("Report due Dec 12.\n\nProfile · core\nProject Launch · episodic", text)
    }
}
