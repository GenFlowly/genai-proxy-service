package com.genflowly.service

import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.di.AppScope
import com.genflowly.models.Instruction
import com.genflowly.models.NewPartBlock
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionedType
import com.genflowly.models.api.CommitRequest
import com.genflowly.models.api.SaveDraftRequest
import com.genflowly.providers.EncodingServerClient
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.InstructionRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A part made from a new part box in an instruction is indexed for search
 * as one made on its own is: after the save that makes it, on its author's
 * token, never without one.
 */
class InstructionNewPartIndexTest {

    private val owner = "CU1"
    private val ins = "INS-1"

    private val rows = sortedMapOf<Pair<String, Int>, Instruction>(compareBy<Pair<String, Int>> { it.first }.thenBy { it.second })
    private val parts = FakePartStore()
    private val builder = InstructionRepository(mockk(relaxed = true), mockk(relaxed = true))
    private val store = FakeVersionStore(onPut = { table, item ->
        if (!parts.onPut(table, item) && table == INSTRUCTION_TABLE) {
            builder.itemToInstruction(item)!!.let { rows[it.id to it.version!!] = it }
        }
    })
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any(), any()) } answers {
            rows.keys.filter { it.first == firstArg<String>() }.maxOfOrNull { it.second }
        }
        coEvery { repo.getInstruction(any(), any(), any()) } answers { rows[firstArg<String>() to secondArg<Int>()] }
        coEvery { repo.listInstructionVersions(any()) } answers { rows.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.instructionPut(any()) } answers { builder.instructionPut(firstArg()) }
    }
    private val profiles = mockk<CustomerProfileRepository>(relaxed = true).also {
        coEvery { it.getAIConfigPreferences(any()) } returns null
    }
    private val blocks = mockk<BlockService>(relaxed = true).also {
        coEvery { it.isBlockedEitherWay(any(), any()) } returns false
        coEvery { it.relatedCustomerIds(any()) } returns emptySet()
    }
    private val encoding = mockk<EncodingServerClient>(relaxed = true)
    private val partService = PartService(
        parts.repo, parts.shareRepo, blocks, ContentFilter(emptyList()), profiles, store.repo,
        encoding = encoding, entitlements = entitlementServiceWith(), appScope = AppScope(),
    )
    private val service = InstructionService(
        instructionRepo, mockk(relaxed = true), profiles, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), encoding, mockk(relaxed = true), AppScope(),
        entitlementServiceWith(), blocks, ContentFilter(emptyList()), store.repo, parts = partService,
    )
    private val versioning = VersioningService(store.repo, null, listOf(InstructionVersionAdapter(service), PartVersionAdapter(partService)))

    private suspend fun commitNewPart(token: String?): String {
        rows[ins to 1] = Instruction(ins, owner, "Analyst", "Be brief.", version = 1, createdAt = "2026-12-01T00:00:00Z")
        val snapshot = InstructionSnapshot("Analyst", blocks = listOf(TextBlock("Be brief."), NewPartBlock("Tone", "Be warm."))).toJson()
        val saved = versioning.saveDraft(owner, VersionedType.INSTRUCTION, ins, SaveDraftRequest(1, null, snapshot))
        versioning.commit(owner, VersionedType.INSTRUCTION, ins, CommitRequest(saved.draft!!.rev), bearerToken = token)
        return parts.rows.values.single().id
    }

    @Test
    fun `a part made by a new part box in a commit is indexed on the author's token`() = runTest {
        val made = commitNewPart("tok")

        coVerify(timeout = 5_000) {
            encoding.encodePart(match { it.data.partId == made && it.data.version == 1 && it.data.name == "Tone" && it.data.text == "Be warm." }, "tok")
        }
    }

    @Test
    fun `a part made by a new part box when an instruction is created is indexed on the author's token`() = runTest {
        val created = service.createInstruction(
            owner, "Analyst", "", existingInstructionId = null, bearerToken = "tok",
            blocks = listOf(TextBlock("Be brief."), NewPartBlock("Citations", "Cite every claim.")),
        )
        val made = parts.rows.values.single()

        assertEquals(owner, made.creator)
        assertEquals(made.id, created.parts.single().partId)
        coVerify(timeout = 5_000) { encoding.encodePart(match { it.data.partId == made.id && it.data.name == "Citations" }, "tok") }
    }

    @Test
    fun `without a token nothing is indexed`() = runTest {
        commitNewPart(null)
        Thread.sleep(200)

        coVerify(exactly = 0) { encoding.encodePart(any(), any()) }
    }
}
