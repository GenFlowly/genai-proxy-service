package com.genflowly.service

import com.genflowly.models.Instruction

/** Whether a customer may read an instruction: what an agent of theirs may name in a step. */
fun interface InstructionAccess {
    suspend fun canRead(customerId: String, instruction: Instruction): Boolean
}
