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
    /** On the list: how many of the caller's chats used it. */
    val usageCount: Int? = null,
    /** On the list: when the caller last used it in a new chat. */
    val lastUsedAt: String? = null,
)

/** A part box as the reader sees it, so a client can draw it without asking for the part. */
@Serializable
data class InstructionPartResponse(
    val partId: String,
    /** The part's name; the name it rendered with when the reader can't see it. */
    val name: String,
    /**
     * The creator's username, also when [unavailable] while the part still
     * exists; null when it's [deleted] or a block stands between the reader
     * and its creator.
     */
    val creatorName: String? = null,
    val visibility: PartVisibility? = null,
    val role: ShareRole? = null,
    /** The block's: the version it is pinned to, or null when it follows the latest. */
    val version: Int? = null,
    /** The part version this instruction version rendered with. */
    val renderedVersion: Int? = null,
    /** Null when [unavailable]. */
    val latestVersion: Int? = null,
    /** The reader can't see the part (not shared with them, or deleted): [name] and [text] are what it rendered with. */
    val unavailable: Boolean = false,
    /** The part no longer exists (and is [unavailable]), or a draft names one the reader can't see. */
    val deleted: Boolean = false,
    /** The part text this instruction version rendered with. */
    val text: String = "",
)

/** GET /parts/{id}/followers: the instructions that place the part, as the caller sees them. */
@Serializable
data class PartFollowersResponse(
    val followers: List<PartFollowerEntry>,
    /** How many the caller can't see. */
    val hidden: Int,
    /** The ones the caller can see whose re-render to the part's latest was refused. */
    val failed: List<PartFollowerFailure>,
)

@Serializable
data class PartFollowerEntry(
    val instructionId: String,
    val name: String,
    /** "latest" or "pinned". */
    val mode: String,
    val pinnedVersion: Int? = null,
)

@Serializable
data class PartFollowerFailure(
    val instructionId: String,
    val name: String,
    /** The refusal's message code, e.g. CONTENT_BLOCKED. */
    val code: String,
)
