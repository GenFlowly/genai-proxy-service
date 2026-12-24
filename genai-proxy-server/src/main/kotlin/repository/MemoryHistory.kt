package com.genflowly.repository

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.VersionReason
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryChange
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.effectivePlacements
import com.genflowly.repository.EntityVersionRepository.VersionRow
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** A memory as a version keeps it: its text and where it applies. */
@Serializable
data class MemorySnapshot(val text: String = "", val placements: List<MemoryPlacement> = emptyList()) {
    fun toJson(): JsonElement = json.encodeToJsonElement(serializer(), this)

    fun encode(): String = toJson().toString()

    companion object {
        internal val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

        fun of(memory: CustomerMemory) = MemorySnapshot(memory.text, MemoryHistory.ordered(memory.effectivePlacements()))

        fun decode(text: String?): MemorySnapshot? =
            text?.let { runCatching { json.decodeFromString(serializer(), it) }.getOrNull() }

        fun from(element: JsonElement): MemorySnapshot = try {
            json.decodeFromJsonElement(serializer(), element)
        } catch (e: Exception) {
            invalidInput(VersionMessage.VERSION_DRAFT_INVALID, "problem" to "it is not a memory")
        }
    }
}

/**
 * A memory's history in the versioning system: every change, the person's
 * or one the system learned, is a version of its text and placements, and
 * its details say what caused it (the chat, note and run it was learned
 * from, or the projects it moved between).
 */
object MemoryHistory {
    const val CHANGE = "change"
    const val SOURCE_TYPE = "sourceType"
    const val CONVERSATION_ID = "conversationId"
    const val MESSAGE_ID = "messageId"
    const val NOTE_KEY = "noteKey"
    const val WHY = "why"
    const val RUN_ID = "runId"
    const val FROM = "from"
    const val TO = "to"

    private val placementsSerializer = ListSerializer(MemoryPlacement.serializer())

    fun reasonOf(type: MemoryChangeType): VersionReason = when (type) {
        MemoryChangeType.LEARNED, MemoryChangeType.UPDATED -> VersionReason.LEARNED
        MemoryChangeType.ADDED_BY_YOU -> VersionReason.CREATED
        MemoryChangeType.EDITED_BY_YOU -> VersionReason.COMMITTED
        MemoryChangeType.MOVED -> VersionReason.MOVED
        MemoryChangeType.COPIED -> VersionReason.COPIED
        MemoryChangeType.REMOVED_FROM_PROJECT -> VersionReason.REMOVED_FROM_PROJECT
        MemoryChangeType.LEGACY -> VersionReason.BASELINE
        // A deletion leaves no version; the mapping only keeps the when exhaustive.
        MemoryChangeType.REMOVED_BY_YOU -> VersionReason.COMMITTED
    }

    /** What the system learned is the system's; everything else is the person's. */
    fun authorOf(customerId: String, type: MemoryChangeType): String =
        if (type == MemoryChangeType.LEARNED || type == MemoryChangeType.UPDATED) SYSTEM_GRAPH_OWNER else customerId

    fun details(
        cause: MemoryChangeCause,
        from: List<MemoryPlacement>? = null,
        to: List<MemoryPlacement>? = null,
    ): Map<String, String> = buildMap {
        put(CHANGE, cause.type.name)
        cause.sourceType?.let { put(SOURCE_TYPE, it.name) }
        cause.conversationId?.let { put(CONVERSATION_ID, it) }
        cause.messageId?.let { put(MESSAGE_ID, it) }
        cause.noteKey?.let { put(NOTE_KEY, it) }
        cause.reason?.takeIf { it.isNotBlank() }?.let { put(WHY, it) }
        cause.runId?.let { put(RUN_ID, it) }
        from?.let { put(FROM, MemorySnapshot.json.encodeToString(placementsSerializer, it)) }
        to?.let { put(TO, MemorySnapshot.json.encodeToString(placementsSerializer, it)) }
    }

    /** Version [version] of a memory, made by [cause]. */
    fun row(
        customerId: String,
        version: Int,
        snapshot: MemorySnapshot,
        cause: MemoryChangeCause,
        createdAt: String,
        from: List<MemoryPlacement>? = null,
        to: List<MemoryPlacement>? = null,
    ) = VersionRow(
        version = version,
        ownerId = customerId,
        authorId = authorOf(customerId, cause.type),
        createdAt = createdAt,
        reason = reasonOf(cause.type).name,
        details = details(cause, from, to),
        snapshot = snapshot.encode(),
    )

