package com.genflowly.service

import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.invalidInput
import com.genflowly.messages.requireInput
import com.genflowly.models.VersionedType
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.repository.MemoryHistory
import com.genflowly.repository.MemoryOp
import com.genflowly.repository.MemoryOpKind
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.MemorySnapshot
import java.time.Instant
import kotlinx.serialization.json.JsonElement

/**
 * Memories in the versioning system. The published copy is the memory's own
 * row; every change (an edit, a move, one the system learned) is a version
 * of its text and where it applies. Only its owner sees or edits it. A
 * commit here bypasses the repository's writes, so it logs its own sync
 * operation ([ops]) once committed.
 */
class MemoryVersionAdapter(
    private val memories: MemoryService,
    private val repository: MemoryRepository,
    private val ops: MemoryOpLog? = null,
) : VersionedAdapter {
    override val type = VersionedType.MEMORY

    override suspend fun published(customerId: String, id: String): Published? {
        val memory = try {
            memories.versionedMemory(customerId, id)
        } catch (e: MemoryNotFoundException) {
            return null
        }
        return Published(
            ownerId = customerId,
            version = memory.version,
            snapshot = MemorySnapshot.of(memory).toJson(),
            editable = true,
            createdAt = memory.updatedAt,
        )
    }

    override fun normalize(snapshot: JsonElement): JsonElement {
        val draft = MemorySnapshot.from(snapshot)
        requireInput(draft.placements.isNotEmpty(), VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it applies nowhere")
        requireInput(draft.text.length <= MAX_DRAFT_CHARS, VersionMessage.VERSION_DRAFT_INVALID, "problem" to "the text is too long")
        return MemorySnapshot(draft.text, MemoryHistory.ordered(draft.placements)).toJson()
    }

    override suspend fun publish(
        authorId: String,
        id: String,
        published: Published?,
        snapshot: JsonElement,
        version: Int,
        bearerToken: String?,
    ): Publication {
        val current = published ?: invalidInput(VersionMessage.VERSION_ITEM_NOT_FOUND)
        val draft = MemorySnapshot.from(snapshot)
        val text = refusedAsInput { memories.validText(draft.text) }
        draft.placements.mapNotNull { it.projectId }.forEach { projectId ->
            refusedAsInput { memories.requireProject(current.ownerId, projectId) }
        }
        val stored = MemorySnapshot(text, MemoryHistory.ordered(draft.placements))
        val before = MemorySnapshot.from(current.snapshot)
        val textChanged = before.text != text
        val now = Instant.now().toString()
        return Publication(
            items = listOf(repository.memoryRowUpdate(current.ownerId, id, stored, base = current.version, now = now)),
            snapshot = stored.toJson(),
            afterCommit = {
                if (textChanged) memories.reindex(current.ownerId, id)
                ops?.let { log ->
                    val committed = repository.getMemory(current.ownerId, id) ?: return@let
                    log.recordAlone(
                        current.ownerId,
                        MemoryOp.of(
                            null, if (textChanged) MemoryOpKind.SET_TEXT else MemoryOpKind.SET_PLACEMENTS, committed,
                            MemoryChangeCause(MemoryChangeType.EDITED_BY_YOU), now, before.text.takeIf { textChanged },
                        ),
                    )
                }
            },
        )
    }

    override suspend fun render(customerId: String, snapshot: JsonElement, ownerId: String): String {
        val shown = MemorySnapshot.from(snapshot)
        return "${shown.text}\n\n${memories.placementLabels(customerId, shown.placements)}"
    }

    /** A memory's refusal (blank text, a project that's gone) as the versioning system's 400. */
    private inline fun <T> refusedAsInput(block: () -> T): T = try {
        block()
    } catch (e: MemoryRequestException) {
        throw InvalidInputException((e as HasServerMessage).serverMessage, e.params, e)
    }

    private companion object {
        const val MAX_DRAFT_CHARS = 4 * MemoryService.MAX_TEXT_CHARS
    }
}
