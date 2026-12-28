package com.genflowly.service

import com.genflowly.messages.InvalidInputException
import com.genflowly.models.CustomerProfile
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.ShareRow
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** F-06 (UA-684): an instruction's shares follow [SharePolicy]; its creator owns them, never a share row. */
class InstructionShareRoleTest {
    private val ins = "INS-1"
    private val owner = "CU-OWNER"
    private val editor = "CU-EDITOR"
    private val target = "CU-TARGET"
    private val public = "PUBLIC"

    private val instructionRepo = mockk<InstructionRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val resolver = mockk<SharedUsersResolver>(relaxed = true)
    private val service = InstructionService(
        instructionRepo, shareRepo, mockk(relaxed = true), resolver, mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList())
    )
    private val shares = mutableListOf<ShareRow>()

    @BeforeTest
    fun setUp() {
        coEvery { instructionRepo.getLatestInstructionVersion(ins) } returns 1
        coEvery { instructionRepo.getInstruction(ins, 1) } returns Instruction(id = ins, creator = owner, name = "Helper", instructions = "be helpful", version = 1)
        coEvery { shareRepo.getShareRowsForEntity(ins) } answers { shares.toList() }
        coEvery { shareRepo.getSharesForEntity(ins) } answers { shares.map { it.sharedWith to it.role } }
        resolver.answersRoles { shares.map { it.sharedWith to it.role } }
        coEvery { resolver.getUsersWithSharedEntity(ins) } answers {
            shares.map { CustomerProfile(customerId = it.sharedWith, sub = "", client = "", role = it.role) }
        }
        coEvery { resolver.mayShareWith(any(), any()) } returns true
        shares += ShareRow(editor, ShareRole.EDIT, owner)
    }

    private fun assertNoShareWritten() = coVerify(exactly = 0) { shareRepo.shareEntityWithCustomer(any(), any(), any(), any()) }

    @Test
    fun `OWNER is refused for the creator and a collaborator alike`() = runTest {
        assertFailsWith<InvalidInputException> { service.shareInstruction(ins, target, owner, ShareRole.OWNER) }
        assertFailsWith<InvalidInputException> { service.shareInstruction(ins, target, editor, ShareRole.OWNER) }
        assertNoShareWritten()
    }

    @Test
    fun `a collaborator can't share it with everyone or grant EDIT`() = runTest {
        assertFailsWith<InstructionForbiddenException> { service.shareInstruction(ins, public, editor, ShareRole.VIEW) }
        assertFailsWith<InstructionForbiddenException> { service.shareInstruction(ins, target, editor, ShareRole.EDIT) }
        assertNoShareWritten()
    }

    @Test
    fun `EDIT through the public share makes no collaborator`() = runTest {
        shares += ShareRow(public, ShareRole.EDIT, owner)
        assertFailsWith<InstructionForbiddenException> { service.shareInstruction(ins, target, "CU-PASSERBY", ShareRole.VIEW) }
        assertFailsWith<InstructionForbiddenException> { service.unshareInstruction(ins, editor, "CU-PASSERBY") }
        assertNoShareWritten()
        coVerify(exactly = 0) { shareRepo.unshareEntityWithCustomer(any(), any()) }
    }

    @Test
    fun `a collaborator adds a person as VIEW and can't remove the public share or someone the creator added`() = runTest {
        service.shareInstruction(ins, target, editor, ShareRole.VIEW)
        coVerify { shareRepo.shareEntityWithCustomer(ins, target, editor, ShareRole.VIEW) }

        shares += ShareRow(public, ShareRole.VIEW, owner)
        shares += ShareRow("CU-OTHER", ShareRole.VIEW, owner)
        assertFailsWith<InstructionForbiddenException> { service.unshareInstruction(ins, public, editor) }
        assertFailsWith<InstructionForbiddenException> { service.unshareInstruction(ins, "CU-OTHER", editor) }
        coVerify(exactly = 0) { shareRepo.unshareEntityWithCustomer(any(), any()) }
    }

    @Test
    fun `the public share is VIEW only, the creator's included, and one stored as EDIT reads as VIEW (F-06 follow-up)`() = runTest {
        assertFailsWith<InstructionForbiddenException> { service.shareInstruction(ins, public, owner, ShareRole.EDIT) }
        assertNoShareWritten()
        shares += ShareRow(public, ShareRole.EDIT, owner)
        assertEquals(ShareRole.VIEW, service.getInstructionVersion("CU-PASSERBY", ins, 1)?.role)
    }

    @Test
    fun `the creator shares with everyone and grants EDIT`() = runTest {
        service.shareInstruction(ins, public, owner, ShareRole.VIEW)
        service.shareInstruction(ins, target, owner, ShareRole.EDIT)
        coVerify { shareRepo.shareEntityWithCustomer(ins, public, owner, ShareRole.VIEW) }
        coVerify { shareRepo.shareEntityWithCustomer(ins, target, owner, ShareRole.EDIT) }
    }
}
