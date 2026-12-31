
package com.genflowly.models

import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient

@Serializable
data class Instruction(
    val id: String,
    val creator: String,
    val name: String,
    val instructions: String,
    val version: Int? = null,
    val icon: String? = null,
    val color: String? = null,
    val tags: List<String>? = null,
    val category: String? = null,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    /** This version's text is in the vector DB (stamped by the encoding-server store step). */
    @Transient val syncedWithVectorDb: Boolean = false,
    /** What [instructions] was rendered from; null when it is one text block holding [instructions]. */
    val blocks: List<InstructionBlock>? = null,
    /** The part text each part block rendered with, by part id. */
    val frozen: Map<String, FrozenPart> = emptyMap(),
    /** The Mac app's own id of an instruction it made offline; kept on v1 only. */
    val syncClientId: String? = null,
    /** The time the Build sync shows this version with, when an edit pushed by a Mac made it; else [createdAt]. */
    @Transient val syncUpdatedAt: String? = null,
) {
    /** The blocks, one text block holding [instructions] when it has no others. */
    val content: List<InstructionBlock> get() = blocks ?: listOf(TextBlock(instructions))
}
