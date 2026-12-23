package com.genflowly.models.api

import com.genflowly.models.InstructionBlock
import kotlinx.serialization.Serializable

/** POST /instruction/draft: a new instruction, its author's draft alone until its first commit. */
@Serializable
data class CreateInstructionDraftRequest(
    val name: String? = null,
    val blocks: List<InstructionBlock>? = null,
)

@Serializable
data class CreateInstructionRequest(
    /** The text, when [blocks] isn't sent: one text block. */
    val instruction: String = "",
    val instructionName: String? = null,
    val existingInstructionId: String? = null,
    /** The content; an instruction that has part blocks can only be saved with them. */
    val blocks: List<InstructionBlock>? = null,
)
