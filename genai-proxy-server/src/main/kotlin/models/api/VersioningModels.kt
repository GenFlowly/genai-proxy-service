package com.genflowly.models.api

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/** One version, without its contents. */
@Serializable
data class VersionSummary(
    val version: Int,
    val createdAt: String,
    val authorId: String,
    /** The author's username, when they have one. */
    val authorName: String? = null,
    /** [com.genflowly.models.VersionReason] name. */
    val reason: String,
    val message: String? = null,
    /** What the reason needs: the version restored or forked from, the conversation learned from. */
    val details: Map<String, String> = emptyMap(),
)

/** The caller's draft of an item, without its contents. */
@Serializable
data class DraftSummary(
    val baseVersion: Int,
    /** Names this save of the draft, to send back with the next change: a new number each time, not a count. */
    val rev: Long,
    val updatedAt: String,
    val restoredFrom: Int? = null,
)

/** That the caller has a draft of a listed item: what it started from (0: the item has no version yet) and when it was saved. */
@Serializable
data class DraftInfo(
    val baseVersion: Int,
    val updatedAt: String,
)

/** A new item's id, its author's draft started. */
@Serializable
data class CreatedDraftResponse(
    val id: String,
)

/** GET .../versions: newest first. */
@Serializable
data class VersionHistoryResponse(
    val type: String,
    val entityId: String,
    /** The version chats and the apps run. */
    val publishedVersion: Int,
    val versions: List<VersionSummary>,
    /** Pass as `before` for the next page; null when there is none. */
    val nextBefore: Int? = null,
    val draft: DraftSummary? = null,
)

/** GET .../versions/{version}: one version with its contents. */
@Serializable
data class VersionDetailResponse(
    val summary: VersionSummary,
    /** The item as it was, in the shape its editor holds it. */
    val snapshot: JsonElement,
    /** The item as text, for comparing two versions line by line. */
    val text: String,
)

/** GET .../draft and the result of saving or restoring one. */
@Serializable
data class DraftResponse(
    val publishedVersion: Int,
    /** Null when the caller has no draft: they edit the published version. */
    val draft: DraftSummary? = null,
    val snapshot: JsonElement? = null,
    /** The draft started before [publishedVersion], but only parts re-rendered since: it commits onto it. */
    val rebaseable: Boolean = false,
)

/** PUT .../draft. [rev] is the draft it replaces (null when there was none). */
@Serializable
data class SaveDraftRequest(
    val baseVersion: Int,
    val rev: Long? = null,
    val snapshot: JsonElement,
)

/** POST .../commit: commits the caller's draft at [rev]. */
@Serializable
data class CommitRequest(
    val rev: Long,
    val message: String? = null,
)

@Serializable
data class CommitResponse(
    val version: Int,
)

/** POST .../restore: puts [version] into the caller's draft, replacing the one at [rev]. */
@Serializable
data class RestoreRequest(
    val version: Int,
    val rev: Long? = null,
)
