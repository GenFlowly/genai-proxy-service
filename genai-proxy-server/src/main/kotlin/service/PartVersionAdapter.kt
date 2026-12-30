package com.genflowly.service

import com.genflowly.messages.PartMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.Part
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository.VersionRow
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** A part as a version keeps it: its name and its text. */
@Serializable
data class PartSnapshot(val name: String = "", val text: String = "") {
    fun toJson(): JsonElement = json.encodeToJsonElement(serializer(), this)

    companion object {
        private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

        fun of(part: Part) = PartSnapshot(part.name, part.text)

        fun from(snapshot: JsonElement): PartSnapshot = try {
            json.decodeFromJsonElement(serializer(), snapshot)
        } catch (e: Exception) {
            invalidInput(VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is not a part")
        }
    }
}

/**
 * Parts in the versioning system. The published copy is the latest row in
 * Parts (instructions pin those numbers); a commit adds the next row. The
 * creator and people it's shared with to edit each keep a draft. A new part
 * is its author's draft alone (version 0) until the first commit makes v1.
 * Each commit re-renders the instructions that follow the part before it
 * answers ([PartRenderCascade]).
 */
class PartVersionAdapter(
    private val parts: PartService,
    private val cascade: () -> PartRenderCascade? = { null },
) : VersionedAdapter {
    override val type = VersionedType.PART

    override suspend fun published(customerId: String, id: String): Published? {
        val (latest, access) = parts.latestFor(customerId, id)
            ?: return parts.unpublishedDraft(customerId, id)?.let {
                Published(ownerId = customerId, version = 0, snapshot = PartSnapshot().toJson(), editable = true)
            }
        return Published(
            ownerId = latest.creator,
            version = latest.version,
            snapshot = PartSnapshot.of(latest).toJson(),
            editable = access.role != ShareRole.VIEW,
            createdAt = latest.createdAt,
        )
    }

    override suspend fun publishedForSystem(id: String): Published? {
        val latest = parts.latest(id, consistent = true) ?: return null
        return Published(
            ownerId = latest.creator,
            version = latest.version,
            snapshot = PartSnapshot.of(latest).toJson(),
            editable = true,
            createdAt = latest.createdAt,
        )
    }

    override fun normalize(snapshot: JsonElement): JsonElement {
        val draft = PartSnapshot.from(snapshot)
        requireInput(draft.name.trim().length <= PartService.MAX_NAME_CHARS, PartMessage.PART_NAME_TOO_LONG, "max" to PartService.MAX_NAME_CHARS)
        requireInput(draft.text.length <= PartService.MAX_TEXT_CHARS, PartMessage.PART_TEXT_TOO_LONG, "max" to PartService.MAX_TEXT_CHARS)
        return draft.toJson()
    }

    override suspend fun publish(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String?,
    ): Publication = publication(authorId, id, published, snapshot, version, bearerToken)

    override suspend fun republish(authorId: String, id: String, published: Published, snapshot: JsonElement, version: Int, syncUpdatedAt: String?): Publication =
        publication(authorId, id, published, snapshot, version, bearerToken = null, syncUpdatedAt)

    private suspend fun publication(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String?,
        syncUpdatedAt: String? = null,
    ): Publication {
        val draft = PartSnapshot.from(snapshot)
        val next = when (published?.version) {
            null -> invalidInput(VersionMessage.VERSION_ITEM_NOT_FOUND)
            0 -> parts.firstRow(id, authorId, draft.name, draft.text)
            else -> parts.versionOf(id, published.version)?.let { parts.nextVersion(it, draft.name, draft.text, version).copy(syncUpdatedAt = syncUpdatedAt) }
                ?: invalidInput(VersionMessage.VERSION_ITEM_NOT_FOUND)
        }
        return Publication(
            items = listOf(parts.versionPut(next)),
            snapshot = PartSnapshot.of(next).toJson(),
            afterCommit = {
                parts.changed(id, next.creator)
                parts.indexVersion(authorId, next, bearerToken)
                cascade()?.run(id, version, authorId)
            },
        )
    }

    override suspend fun draftChanged(customerId: String, id: String) = parts.draftsChanged(customerId)

    override suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String): String {
        val shown = PartSnapshot.from(snapshot)
        return "${shown.name}\n\n${shown.text}"
    }

    /** Every version it had, each with its own number, so the numbers instructions pin stay the same. */
    override suspend fun legacyVersions(id: String, published: Published): List<VersionRow> =
        parts.allVersions(id).map { row ->
            VersionRow(
                version = row.version,
                ownerId = row.creator,
                authorId = row.creator,
                createdAt = row.createdAt ?: Instant.now().toString(),
                reason = VersionReason.BASELINE.name,
                snapshot = PartSnapshot.of(row).toJson().toString(),
            )
        }
}
