package com.genflowly.models.api

import com.genflowly.models.InstructionBlock
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import kotlinx.serialization.Serializable

@Serializable
data class InstructionResponse(
    val id: String,
    val version: Int,
    val name: String,
    /** The text every reader uses: [blocks] rendered. */
    val instruction: String,
    val icon: String? = null,
    val color: String? = null,
    val tags: List<String>? = null,
    val category: String? = null,
    val role: ShareRole = ShareRole.OWNER,
    /** When this version was saved. Null for versions saved before timestamps were kept. */
    val createdAt: String? = null,
    val blocks: List<InstructionBlock> = emptyList(),
    /** One per part block, as the caller sees that part. */
    val parts: List<InstructionPartResponse> = emptyList(),
    /** On the list: the caller's draft. With [version] 0 the instruction is only that draft. */
    val draft: DraftInfo? = null,
)

/** A part box as the reader sees it, so a client can draw it without asking for the part. */
@Serializable
data class InstructionPartResponse(
    val partId: String,
    /** The part's name; the name it rendered with when the reader can't see it. */
    val name: String,
    /** Null when [unavailable]. */
    val creatorName: String? = null,
    val visibility: PartVisibility? = null,
    val role: ShareRole? = null,
    /** The block's: the version it is pinned to, or null when it follows the latest. */
    val version: Int? = null,
    /** The part version this instruction version rendered with. */
    val renderedVersion: Int? = null,
    /** Null when [unavailable]. */
    val latestVersion: Int? = null,
    /** The reader can't see the part (not shared with them, or deleted): [text] is the text it rendered with. */
    val unavailable: Boolean = false,
    /** The part text this instruction version rendered with. */
    val text: String = "",
)
