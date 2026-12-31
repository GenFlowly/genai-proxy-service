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

/** What an instruction's versions last rendered a part as, on DynamoDB Local (UA-838). */
@Tag("contract")
class InstructionLastShownContractTest {
    private val instructions = InstructionRepository(DynamoDbLocal.client, KotlinLogging.logger("InstructionLastShownContractTest"))

    @BeforeTest
    fun setUp() = DynamoDbLocal.recreate(INSTRUCTION_TABLE)

    private suspend fun seed(id: String, version: Int, text: String, vararg shown: Pair<String, FrozenPart>) = instructions.saveInstruction(
        Instruction(id, "CU-A", "Analyst", text, version = version, blocks = listOf(TextBlock(text)) + shown.map { PartBlock(it.first) }, frozen = shown.toMap())
    )

    @Test
    fun `the newest version that placed each part answers, however many came after it, and no other instruction does`() = runBlocking {
        val long = "x".repeat(250_000)
        val cite = FrozenPart("Cite", 1, "Cite.")
        seed("INS-1", 1, "one", "PRT-1" to FrozenPart("Tone", 1, "Be kind."), "PRT-2" to cite)
        seed("INS-1", 2, "two", "PRT-1" to FrozenPart("Tone", 2, "Be kinder."))
        (3..9).forEach { seed("INS-1", it, long) }
        seed("INS-2", 1, "other")

        assertEquals(mapOf("PRT-1" to FrozenPart("Tone", 2, "Be kinder."), "PRT-2" to cite), instructions.lastShown("INS-1", setOf("PRT-1", "PRT-2", "PRT-3")))
        assertEquals(mapOf("PRT-2" to cite), instructions.lastShown("INS-1", setOf("PRT-2")))
        assertEquals(emptyMap(), instructions.lastShown("INS-1", setOf("PRT-3")))
        for (id in listOf("INS-2", "INS-nowhere", "")) assertEquals(emptyMap(), instructions.lastShown(id, setOf("PRT-1")), id)
    }
}
