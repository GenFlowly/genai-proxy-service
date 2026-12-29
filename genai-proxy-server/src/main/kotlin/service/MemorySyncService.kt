package com.genflowly.service

import com.genflowly.messages.MemoryMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.effectivePlacements
import com.genflowly.repository.MemoryHistory
import com.genflowly.repository.MemoryOp
import com.genflowly.repository.MemoryOpKind
import com.genflowly.repository.MemoryOpLog
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.MemorySnapshot
import com.genflowly.repository.NumberedRows
import com.genflowly.repository.isTooLargeForDynamoDb
import java.time.Instant
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

/**
 * The memory side of the Mac app's sync: a push's `memoryOps` applied onto the account's
 * memories, and the operations a pull answers.
 *
 * Operations apply in the order they happened ([MemoryOp.createdAt]), each once: one the
 * server took before ([MemoryOpLog.applied]) is skipped. A later change wins: an operation
 * older than the memory's last change doesn't change the memory, but its text still enters
 * the history ([MemoryRepository.recordSuperseded]), so two devices that edited the same
 * memory apart both see both texts, and the later one stands. A DELETE later than the
 * memory's last change deletes it; one older is beaten by that change and left as taken. An
 * edit of a memory the server doesn't have (deleted, or never created here) is refused with
 * SYNC_BAD_ROW on `target`. A CREATE of a memory that exists is taken as done. An operation
 * the database can't store for its size is refused alone, with SYNC_ROW_TOO_LARGE.
 */