    /**
     * [memory]'s change log ([changes], oldest first) as versions 1…n. Where
     * it applied after each change is worked back from where it applies now;
     * its text forward from the first change. A memory with no log is one
     * version, as it is.
     */
    fun replay(customerId: String, memory: CustomerMemory, changes: List<MemoryChange>): List<VersionRow> {
        val current = MemorySnapshot.of(memory)
        if (changes.isEmpty()) {
            return listOf(legacyRow(customerId, 1, memory, current, memory.createdAt))
        }
        val placementsAfter = MutableList(changes.size) { emptyList<MemoryPlacement>() }
        var placements = current.placements
        for (i in changes.indices.reversed()) {
            placementsAfter[i] = placements
            val change = changes[i]
            if (change.from != null || change.to != null) {
                val removed = change.to.orEmpty().map { it.projectId }.toSet()
                placements = ordered(placements.filter { it.projectId !in removed } + change.from.orEmpty())
            }
        }
        var text = changes.first().let { it.previousText ?: it.text } ?: current.text
        val rows = changes.mapIndexed { i, change ->
            text = change.text ?: text
            row(
                customerId, i + 1, MemorySnapshot(text, placementsAfter[i]),
                MemoryChangeCause(
                    type = change.type,
                    sourceType = change.sourceType,
                    conversationId = change.conversationId,
                    messageId = change.messageId,
                    noteKey = change.noteKey,
                    reason = change.reason,
                    runId = change.runId,
                ),
                change.createdAt, change.from, change.to,
            )
        }
        val last = MemorySnapshot.decode(rows.last().snapshot)
        return if (last == current) rows else rows + legacyRow(customerId, rows.size + 1, memory, current, memory.updatedAt)
    }

    private fun legacyRow(customerId: String, version: Int, memory: CustomerMemory, snapshot: MemorySnapshot, at: String) = row(
        customerId, version, snapshot,
        MemoryChangeCause(
            type = MemoryChangeType.LEGACY,
            sourceType = memory.sourceType,
            conversationId = memory.sourceId.takeIf { memory.sourceType == MemorySourceType.CONVERSATION },
            noteKey = memory.sourceId.takeIf { memory.sourceType == MemorySourceType.NOTE },
        ),
        at.ifBlank { Instant.EPOCH.toString() },
    )

    /** What changed in each version ([rows] oldest first), as the memory pages show it. */
    fun changesOf(rows: List<VersionRow>): List<MemoryChange> {
        var previous: MemorySnapshot? = null
        return rows.map { row ->
            val snapshot = MemorySnapshot.decode(row.snapshot) ?: MemorySnapshot()
            val before = previous
            previous = snapshot
            val textChanged = before == null || before.text != snapshot.text
            val details = row.details
            val beforeIds = before?.placements?.map { it.projectId }?.toSet()
            val afterIds = snapshot.placements.map { it.projectId }.toSet()
            MemoryChange(
                changeId = "v${row.version}",
                type = details[CHANGE]?.let { runCatching { MemoryChangeType.valueOf(it) }.getOrNull() } ?: typeOf(row.reason),
                createdAt = row.createdAt,
                version = row.version,
                text = snapshot.text.takeIf { textChanged },
                previousText = before?.text?.takeIf { textChanged },
                sourceType = details[SOURCE_TYPE]?.let { runCatching { MemorySourceType.valueOf(it) }.getOrNull() },
                conversationId = details[CONVERSATION_ID],
                messageId = details[MESSAGE_ID],
                noteKey = details[NOTE_KEY],
                reason = details[WHY],
                runId = details[RUN_ID],
                from = details[FROM]?.let(::placementsOf)
                    ?: before?.placements?.filter { it.projectId !in afterIds }?.takeIf { it.isNotEmpty() },
                to = details[TO]?.let(::placementsOf)
                    ?: beforeIds?.let { ids -> snapshot.placements.filter { it.projectId !in ids } }?.takeIf { it.isNotEmpty() },
            )
        }
    }

    /** A commit's change type when its details don't name one. */
    private fun typeOf(reason: String): MemoryChangeType = when (reason) {
        VersionReason.CREATED.name -> MemoryChangeType.ADDED_BY_YOU
        VersionReason.LEARNED.name -> MemoryChangeType.UPDATED
        VersionReason.BASELINE.name -> MemoryChangeType.LEGACY
        VersionReason.MOVED.name -> MemoryChangeType.MOVED
        VersionReason.COPIED.name -> MemoryChangeType.COPIED
        VersionReason.REMOVED_FROM_PROJECT.name -> MemoryChangeType.REMOVED_FROM_PROJECT
        else -> MemoryChangeType.EDITED_BY_YOU
    }

    private fun placementsOf(json: String): List<MemoryPlacement>? =
        runCatching { MemorySnapshot.json.decodeFromString(placementsSerializer, json) }.getOrNull()

    /** Profile first, then projects by id: stable, and the first one gives the memory's kind. */
    fun ordered(placements: List<MemoryPlacement>): List<MemoryPlacement> =
        placements.distinctBy { it.projectId }.sortedWith(compareBy({ it.projectId != null }, { it.projectId }))
}
