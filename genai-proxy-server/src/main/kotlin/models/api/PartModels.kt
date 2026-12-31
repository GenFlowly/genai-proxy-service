package com.genflowly.models.api

import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import kotlinx.serialization.Serializable

@Serializable
data class PartResponse(
    val id: String,
    val version: Int,
    val name: String,
    val text: String,
    val role: ShareRole,
    /** The creator's customer id for the creator themselves; "" for everyone else, who get [creatorName]. */
    val creatorId: String,
    val creatorName: String? = null,
    val visibility: PartVisibility,
    val createdAt: String? = null,
    val updatedAt: String? = null,
    /** On the list: the caller's draft. With [version] 0 the part is only that draft. */
    val draft: DraftInfo? = null,
)

@Serializable
data class PartListResponse(
    val parts: List<PartResponse>,
    /** Pass as `cursor` for the next page; null on the last one. */
    val nextCursor: String? = null,
)

/** POST /parts/share: shares [partId] with [targetCustomerId] (PUBLIC: the Library). */
@Serializable
data class CreatePartShareRequest(
    val partId: String,
    val targetCustomerId: String,
    val role: ShareRole = ShareRole.VIEW,
)

/** GET /parts/search: the matches, best first (keyword matches of parts not yet indexed ahead of the rest). */
@Serializable
data class PartSearchResponse(
    val parts: List<PartResponse>,
    /** How the search ran: hybrid, semantic_only or keyword_only. Null for a list, and where the engine does not say. */
    val mode: String? = null,
    /** The code of a message about how it ran (SEARCH_KEYWORD_ONLY); null when there is nothing to say. */
    val notice: String? = null,
)

/** POST /part/draft: a new part, its author's draft alone until its first commit. */
@Serializable
data class CreatePartDraftRequest(
    val name: String? = null,
    val text: String? = null,
)

/** POST /part: v1 of a new part; [fromInstructionId] when it is made from text selected in that instruction. */
@Serializable
data class CreatePartRequest(
    val name: String,
    val text: String,
    val fromInstructionId: String? = null,
)