class MemorySyncService(
    private val memories: MemoryRepository,
    private val memoryService: MemoryService,
    private val ops: MemoryOpLog,
) {

    sealed interface Outcome { val id: String }
    /** The operation changed the server's memories. */
    data class Applied(override val id: String) : Outcome
    /** The operation was taken before, or changed nothing. */
    data class Skipped(override val id: String) : Outcome
    data class Refused(override val id: String, val code: ServerMessage, val params: Map<String, String> = emptyMap()) : Outcome

    /**
     * Applies [rows] for [customerId]. [clamp] answers a row's `createdAt` as the server keeps
     * it (no further ahead than its clock allows), or null when it isn't a time.
     */
    suspend fun apply(customerId: String, rows: List<JsonObject>, clamp: (id: String, createdAt: String?) -> String?): List<Outcome> {
        val outcomes = mutableListOf<Outcome>()
        val parsed = rows.mapNotNull { row ->
            when (val result = parse(row, clamp)) {
                is Parsed.Bad -> { outcomes += result.refused; null }
                is Parsed.Ok -> result.op
            }
        }
        for (op in parsed.sortedWith(compareBy<MemoryOp> { Instant.parse(it.createdAt) }.thenBy { it.id })) {
            outcomes += if (ops.applied(customerId, op.id)) Skipped(op.id) else try {
                applyOne(customerId, op)
            } catch (e: Exception) {
                if (!e.isTooLargeForDynamoDb()) throw e
                Refused(op.id, SyncMessage.SYNC_ROW_TOO_LARGE, mapOf("table" to TABLE, "id" to op.id))
            }
        }
        return outcomes
    }

    /** The account's live memories as the CREATEs a Mac rebuilds them from, by the memory's id, after the memory [after]. */
    fun history(customerId: String, after: String? = null): Flow<MemoryOp> = memories.memories(customerId, after).map { MemoryOp.snapshot(it) }

    /** The operations numbered in ([since], [upper]], the lowest first ([NumberedRows.end]). */
    suspend fun changes(customerId: String, since: Long, upper: Long): NumberedRows<MemoryOp> = ops.changes(customerId, since, upper)

    private suspend fun applyOne(customerId: String, op: MemoryOp): Outcome = when (op.op) {
        MemoryOpKind.CREATE -> create(customerId, op)
        MemoryOpKind.SET_TEXT -> setText(customerId, op)
        MemoryOpKind.SET_PLACEMENTS -> setPlacements(customerId, op)
        MemoryOpKind.DELETE -> delete(customerId, op)
    }

    private suspend fun create(customerId: String, op: MemoryOp): Outcome {
        val text = validText(op) ?: return badRow(op, "text")
        val placements = op.placements?.takeIf { it.isNotEmpty() } ?: return badRow(op, "placements")
        if (memories.getMemory(customerId, op.target) != null) return taken(customerId, op)
        try {
            memories.createMemory(
                customerId, text, placements, op.category?.take(MAX_CATEGORY_CHARS), op.sourceType ?: MemorySourceType.USER,
                sourceId = op.conversationId ?: op.noteKey, cause = op.cause(), memoryId = op.target, at = op.createdAt, opId = op.id,
            )
        } catch (e: IllegalStateException) {
            return Refused(op.id, MemoryMessage.MEMORY_CHANGED)
        }
        memoryService.reindex(customerId, op.target)
        logger.info { "Memory sync: created ${op.target} from ${op.id} for $customerId" }
        return Applied(op.id)
    }

    private suspend fun setText(customerId: String, op: MemoryOp): Outcome {
        val memory = memories.getMemory(customerId, op.target) ?: return badRow(op, "target")
        val text = validText(op) ?: return badRow(op, "text")
        if (text == memory.text) return taken(customerId, op)
        if (!laterThan(op.createdAt, memory.updatedAt)) {
            val kept = MemorySnapshot(text, MemoryHistory.ordered(memory.effectivePlacements()))
            return if (memories.recordSuperseded(customerId, memory, kept, op.cause(), op.createdAt, op.id)) Applied(op.id) else changed(op)
        }
        if (!memories.updateMemoryText(customerId, memory, text, op.cause(), at = op.createdAt, opId = op.id)) return changed(op)
        memoryService.reindex(customerId, op.target)
        return Applied(op.id)
    }

    private suspend fun setPlacements(customerId: String, op: MemoryOp): Outcome {
        val memory = memories.getMemory(customerId, op.target) ?: return badRow(op, "target")
        val placements = op.placements?.takeIf { it.isNotEmpty() }?.let { MemoryHistory.ordered(it) } ?: return badRow(op, "placements")
        val from = op.from.orEmpty()
        val to = op.to.orEmpty()
        if (placements == MemoryHistory.ordered(memory.effectivePlacements())) return taken(customerId, op)
        if (!laterThan(op.createdAt, memory.updatedAt)) {
            val kept = MemorySnapshot(memory.text, placements)
            return if (memories.recordSuperseded(customerId, memory, kept, op.cause(), op.createdAt, op.id, from, to)) Applied(op.id) else changed(op)
        }
        if (!memories.setPlacements(customerId, memory, placements, op.cause(), from, to, at = op.createdAt, opId = op.id)) return changed(op)
        return Applied(op.id)
    }

    private suspend fun delete(customerId: String, op: MemoryOp): Outcome {
        val memory = memories.getMemory(customerId, op.target) ?: return taken(customerId, op)
        if (!laterThan(op.createdAt, memory.updatedAt)) return taken(customerId, op)
        return try {
            memoryService.applySyncedDelete(customerId, op.target, op.cause(), op.createdAt, op.id)
            Applied(op.id)
        } catch (e: MemoryNotFoundException) {
            taken(customerId, op)
        }
    }

    /** Records [op] as taken without changing anything. */
    private suspend fun taken(customerId: String, op: MemoryOp): Outcome {
        ops.recordNoop(customerId, op)
        return Skipped(op.id)
    }

    private fun changed(op: MemoryOp) = Refused(op.id, MemoryMessage.MEMORY_CHANGED)

    private fun badRow(op: MemoryOp, field: String) = badRow(op.id, field)

    private fun badRow(id: String, field: String) = Refused(id, SyncMessage.SYNC_BAD_ROW, mapOf("table" to TABLE, "field" to field))

    private fun validText(op: MemoryOp): String? = try {
        op.text?.let { memoryService.validText(it) }
    } catch (e: MemoryRequestException) {
        null
    }

    /** Whether [at] is after [than]; a memory without a time is older than anything. */
    private fun laterThan(at: String, than: String): Boolean {
        val reference = runCatching { Instant.parse(than) }.getOrNull() ?: return true
        return Instant.parse(at).isAfter(reference)
    }

    private sealed interface Parsed {
        class Ok(val op: MemoryOp) : Parsed
        class Bad(val refused: Refused) : Parsed
    }

    private fun parse(row: JsonObject, clamp: (String, String?) -> String?): Parsed {
        val id = row.string("id") ?: ""
        if (!MemoryOp.ID.matches(id)) return Parsed.Bad(badRow(id, "id"))
        val kind = row.string("op")?.let { name -> MemoryOpKind.entries.find { it.name == name } } ?: return Parsed.Bad(badRow(id, "op"))
        val target = row.string("target")?.takeIf { MemoryOp.TARGET.matches(it) } ?: return Parsed.Bad(badRow(id, "target"))
        val type = row.string("type")?.let { name -> MemoryChangeType.entries.find { it.name == name } } ?: return Parsed.Bad(badRow(id, "type"))
        val createdAt = clamp(id, row.string("createdAt")) ?: return Parsed.Bad(badRow(id, "createdAt"))
        val placements = row.placements("placements") ?: return Parsed.Bad(badRow(id, "placements"))
        val from = row.placements("from") ?: return Parsed.Bad(badRow(id, "from"))
        val to = row.placements("to") ?: return Parsed.Bad(badRow(id, "to"))
        val memoryKind = row.string("kind")?.let { name -> MemoryKind.entries.find { it.name == name } ?: return Parsed.Bad(badRow(id, "kind")) }
        val sourceType = row.string("sourceType")?.let { name -> MemorySourceType.entries.find { it.name == name } ?: return Parsed.Bad(badRow(id, "sourceType")) }
        return Parsed.Ok(
            MemoryOp(
                id = id, op = kind, target = target, version = row.int("version") ?: 0, type = type, createdAt = createdAt,
                text = row.string("text"), placements = placements.orNull(), kind = memoryKind, category = row.string("category"),
                previousText = row.string("previousText"), from = from.orNull(), to = to.orNull(),
                sourceType = sourceType, conversationId = row.string("conversationId"), messageId = row.string("messageId"),
                noteKey = row.string("noteKey"), reason = row.string("reason"), runId = row.string("runId"),
            )
        )
    }

    /** A list of placements under [key]: absent as an empty box, malformed as null. */
    private fun JsonObject.placements(key: String): Box? = when (val value = this[key]) {
        null, JsonNull -> Box(null)
        else -> runCatching { Box(MemoryOp.json.decodeFromJsonElement(placementsSerializer, value)) }.getOrNull()
    }

    private class Box(val value: List<MemoryPlacement>?) {
        fun orNull() = value
    }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull

    companion object {
        const val TABLE = "memoryOps"
        /** As the extraction keeps a learned category. */
        private const val MAX_CATEGORY_CHARS = 50
        private val placementsSerializer = ListSerializer(MemoryPlacement.serializer())
    }
}
