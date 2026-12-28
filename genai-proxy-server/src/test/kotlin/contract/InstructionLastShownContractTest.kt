package com.genflowly.contract

import com.genflowly.DynamoDBConstants.INSTRUCTION_TABLE
import com.genflowly.models.FrozenPart
import com.genflowly.models.Instruction
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.repository.InstructionRepository
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** What an instruction's versions last rendered a part as, on DynamoDB Local (UA-838). */
@Tag("contract")
class InstructionLastShownContractTest {
    private val instructions = InstructionRepository(DynamoDbLocal.client, KotlinLogging.logger("InstructionLastShownContractTest"))

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(INSTRUCTION_TABLE)

    private suspend fun seed(id: String, version: Int, text: String, shown: FrozenPart? = null) = instructions.saveInstruction(
        Instruction(
            id, "CU-A", "Analyst", text, version = version,
            blocks = listOfNotNull(TextBlock(text), shown?.let { PartBlock("PRT-1") }),
            frozen = shown?.let { mapOf("PRT-1" to it) }.orEmpty(),
        )
    )

    @Test
    fun `the newest version that placed the part answers, however many came after it, and no other instruction does`() = runBlocking {
        val long = "x".repeat(250_000)
        seed("INS-1", 1, "one", FrozenPart("Tone", 1, "Be kind."))
        seed("INS-1", 2, "two", FrozenPart("Tone", 2, "Be kinder."))
        (3..9).forEach { seed("INS-1", it, long) }
        seed("INS-2", 1, "other")

        assertEquals(FrozenPart("Tone", 2, "Be kinder."), instructions.lastShown("INS-1", "PRT-1"))
        assertNull(instructions.lastShown("INS-1", "PRT-2"))
        assertNull(instructions.lastShown("INS-2", "PRT-1"))
        assertNull(instructions.lastShown("INS-nowhere", "PRT-1"))
        assertNull(instructions.lastShown("", "PRT-1"))
    }
}
