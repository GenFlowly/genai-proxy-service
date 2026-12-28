package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.HelperMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.api.UpsertHelperRequest
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * A helper may name only an instruction its owner may read: their own, a System one, or one
 * shared with them (UA-691). Another account's instruction answers HELPER_INSTRUCTION_NOT_FOUND,
 * the same as one that doesn't exist, whatever version is asked for.
 */
class HelperInstructionAccessTest {

    private val shared = mutableSetOf<String>()
    private val f = AgentSpecFixture(instructionAccess = InstructionAccess { _, instructionId, _ -> instructionId in shared })
    private val helpers get() = f.helperService

    init {
        f.addInstruction("CU1", "INS-MINE", "Mine", "my text")
        f.addInstruction("CU2", "INS-THEIRS", "Theirs", "their secret text", version = 1)
        f.addInstruction("CU2", "INS-THEIRS", "Theirs", "their secret text v2", version = 2)
        f.addInstruction(SYSTEM_GRAPH_OWNER, "INS-SYSTEM", "System", "system text")
    }

    private fun req(instructionId: String?, version: Int? = null, name: String = "Reader") =
        UpsertHelperRequest(name = name, description = "reads", instructionId = instructionId, instructionVersion = version)

    private suspend fun assertNotFound(block: suspend () -> Unit) {
        val e = assertFailsWith<InvalidInputException> { block() }
        assertEquals(HelperMessage.HELPER_INSTRUCTION_NOT_FOUND, e.serverMessage)
    }

    @Test
    fun `a helper can't name another account's instruction, at any version, as for one that doesn't exist`() = runTest {
        assertNotFound { helpers.createHelper("CU1", req("INS-THEIRS")) }
        assertNotFound { helpers.createHelper("CU1", req("INS-THEIRS", version = 1)) }
        assertNotFound { helpers.createHelper("CU1", req("INS-THEIRS", version = 9)) }
        assertNotFound { helpers.createHelper("CU1", req("INS-NOWHERE")) }
        assertNotFound { helpers.createHelper("CU1", req("INS-NOWHERE", version = 1)) }
        assertEquals(emptyList(), helpers.listHelpers("CU1").filter { it.instructionId != null })
    }

    @Test
    fun `a helper can't be changed to name another account's instruction`() = runTest {
        val mine = helpers.createHelper("CU1", req("INS-MINE"))

        assertNotFound { helpers.updateHelper("CU1", mine.id, req("INS-THEIRS")) }
        assertEquals("INS-MINE", f.helpers.getValue("CU1" to mine.id).instructionId)
    }

    @Test
    fun `a helper names its owner's, a System or a shared instruction`() = runTest {
        assertEquals("INS-MINE", helpers.createHelper("CU1", req("INS-MINE", name = "A")).instructionId)
        assertEquals("INS-SYSTEM", helpers.createHelper("CU1", req("INS-SYSTEM", name = "B")).instructionId)
        shared += "INS-THEIRS"
        assertEquals("INS-THEIRS", helpers.createHelper("CU1", req("INS-THEIRS", version = 2, name = "C")).instructionId)
    }

    @Test
    fun `a helper that keeps the instruction it had saves after the instruction stops being shared`() = runTest {
        shared += "INS-THEIRS"
        val reader = helpers.createHelper("CU1", req("INS-THEIRS", version = 1))
        shared.clear()

        val renamed = helpers.updateHelper("CU1", reader.id, req("INS-THEIRS", version = 1, name = "Renamed"))
        assertEquals("Renamed", renamed.name)
        assertNotFound { helpers.updateHelper("CU1", reader.id, req("INS-THEIRS", version = 2)) }
    }

    @Test
    fun `a System helper may name any instruction`() = runTest {
        assertEquals("INS-THEIRS", helpers.createHelper(SYSTEM_GRAPH_OWNER, req("INS-THEIRS", name = "Sys")).instructionId)
    }
}
