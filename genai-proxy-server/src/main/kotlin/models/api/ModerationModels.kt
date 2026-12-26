package com.genflowly.models.api

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNames

@Serializable
enum class ReportedEntityType { CONVERSATION, INSTRUCTION, PART }

@Serializable
enum class ReportReason { SPAM, HARASSMENT, HATE, SEXUAL, VIOLENCE, ILLEGAL, OTHER }

@Serializable
enum class ReportStatus { OPEN, RESOLVED }

@Serializable
enum class ReportResolution { DISMISSED, MADE_PRIVATE, RESOLVED }

@Serializable
enum class ReportAction { DISMISS, MAKE_PRIVATE, RESOLVE }

@Serializable
data class CreateContentReportRequest(
    val entityType: ReportedEntityType,
    val entityId: String,
    val messageId: String? = null,
    val reason: ReportReason,
    val details: String? = null
)

@Serializable
data class CreateContentReportResponse(
    /** False when this person had already reported the item; the first report stands. */
    val created: Boolean
)

/**
 * Who owns an item shared with the caller, which the Report and Block actions name.
 * The owner's id and [ownerUsername] go only to someone it is shared with directly;
 * a public-link reader gets the display name, and [ownerCustomerId] is the item's
 * stand-in (`item:<ENTITY_TYPE>:<entityId>`), which installed apps read as required
 * and send back to block and unblock. Apps block by the item
 * ([CreateBlockRequest.entityType] and [CreateBlockRequest.entityId]).
 */
@Serializable
data class SharedItemOwnerResponse(
    val ownerCustomerId: String,
    val ownerUsername: String? = null,
    val ownerName: String? = null,
    /** False for items with no person behind them, such as System instructions. */
    val canBlock: Boolean,
    /** True when the item was shared with the caller directly, so it can leave their list. A public item can't. */
    val canRemove: Boolean,
    val alreadyReported: Boolean
)

/**
 * POST /blocks: the person to block ([targetCustomerId]; installed apps send it as
 * `customerId`), or an item the caller can see whose owner the server blocks, named
 * by [entityType] and [entityId] or by the item's stand-in in [targetCustomerId].
 */
@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CreateBlockRequest(
    @JsonNames("customerId") val targetCustomerId: String? = null,
    val entityType: ReportedEntityType? = null,
    val entityId: String? = null,
)

/**
 * One block in GET /blocks. A block made from an item ([entityType],
 * [entityId]: a public link, say) carries no [username], and its [customerId]
 * is the item's stand-in (`item:<ENTITY_TYPE>:<entityId>`), not the person's
 * id, which the blocker was never shown; it is lifted with
 * DELETE /blocks?entityType&entityId or DELETE /blocks/{stand-in}.
 */
@Serializable
data class BlockedUserResponse(
    val customerId: String,
    val username: String? = null,
    val name: String? = null,
    val blockedAt: String,
    val entityType: ReportedEntityType? = null,
    val entityId: String? = null,
)

@Serializable
data class ContentReportResponse(
    val entityId: String,
    val entityType: ReportedEntityType,
    val messageId: String? = null,
    val title: String? = null,
    val ownerCustomerId: String? = null,
    val ownerUsername: String? = null,
    val reporterCustomerId: String,
    val reporterUsername: String? = null,
    val reason: ReportReason,
    val details: String? = null,
    val contentSnapshot: String,
    val status: ReportStatus,
    val createdAt: String,
    val resolvedAt: String? = null,
    val resolvedBy: String? = null,
    val resolution: ReportResolution? = null,
    val resolutionNote: String? = null
)

@Serializable
data class ListContentReportsResponse(
    val reports: List<ContentReportResponse>,
    val nextCursor: String? = null,
    val openCount: Int
)

@Serializable
data class ResolveContentReportRequest(
    val action: ReportAction,
    val note: String? = null
)
