package com.genflowly.service

import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.Instruction
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.repository.EntityVersionRepository.VersionRow
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** An instruction as a version keeps it: its name and its text. */
@Serializable
data class InstructionSnapshot(val name: String = "", val instruction: String = "") {
    fun toJson(): JsonElement = json.encodeToJsonElement(serializer(), this)

    companion object {
        private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

        fun of(instruction: Instruction) = InstructionSnapshot(instruction.name, instruction.instructions)

        fun from(snapshot: JsonElement): InstructionSnapshot = try {
            json.decodeFromJsonElement(serializer(), snapshot)
        } catch (e: Exception) {
            invalidInput(VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is not an instruction")
        }
    }
}

/**
 * Instructions in the versioning system. The published copy is the latest
 * row in Instructions (agents pin those numbers); a commit adds the next row.
 * The owner and people it's shared with to edit each keep a draft.
 */
class InstructionVersionAdapter(private val instructions: InstructionService) : VersionedAdapter {
    override val type = VersionedType.INSTRUCTION

    override suspend fun published(customerId: String, id: String): Published? {
        val (latest, role) = instructions.latestFor(customerId, id) ?: return null
        return Published(
            ownerId = latest.creator,
            version = latest.version ?: 1,
            snapshot = InstructionSnapshot.of(latest).toJson(),
            editable = role != ShareRole.VIEW,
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
    ): Publication {
        val draft = InstructionSnapshot.from(snapshot)
        requireInput(draft.instruction.isNotBlank(), InstructionMessage.INSTRUCTION_TEXT_BLANK)
        val current = published?.let { instructions.versionOf(id, it.version) }
            ?: invalidInput(VersionMessage.VERSION_ITEM_NOT_FOUND)
        val next = instructions.nextVersion(authorId, current, draft.name, draft.instruction, version)
        return Publication(
            items = listOf(instructions.versionPut(next)),
            snapshot = InstructionSnapshot.of(next).toJson(),
            afterCommit = { instructions.indexVersion(authorId, next, bearerToken) },
        )
    }

    override suspend fun render(customerId: String, snapshot: JsonElement): String {
        val shown = InstructionSnapshot.from(snapshot)
        return "${shown.name}\n\n${shown.instruction}"
    }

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
