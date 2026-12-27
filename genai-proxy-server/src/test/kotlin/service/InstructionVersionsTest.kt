package com.genflowly.service

import com.genflowly.DynamoDBConstants.INSTRUCTION_CONTENT_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_CREATOR_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_NAME_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.DynamoDBConstants.INSTRUCTION_VERSION_KEY
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.VersionMessage
import com.genflowly.models.CustomerProfile
import com.genflowly.models.GeneratedPersona
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.di.AppScope
import com.genflowly.providers.EncodingServerClient
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Instructions in the versioning system: existing versions keep their
 * numbers, drafts commit as the next row in Instructions, people it's shared
 * with to edit keep their own drafts, apps without drafts still commit, a new
 * one is a draft alone until its first commit, and the persona comes after.
 */
class InstructionVersionsTest {

    private val owner = "CU1"
    private val editor = "CU2"
    private val viewer = "CU3"
    private val stranger = "CU4"
    private val ins = "INS-1"

    /** Instructions rows by (id, version). */
    private val rows = sortedMapOf<Pair<String, Int>, Instruction>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })

    private val store = FakeVersionStore(onPut = { table, item ->
        if (table == INSTRUCTION_TABLE) {
            val row = Instruction(
                id = item.getValue(INSTRUCTION_ID_KEY).s(),
                creator = item.getValue(INSTRUCTION_CREATOR_KEY).s(),
                name = item.getValue(INSTRUCTION_NAME_KEY).s(),
                instructions = item.getValue(INSTRUCTION_CONTENT_KEY).s(),
                version = item.getValue(INSTRUCTION_VERSION_KEY).n().toInt(),
            )
            rows[row.id to row.version!!] = row
        }
    })

    private val builder = InstructionRepository(mockk(relaxed = true), mockk(relaxed = true))
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any(), any()) } answers {
            rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second }
        }
        coEvery { repo.getInstruction(any(), any(), any()) } answers { rows[firstArg<String>() to secondArg<Int>()] }
        coEvery { repo.listInstructionVersions(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
        repo.answersFrom { rows.values }
        coEvery { repo.instructionPut(any()) } answers { builder.instructionPut(firstArg()) }
        coEvery { repo.saveInstruction(any()) } answers { firstArg<Instruction>().let { rows[it.id to it.version!!] = it } }
    }
    private val resolver = mockk<SharedUsersResolver>().also {
        it.answersRoles { listOf(editor to ShareRole.EDIT, viewer to ShareRole.VIEW) }
        coEvery { it.getUsersWithSharedEntity(any()) } returns listOf(
            CustomerProfile(customerId = editor, sub = "", client = "", role = ShareRole.EDIT),
            CustomerProfile(customerId = viewer, sub = "", client = "", role = ShareRole.VIEW),
        )
    }
    private val encoding = mockk<EncodingServerClient>(relaxed = true)
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also {
        coEvery { it.getAIConfigPreferences(any()) } returns null
    }
    private val executor = mockk<GenerationAgentExecutor>(relaxed = true)
    private val purge = mockk<com.genflowly.repository.PurgeRepository>(relaxed = true)
    private val service = InstructionService(
        instructionRepo, mockk(relaxed = true), profiles, resolver, mockk(relaxed = true),
        executor, encoding, mockk(relaxed = true), AppScope(),
        entitlementServiceWith(), mockk(relaxed = true), ContentFilter(emptyList()), store.repo, purge = purge,
    )
    private val versioning = VersioningService(store.repo, null, listOf(InstructionVersionAdapter(service)))

    private fun seed(vararg texts: String) = texts.forEachIndexed { i, text ->
        rows[ins to i + 1] = Instruction(ins, owner, "Helper", text, version = i + 1, createdAt = "2026-11-0${i + 1}T00:00:00Z")
    }

    private fun draft(text: String, name: String = "Helper") = InstructionSnapshot(name, text).toJson()

    @Test
    fun `an instruction's versions keep their numbers when its history starts`() = runTest {
        seed("one", "two", "three")

        val history = versioning.history(owner, VersionedType.INSTRUCTION, ins, null, 10)

        assertEquals(listOf(3, 2, 1), history.versions.map { it.version })
        assertTrue(history.versions.all { it.reason == "BASELINE" })
        assertEquals("Helper\n\ntwo", versioning.version(owner, VersionedType.INSTRUCTION, ins, 2).text)
    }

    @Test
    fun `a draft commits as the next row, which chats and agents read`() = runTest {
        seed("one", "two")
        val saved = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(2, null, draft("three")))

        val committed = versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(saved.draft!!.rev, "Shorter"))

        assertEquals(3, committed.version)
        assertEquals("three", rows.getValue(ins to 3).instructions)
        assertEquals(owner, rows.getValue(ins to 3).creator)
        val top = versioning.history(owner, VersionedType.INSTRUCTION, ins, null, 10).versions.first()
        assertEquals(Triple(3, "COMMITTED", "Shorter"), Triple(top.version, top.reason, top.message))
    }

    @Test
    fun `a version its creator commits is indexed for search, and one an editor commits is not`() = runTest {
        seed("one")
        val mine = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("two")))
        versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(mine.draft!!.rev), bearerToken = "tok")
        val theirs = versioning.saveDraft(editor, VersionedType.INSTRUCTION, ins, SaveDraftRequest(2, null, draft("three")))
        versioning.commit(editor, VersionedType.INSTRUCTION, ins, CommitRequest(theirs.draft!!.rev), bearerToken = "their-tok")

        coVerify(timeout = 5_000) { encoding.encodeInstruction(match { it.data.version == 2 && it.data.instructions == "two" }, "tok") }
        coVerify(exactly = 0) { encoding.encodeInstruction(match { it.data.version == 3 }, any()) }
    }

    @Test
    fun `someone it's shared with to edit commits their own draft, and a viewer only reads`() = runTest {
        seed("one")
        val saved = versioning.saveDraft(editor, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("edited")))
        versioning.commit(editor, VersionedType.INSTRUCTION, ins, CommitRequest(saved.draft!!.rev))

        assertEquals(owner to "edited", rows.getValue(ins to 2).let { it.creator to it.instructions })
        assertEquals(editor, versioning.history(editor, VersionedType.INSTRUCTION, ins, null, 10).versions.first().authorId)
        assertEquals("", versioning.history(viewer, VersionedType.INSTRUCTION, ins, null, 10).versions.first().authorId)
        assertFailsWith<ForbiddenException> {
            versioning.saveDraft(viewer, VersionedType.INSTRUCTION, ins, SaveDraftRequest(2, null, draft("mine")))
        }
    }

    @Test
    fun `each editor keeps a draft, and one from before the latest commit is refused`() = runTest {
        seed("one")
        val mine = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("owner's")))
        val theirs = versioning.saveDraft(editor, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("editor's")))
        versioning.commit(editor, VersionedType.INSTRUCTION, ins, CommitRequest(theirs.draft!!.rev))

        val e = assertFailsWith<ConflictException> {
            versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(mine.draft!!.rev))
        }
        assertEquals(VersionMessage.VERSION_CHANGED_SINCE_DRAFT, e.serverMessage)
        assertEquals("owner's", InstructionSnapshot.from(versioning.draft(owner, VersionedType.INSTRUCTION, ins).snapshot!!).instruction)
    }

    @Test
    fun `a draft with no text can't be committed`() = runTest {
        seed("one")
        val saved = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("  ")))

        val e = assertFailsWith<InvalidInputException> {
            versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(saved.draft!!.rev))
        }
        assertEquals(InstructionMessage.INSTRUCTION_TEXT_BLANK, e.serverMessage)
    }

    @Test
    fun `an app without drafts commits directly, and the same text commits nothing`() = runTest {
        seed("one", "two")

        assertEquals(2, versioning.commitSnapshot(owner, VersionedType.INSTRUCTION, ins, draft("two"), VersionReason.COMMITTED))
        assertEquals(3, versioning.commitSnapshot(owner, VersionedType.INSTRUCTION, ins, draft("three"), VersionReason.COMMITTED))

        val history = versioning.history(owner, VersionedType.INSTRUCTION, ins, null, 10)
        assertEquals(listOf(3 to "COMMITTED", 2 to "BASELINE", 1 to "BASELINE"), history.versions.map { it.version to it.reason })
    }

    @Test
    fun `a new instruction starts its history, and a viewer's edit becomes their own copy`() = runTest {
        seed("one")

        val created = service.createInstruction(owner, "New", "text", null)
        val copy = service.createInstruction(viewer, "Mine", "changed", ins)

        assertEquals("CREATED", store.versions.single { it.first == "INSTRUCTION#${created.id}" }.second.reason)
        assertNotEquals(ins, copy.id)
        val forked = store.versions.single { it.first == "INSTRUCTION#${copy.id}" }.second
        assertEquals("FORKED" to mapOf("forkedFrom" to ins, "forkedFromVersion" to "1"), forked.reason to forked.details)
        assertEquals(viewer, rows.getValue(copy.id to 1).creator)
    }

    @Test
    fun `a stranger saving over an instruction's id gets what saving over no instruction gives`() = runTest {
        rows[ins to 1] = Instruction(ins, owner, "Their plan", "one", version = 1, icon = "lock", color = "red", tags = listOf("hiv"), category = "Health")
        suspend fun savedOver(id: String): Instruction {
            val made = service.createInstructionWithGeneratedPersona(stranger, null, "Be brief.", id)
            val row = store.versions.single { it.first == "INSTRUCTION#${made.id}" }.second
            assertEquals("CREATED" to emptyMap(), row.reason to row.details, id)
            assertTrue(made.id != id, made.id)
            return rows.getValue(made.id to 1)
        }

        val overTheirs = savedOver(ins)

        assertEquals(listOf("Be brief.", null, null, null, null), overTheirs.run { listOf(name, icon, color, tags, category) })
        assertEquals(savedOver("INS-nowhere").copy(id = ""), overTheirs.copy(id = ""))
        assertEquals("Their plan", service.createInstructionWithGeneratedPersona(viewer, null, "Mine now.", ins).name)
    }

    @Test
    fun `whom an instruction is shared with and deleting it answer a stranger as if it didn't exist`() = runTest {
        seed("one")
        for (id in listOf(ins, "INS-nowhere")) {
            assertEquals(emptyList(), service.getSharedUsersForInstruction(stranger, id), id)
            service.deleteInstruction(stranger, id)
        }
        coVerify(exactly = 0) { instructionRepo.deleteInstruction(any()) }
        coVerify(exactly = 0) { purge.scrubReportsOn(any()) }
        assertEquals(1, rows.size)

        assertEquals(listOf(editor, viewer), service.getSharedUsersForInstruction(owner, ins).map { it.customerId })
        assertFailsWith<InstructionForbiddenException> { service.getSharedUsersForInstruction(viewer, ins) }
    }

    @Test
    fun `deleting an instruction deletes its versions and drafts`() = runTest {
        seed("one")

        service.deleteInstruction(owner, ins)

        coVerify { store.repo.deleteItem(VersionedType.INSTRUCTION, ins) }
    }

    @Test
    fun `deleting an instruction removes its text from every report on it, and someone else's attempt touches none (F-24)`() = runTest {
        seed("one")

        assertFailsWith<SecurityException> { service.deleteInstruction(viewer, ins) }
        coVerify(exactly = 0) { purge.scrubReportsOn(any()) }

        service.deleteInstruction(owner, ins)
        coVerify(exactly = 1) { purge.scrubReportsOn(ins) }
    }

    @Test
    fun `a new instruction is its author's draft alone until its first commit makes v1`() = runTest {
        val id = service.newId()
        versioning.startDraft(owner, VersionedType.INSTRUCTION, id, draft("One line.", name = ""))

        val before = versioning.history(owner, VersionedType.INSTRUCTION, id, null, 10)
        assertEquals(0 to emptyList(), before.publishedVersion to before.versions)
        assertEquals(0, before.draft!!.baseVersion)
        assertFailsWith<NotFoundException> { versioning.draft(editor, VersionedType.INSTRUCTION, id) }
        assertNull(service.getInstructionVersion(owner, id, 0))
        assertTrue(rows.keys.none { it.first == id })

        val saved = versioning.draft(owner, VersionedType.INSTRUCTION, id)
        val committed = versioning.commit(owner, VersionedType.INSTRUCTION, id, CommitRequest(saved.draft!!.rev))

        assertEquals(1, committed.version)
        val v1 = rows.getValue(id to 1)
        assertEquals(Triple(owner, "One line.", "One line."), Triple(v1.creator, v1.instructions, v1.name))
        val history = versioning.history(owner, VersionedType.INSTRUCTION, id, null, 10)
        assertEquals(listOf(1 to "CREATED"), history.versions.map { it.version to it.reason })
        assertNull(history.draft)
    }

    @Test
    fun `discarding a new instruction's draft deletes it`() = runTest {
        val id = service.newId()
        val started = versioning.startDraft(owner, VersionedType.INSTRUCTION, id, draft("One line."))

        versioning.discardDraft(owner, VersionedType.INSTRUCTION, id, started.draft!!.rev)

        assertFailsWith<NotFoundException> { versioning.history(owner, VersionedType.INSTRUCTION, id, null, 10) }
    }

    @Test
    fun `the list shows its owner a new instruction as version 0 with its draft, and nobody else`() = runTest {
        seed("one")
        val id = service.newId()
        versioning.startDraft(owner, VersionedType.INSTRUCTION, id, draft("One line.", name = "Analyst"))
        versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("two")))

        val listed = service.listInstructions(owner).instructions

        val new = listed.single { it.id == id }
        assertEquals(Triple(0, "Analyst", 0), Triple(new.version, new.name, new.draft!!.baseVersion))
        assertEquals(listOf(id, ins), listed.map { it.id })
        assertEquals(1, listed.single { it.id == ins }.draft!!.baseVersion)
        assertTrue(service.getCustomerInstructions(owner).instructions.none { it.id == id })
        assertTrue(service.listInstructions(editor).instructions.none { it.id == id })
        assertTrue(service.searchInstructions(owner, "").instructions.none { it.id == id })
    }

    @Test
    fun `a commit answers before the persona is generated, which then fills in the row`() = runTest {
        seed("one")
        val gate = CompletableDeferred<Unit>()
        val persona = GeneratedPersona("Ignored", "chart", "#123456", "Analysis", listOf("vc"))
        coEvery {
            executor.executeWithCustomerFailover<GeneratedPersona>(any(), any(), any(), any(), any(), any(), any())
        } coAnswers { gate.await(); persona }
        val saved = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, draft("two")))

        assertEquals(2, versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(saved.draft!!.rev)).version)

        assertEquals("Helper", rows.getValue(ins to 2).name)
        coVerify(exactly = 0) { instructionRepo.updatePersona(any(), any(), any()) }
        gate.complete(Unit)
        coVerify(timeout = 5_000) { instructionRepo.updatePersona(ins, 2, persona) }
    }
}
