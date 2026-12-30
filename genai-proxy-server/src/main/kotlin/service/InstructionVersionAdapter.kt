package com.genflowly.service

import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.FrozenPart
import com.genflowly.models.Instruction
import com.genflowly.models.InstructionBlock
import com.genflowly.models.InstructionBlocksJson
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository.VersionRow
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/**
 * An instruction as a version keeps it: its name, its blocks, and once
 * published the text they render to ([instruction]) and the part text each
 * part block rendered with ([frozen]). A draft's [instruction] is ignored
 * when it has [blocks]; a snapshot stored before blocks has none.
 */
@Serializable
data class InstructionSnapshot(
    val name: String = "",
    val instruction: String = "",
    val blocks: List<InstructionBlock>? = null,
    val frozen: Map<String, FrozenPart> = emptyMap(),
) {
    /** The blocks, one text block holding [instruction] when the snapshot has none. */
    val content: List<InstructionBlock> get() = blocks ?: listOf(TextBlock(instruction))

    fun hasParts(): Boolean = content.any { it is PartBlock }

    fun toJson(): JsonElement = json.encodeToJsonElement(serializer(), this)
        .let { if (blocks == null) JsonObject(it.jsonObject - BLOCKS) else it }

    /** What a commit compares: the name and the blocks. */
    fun comparable(): JsonElement = json.encodeToJsonElement(serializer(), InstructionSnapshot(name, blocks = content))
        .jsonObject.filterKeys { it == NAME || it == BLOCKS }.let(::JsonObject)

    companion object {
        private val json = InstructionBlocksJson.json
        private const val NAME = "name"
        private const val BLOCKS = "blocks"

        fun of(instruction: Instruction) =
            InstructionSnapshot(instruction.name, instruction.instructions, instruction.content, instruction.frozen)

        fun from(snapshot: JsonElement): InstructionSnapshot = try {
            json.decodeFromJsonElement(serializer(), snapshot)
        } catch (e: Exception) {
            invalidInput(VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is not an instruction")
        }
    }
}

/**
 * Instructions in the versioning system. The published copy is the latest
 * row in Instructions (agents pin those numbers); a commit adds the next row,
 * its blocks rendered into the text every reader uses. The owner and people
 * it's shared with to edit each keep a draft. A new instruction is its
 * author's draft alone (version 0) until the first commit makes v1.
 */
class InstructionVersionAdapter(private val instructions: InstructionService) : VersionedAdapter {
    override val type = VersionedType.INSTRUCTION

    override suspend fun published(customerId: String, id: String): Published? {
        val (latest, role) = instructions.latestFor(customerId, id)
            ?: return instructions.unpublishedDraft(customerId, id)?.let {
                Published(ownerId = customerId, version = 0, snapshot = InstructionSnapshot().toJson(), editable = true)
            }
        return Published(
            ownerId = latest.creator,
            version = latest.version ?: 1,
            snapshot = InstructionSnapshot.of(latest).toJson(),
            editable = role != ShareRole.VIEW,
            createdAt = latest.createdAt,
        )
    }

    override suspend fun publishedForSystem(id: String): Published? {
        val latest = instructions.latestRow(id) ?: return null
        return Published(
            ownerId = latest.creator,
            version = latest.version ?: 1,
            snapshot = InstructionSnapshot.of(latest).toJson(),
            editable = true,
            createdAt = latest.createdAt,
        )
    }

    override fun normalize(snapshot: JsonElement): JsonElement {
        val draft = InstructionSnapshot.from(snapshot)
        requireInput(draft.name.length <= MAX_NAME_CHARS, VersionMessage.VERSION_DRAFT_INVALID, "problem" to "the name is too long")
        return draft.toJson()
    }

    override suspend fun publish(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String?,
    ): Publication = publication(authorId, id, published, snapshot, version, bearerToken, rerender = false)

    override suspend fun republish(authorId: String, id: String, published: Published, snapshot: JsonElement, version: Int, syncUpdatedAt: String?): Publication =
        publication(authorId, id, published, snapshot, version, bearerToken = null, rerender = true, syncUpdatedAt)

    /**
     * The writes that publish [snapshot] as [version]: the next Instructions
     * row, the parts its new part boxes make and the followers index. A
     * [rerender] (the system's) renders whatever parts it places and is not
     * indexed for search, nor does it refresh the persona.
     */
    private suspend fun publication(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String?,
        rerender: Boolean,
        syncUpdatedAt: String? = null,
    ): Publication {
        val draft = InstructionSnapshot.from(snapshot)
        val current = when (published?.version) {
            null -> invalidInput(VersionMessage.VERSION_ITEM_NOT_FOUND)
            0 -> null
            else -> instructions.versionOf(id, published.version) ?: invalidInput(VersionMessage.VERSION_ITEM_NOT_FOUND)
        }
        val base = current?.let(InstructionSnapshot::of)
        if (draft.blocks == null && base?.hasParts() == true) conflict(InstructionMessage.INSTRUCTION_HAS_PARTS)
        val composed = instructions.compose(authorId, id, draft.content, base, system = rerender, owner = published?.ownerId)
        requireInput(composed.text.isNotBlank(), InstructionMessage.INSTRUCTION_TEXT_BLANK)
        val next = current?.let { instructions.nextVersion(authorId, it, draft.name, composed, version).copy(syncUpdatedAt = syncUpdatedAt) }
            ?: instructions.firstVersion(authorId, id, draft.name, composed)
        val snapshotText = InstructionSnapshot.of(next).toJson()
        requireInput(snapshotText.toString().length <= VersioningService.MAX_SNAPSHOT_CHARS, VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is too large")
        return Publication(
            items = composed.writes + instructions.versionPut(next) + instructions.followerChanges(id, base?.content.orEmpty(), composed.blocks),
            snapshot = snapshotText,
            afterCommit = {
                if (!rerender) {
                    instructions.indexVersion(authorId, next, bearerToken)
                    instructions.indexNewParts(authorId, composed, bearerToken)
                    instructions.refreshPersonaAsync(authorId, id, version, next.instructions)
                }
                instructions.changed(id)
            },
        )
    }

    override suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String): String {
        val shown = InstructionSnapshot.from(snapshot)
        return "${shown.name}\n\n${shown.instruction}"
    }

    override fun comparable(snapshot: JsonElement): JsonElement = InstructionSnapshot.from(snapshot).comparable()

    override suspend fun draftChanged(customerId: String, id: String) = instructions.draftsChanged(customerId)

    override fun restorable(snapshot: JsonElement): JsonElement =
        InstructionSnapshot.from(snapshot).let { it.copy(blocks = it.content) }.toJson()

    /** Every version it had, each with its own number, so the numbers agents pin stay the same. */
    override suspend fun legacyVersions(id: String, published: Published): List<VersionRow> =
        instructions.allVersions(id).map { row ->
            VersionRow(
                version = row.version ?: 1,
                ownerId = row.creator,
                authorId = row.creator,
                createdAt = row.createdAt ?: Instant.now().toString(),
                reason = VersionReason.BASELINE.name,
                snapshot = InstructionSnapshot.of(row).toJson().toString(),
            )
        }

    private companion object {
        const val MAX_NAME_CHARS = 200
    }
}
