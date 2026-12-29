package com.genflowly.service

import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.PartRepository

/** Which instructions and parts an account made itself; one that doesn't exist is nobody's. */
fun interface OwnItems {
    /** Those of [ids] that [customerId] created, [kind] being one of [KINDS]. Throws when it can't be read. */
    suspend fun of(customerId: String, kind: String, ids: Collection<String>): Set<String>

    companion object {
        const val INSTRUCTIONS = "instructions"
        const val PARTS = "parts"
        val KINDS = setOf(INSTRUCTIONS, PARTS)

        fun storedIn(instructions: InstructionRepository, parts: PartRepository) = OwnItems { customerId, kind, ids ->
            val creators = if (kind == PARTS) parts.creatorsOf(ids) else instructions.creatorsOf(ids)
            creators.filterValues { it == customerId }.keys
        }
    }
}
