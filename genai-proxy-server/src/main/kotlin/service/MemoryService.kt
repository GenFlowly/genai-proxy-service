package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.config.ConversationReads
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.MemoryMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.params
import com.genflowly.models.api.CopyMemoryRequest
import com.genflowly.models.api.CreateMemoryRequest
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.EditMemoryRequest
import com.genflowly.models.api.GetMemoriesResponse
import com.genflowly.models.api.MemoryChange
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryDetailResponse
import com.genflowly.models.api.MemoryInferenceExcerpt
import com.genflowly.models.api.MemoryInferenceResponse
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.MemoryUsagePage
import com.genflowly.models.api.MoveMemoryRequest
import com.genflowly.models.api.isProfile
import com.genflowly.observability.Metrics
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.MemoryChangeCause
import com.genflowly.repository.MemoryHistory
import com.genflowly.repository.MemoryRepository
import com.genflowly.repository.MemorySnapshot
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.PurgeRepository
import com.genflowly.utils.HeapWeight
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.flow.toSet
import kotlinx.coroutines.launch
import org.slf4j.LoggerFactory

class MemoryNotFoundException : Exception(MemoryMessage.MEMORY_NOT_FOUND.english), HasServerMessage {
    override val serverMessage = MemoryMessage.MEMORY_NOT_FOUND
    override val params = emptyMap<String, String>()
}

/** The memory changed since the caller read it; reload and try again. */
class MemoryConflictException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : Exception(serverMessage.text(params)), HasServerMessage

/** The request doesn't make sense for this memory (wrong place, already there, bad text). */
class MemoryRequestException(
    override val serverMessage: ServerMessage,
    override val params: Map<String, String> = emptyMap(),
) : Exception(serverMessage.text(params)), HasServerMessage

/** The customer's memory switches, resolved: true means the customer allows it. */
data class MemorySettings(
    val learnFromChats: Boolean,
    val learnFromNotes: Boolean,
    val useInReplies: Boolean,
) {
    companion object {
        val OFF = MemorySettings(learnFromChats = false, learnFromNotes = false, useInReplies = false)
    }
}

/**
 * User-facing memory management and the governance check for memory use.
 * Learning (extraction) lives in [MemoryExtractionService]; generation-time
 * injection lives in the retrieval server's MEMORY graph node — the Kotlin
 * layer only decides IF memories may be used (consent), never HOW.
 *
 * A memory applies in Profile or in one or more projects. Moves change where
 * it applies; copies (project to project only) add another project that
 * shares the same memory. Neither touches its versions or change log.
 */
class MemoryService(
    private val memoryRepository: MemoryRepository,
    private val customerProfileRepository: CustomerProfileRepository,
    private val memoryVectorService: MemoryVectorService,
    private val purgeRepository: PurgeRepository,
    private val projectRepository: ProjectRepository,
    private val conversationService: ConversationService,
    private val appScope: AppScope,
    /** What the list of memories is counted against. */
    private val reads: ConversationReads = ConversationReads(),
) {
    private val logger = LoggerFactory.getLogger(MemoryService::class.java)

    /**
     * Each switch is on unless the customer turned it off, or turned memory
     * off as a whole with the legacy otherPreferences.memoryEnabled = "false".
     * A failed read turns everything off for that call: memory runs only
     * when the customer's consent is confirmed.
     */
    suspend fun getMemorySettings(customerId: String): MemorySettings = try {
        val stored = customerProfileRepository.getMemoryPreferences(customerId)
        val memoryOn = stored.legacyMemoryEnabled != "false"
        MemorySettings(
            learnFromChats = memoryOn && stored.learnFromChats != false,
            learnFromNotes = memoryOn && stored.learnFromNotes != false,
            useInReplies = memoryOn && stored.useInReplies != false,
        )
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Metrics.count("memory_settings_read_failure_total")
        logger.warn("Could not read memory settings for $customerId; memory is off for this call", e)
        MemorySettings.OFF
    }

    /** @throws ListRefusedException MEMORIES_TOO_LARGE past what one answer may take. */
    suspend fun getMemories(customerId: String): GetMemoriesResponse =
        reads.gather(customerId, tooLarge = { ListRefusedException(MemoryMessage.MEMORIES_TOO_LARGE) }) { gathering ->
            val memories = memoryRepository.memories(customerId).onEach { gathering.take(HeapWeight.ofMemory(it)) }.toList()
            GetMemoriesResponse(memories = memories.sortedByDescending { it.updatedAt })
        }

    suspend fun getMemory(customerId: String, memoryId: String): CustomerMemory =
        memoryRepository.getMemory(customerId, memoryId) ?: throw MemoryNotFoundException()

    /** The memory with its history in the versioning system (moved there now if it wasn't). */
    suspend fun versionedMemory(customerId: String, memoryId: String): CustomerMemory =
        memoryRepository.ensureVersioned(customerId, getMemory(customerId, memoryId)) ?: throw MemoryNotFoundException()

    /** A memory the customer wrote: version 1, applying in Profile or one project. */
    suspend fun createMemory(customerId: String, request: CreateMemoryRequest): CustomerMemory {
        val text = validText(request.text)
        request.projectId?.let { requireProject(customerId, it) }
        val memory = memoryRepository.createMemory(
            customerId = customerId,
            text = text,
            placements = listOf(MemoryPlacement(request.projectId, request.kind)),
            category = null,
            sourceType = MemorySourceType.USER,
            sourceId = null,
            cause = MemoryChangeCause(MemoryChangeType.ADDED_BY_YOU),
        )
        Metrics.count("memory_user_change_total", 1.0, "operation" to "create")
        appScope.launch { memoryVectorService.encode(customerId, memory) }
        return memory
    }

    /** Saves the customer's text as a new version; earlier versions are never changed. */
    suspend fun editMemory(customerId: String, memoryId: String, request: EditMemoryRequest): CustomerMemory {
        val memory = versionedMemory(customerId, memoryId)
        val text = validText(request.text)
        if (request.baseVersion != memory.version) {
            throw MemoryConflictException(MemoryMessage.MEMORY_VERSION_CONFLICT, params("version" to memory.version))
        }
        if (text == memory.text) return memory
        if (!memoryRepository.updateMemoryText(customerId, memory, text, MemoryChangeCause(MemoryChangeType.EDITED_BY_YOU))) {
            throw refusal(customerId, memoryId)
        }
        Metrics.count("memory_user_change_total", 1.0, "operation" to "edit")
        val updated = getMemory(customerId, memoryId)
        appScope.launch { memoryVectorService.encode(customerId, updated) }
        return updated
    }

    /**
     * Changes where the memory applies. Moving to Profile drops every project
     * it was in, since Profile already applies everywhere; moving between
     * projects replaces [MoveMemoryRequest.fromProjectId] with the target.
     */
    suspend fun moveMemory(customerId: String, memoryId: String, request: MoveMemoryRequest): CustomerMemory {
        val memory = getMemory(customerId, memoryId)
        val current = memory.placements
        val from = current.firstOrNull { it.projectId == request.fromProjectId }
            ?: throw MemoryRequestException(MemoryMessage.MEMORY_NOT_APPLIED_THERE)
        request.toProjectId?.let { requireProject(customerId, it) }
        val target = MemoryPlacement(request.toProjectId, request.kind)
        val next = when {
            target.projectId == null -> listOf(target)
            from.projectId == null -> listOf(target)
            else -> current.filter { it.projectId != from.projectId && it.projectId != target.projectId } + target
        }
        if (next.toSet() == current.toSet()) throw MemoryRequestException(MemoryMessage.MEMORY_ALREADY_APPLIED_THERE)
        val moved = if (target.projectId == null) current else listOf(from)
        if (!memoryRepository.setPlacements(
                customerId, memory, next, MemoryChangeCause(MemoryChangeType.MOVED), from = moved, to = listOf(target)
            )
        ) {
            throw refusal(customerId, memoryId)
        }
        Metrics.count("memory_user_change_total", 1.0, "operation" to "move")
        return getMemory(customerId, memoryId)
    }

    /**
     * Adds another project to a project memory. The projects share the one
     * memory: its text, versions, change log and hit counter.
     */
    suspend fun copyMemory(customerId: String, memoryId: String, request: CopyMemoryRequest): CustomerMemory {
        val memory = getMemory(customerId, memoryId)
        if (memory.isProfile()) throw MemoryRequestException(MemoryMessage.MEMORY_PROFILE_ALREADY_EVERYWHERE)
        val from = memory.placements.firstOrNull { it.projectId == request.fromProjectId }
            ?: throw MemoryRequestException(MemoryMessage.MEMORY_NOT_APPLIED_THERE)
        if (memory.placements.any { it.projectId == request.toProjectId }) {
            throw MemoryRequestException(MemoryMessage.MEMORY_ALREADY_IN_PROJECT)
        }
        requireProject(customerId, request.toProjectId)
        val target = MemoryPlacement(request.toProjectId, request.kind)
        if (!memoryRepository.setPlacements(
                customerId, memory, memory.placements + target,
                MemoryChangeCause(MemoryChangeType.COPIED), from = listOf(from), to = listOf(target)
            )
        ) {
            throw refusal(customerId, memoryId)
        }
        Metrics.count("memory_user_change_total", 1.0, "operation" to "copy")
        return getMemory(customerId, memoryId)
    }

    /**
     * With [projectId] on a memory shared by several projects, removes it from
     * that project only and returns false. Otherwise deletes it everywhere —
     * the memory, its change and usage logs, its vectors — and returns true.
     * [cause] is set when extraction, not the customer, made the call, and
     * [seen] is the memory as its model read it: one changed since stays.
     * @throws MemoryConflictException when it changed since it was read.
     */
    suspend fun deleteMemory(
        customerId: String,
        memoryId: String,
        projectId: String? = null,
        cause: MemoryChangeCause? = null,
        seen: CustomerMemory? = null,
    ): Boolean {
        val memory = seen ?: getMemory(customerId, memoryId)
        if (projectId != null) {
            val placement = memory.placements.firstOrNull { it.projectId == projectId }
                ?: throw MemoryRequestException(MemoryMessage.MEMORY_NOT_IN_PROJECT)
            if (memory.placements.size > 1) {
                if (!memoryRepository.setPlacements(
                        customerId, memory, memory.placements - placement,
                        cause ?: MemoryChangeCause(MemoryChangeType.REMOVED_FROM_PROJECT),
                        from = listOf(placement), to = emptyList()
                    )
                ) {
                    throw refusal(customerId, memoryId)
                }
                if (cause == null) Metrics.count("memory_user_change_total", 1.0, "operation" to "remove_from_project")
                return false
            }
        }
        deleteEverywhere(customerId, memoryId, cause ?: MemoryChangeCause(MemoryChangeType.REMOVED_BY_YOU), seen = seen)
        if (cause == null) Metrics.count("memory_user_change_total", 1.0, "operation" to "delete")
        return true
    }

    /**
     * A Mac's DELETE operation, taken as the person's own deletion: the memory, its logs and
     * its vectors go, and the operation keeps its id and time in the feed.
     * @throws MemoryNotFoundException when the memory is gone already.
     */
    suspend fun applySyncedDelete(customerId: String, memoryId: String, cause: MemoryChangeCause, at: String, opId: String) =
        deleteEverywhere(customerId, memoryId, cause, at, opId)

    /**
     * Forget everything: hard-deletes every memory and its change and usage
     * logs, then their embeddings asynchronously. Returns how many memories
     * were deleted.
     */
    suspend fun deleteAllMemories(customerId: String): Int {
        val memoryIds = memoryRepository.memories(customerId).map { it.memoryId }.toList()
            .filter { memoryRepository.deleteMemory(customerId, it) }
        appScope.launch {
            try {
                purgeRepository.deleteAllMemoryHistory(customerId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.error("Error deleting memory history for $customerId", e)
            }
            memoryIds.forEach {
                memoryVectorService.delete(customerId, it)
                memoryRepository.deleteVersions(it)
            }
        }
        logger.info("Deleted {} memories for customer {}", memoryIds.size, customerId)
        return memoryIds.size
    }

    /**
     * A project is being deleted: each memory in it loses that project, and
     * a memory left in no project is deleted.
     */
    suspend fun removeProject(customerId: String, projectId: String) {
        memoryRepository.memories(customerId)
            .filter { memory -> memory.placements.any { it.projectId == projectId } }
            .map { it.memoryId }.toList()
            .forEach { memoryId ->
                try {
                    deleteMemory(customerId, memoryId, projectId)
                } catch (e: MemoryConflictException) {
                    deleteMemory(customerId, memoryId, projectId)
                } catch (e: MemoryNotFoundException) {
                    // Deleted meanwhile: nothing left to remove.
                }
            }
    }

    /**
     * The memory with its versions and change log, newest first. The source
     * conversation's title and the user's own words are read live, so they
     * disappear with the conversation.
     */
    suspend fun getMemoryDetail(customerId: String, memoryId: String): MemoryDetailResponse {
        val memory = versionedMemory(customerId, memoryId)
        val rows = memoryRepository.versionsOf(memoryId)
        val texts = rows.associate { it.version to MemorySnapshot.decode(it.snapshot)?.text }
        val changes = MemoryHistory.changesOf(rows)
        val conversations = conversationInfo(customerId, changes.mapNotNull { it.conversationId })
        val enriched = coroutineScope {
            changes.map { change ->
                async {
                    val info = change.conversationId?.let { conversations[it] }
                    change.copy(
                        conversationTitle = info?.title,
                        conversationAvailable = info?.available,
                        youSaid = if (info?.available == true) youSaid(customerId, change) else null,
                    )
                }
            }.awaitAll()
        }.reversed()
        return MemoryDetailResponse(
            memory = memory,
            versions = enriched.map { it.copy(text = texts[it.version] ?: it.text) }.sortedByDescending { it.version },
            changes = enriched,
        )
    }

    /**
     * How [memoryId] was inferred by run [runId]: the memory, its change from
     * that run, the run as recorded, and the lines the agent read, quoted
     * live. Only the caller's own messages (and the replies to them) are
     * quoted; a deleted conversation leaves the run without excerpts.
     */
    suspend fun getInference(customerId: String, memoryId: String, runId: String): MemoryInferenceResponse {
        val memory = getMemory(customerId, memoryId)
        val run = memoryRepository.getRun(customerId, runId) ?: throw MemoryNotFoundException()
        val change = MemoryHistory.changesOf(memoryRepository.versionsOf(memoryId)).lastOrNull { it.runId == runId }
        if (change == null && run.operations.none { it.memoryId == memoryId }) throw MemoryNotFoundException()
        val existing = memoryRepository.memories(customerId).map { it.memoryId }.toSet()
        val operations = run.operations.map { op ->
            if (op.op != "DELETE" && op.memoryId != null && op.memoryId !in existing) {
                op.copy(text = null, reason = null, memoryDeleted = true)
            } else op
        }
        val conversationId = run.conversationId
        val info = conversationId?.let { conversationInfo(customerId, listOf(it))[it] }
        val available = info?.available == true
        val excerpts = if (conversationId == null || !available) emptyList() else coroutineScope {
            run.messageIds.withIndex().map { (i, messageId) ->
                async {
                    val message = try {
                        conversationService.getMessage(conversationId, messageId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        null
                    }
                    message?.takeIf { it.customerId == customerId }?.let {
                        val text = plainQuote(it.text)
                        MemoryInferenceExcerpt(
                            messageId = it.messageId,
                            role = it.role,
                            vendor = it.aiConfig.firstOrNull()?.aiVendor?.name?.takeIf { _ -> it.role == "assistant" },
                            index = i + 1,
                            text = if (text.length <= MAX_QUOTE_CHARS) text else text.take(MAX_QUOTE_CHARS).trimEnd() + "…",
                            taken = it.messageId == change?.messageId,
                        )
                    }
                }
            }.awaitAll().filterNotNull()
        }
        return MemoryInferenceResponse(
            memory = memory,
            change = change,
            run = run.copy(operations = operations),
            excerpts = excerpts,
            conversationTitle = info?.title,
            conversationDeleted = conversationId != null && !available,
        )
    }

    /** One page of the replies the memory was used in, newest first. */
    suspend fun getUsagePage(customerId: String, memoryId: String, limit: Int, cursor: String?): MemoryUsagePage {
        val memory = getMemory(customerId, memoryId)
        val (items, next) = memoryRepository.getUsagePage(customerId, memoryId, limit.coerceIn(1, MAX_USAGE_PAGE), cursor)
        val conversations = conversationInfo(customerId, items.map { it.conversationId })
        return MemoryUsagePage(
            items = items.map { usage ->
                val info = conversations[usage.conversationId]
                usage.copy(conversationTitle = info?.title, conversationAvailable = info?.available ?: false)
            },
            nextCursor = next,
            total = memory.hitCount,
        )
    }

    private suspend fun deleteEverywhere(
        customerId: String,
        memoryId: String,
        cause: MemoryChangeCause,
        at: String? = null,
        opId: String? = null,
        seen: CustomerMemory? = null,
    ) {
        // The conversations that learned it and the runs that wrote it, read before its history goes
        val changes = try {
            MemoryHistory.changesOf(memoryRepository.versionsOf(memoryId)) + memoryRepository.getChanges(customerId, memoryId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            emptyList()
        }
        val conversationIds = changes.mapNotNull { it.conversationId }.distinct()
        val runIds = changes.mapNotNull { it.runId }.distinct()
        if (!memoryRepository.deleteMemory(customerId, memoryId, cause, at, opId, seen)) {
            throw if (seen == null) MemoryNotFoundException() else refusal(customerId, memoryId)
        }
        // Off the request path, like the history purge: the replies that listed
        // it stop showing it
        appScope.launch {
            conversationIds.forEach { conversationId ->
                try {
                    conversationService.removeLearnedFact(conversationId, memoryId, customerId)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn("Could not remove memory $memoryId from the replies of $conversationId: ${e.message}")
                }
            }
        }
        appScope.launch {
            runIds.forEach { runId ->
                try {
                    forgetInRun(customerId, runId, memoryId)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn("Could not remove memory $memoryId from run $runId: ${e.message}")
                }
            }
        }
        appScope.launch {
            try {
                purgeRepository.deleteMemoryHistory(customerId, memoryId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.error("Error deleting history of memory $memoryId", e)
            }
            memoryVectorService.delete(customerId, memoryId)
            memoryRepository.deleteVersions(memoryId)
        }
    }

    /** Re-encodes the memory for search after its text changed. */
    fun reindex(customerId: String, memoryId: String) {
        appScope.launch {
            memoryRepository.getMemory(customerId, memoryId)?.let { memoryVectorService.encode(customerId, it) }
        }
    }

    /** Where [placements] apply, in words: "Profile · core", "Project Launch · episodic". */
    suspend fun placementLabels(customerId: String, placements: List<MemoryPlacement>): String =
        placements.map { placement ->
            val where = placement.projectId?.let { id -> "Project ${projectRepository.getProject(customerId, id)?.name ?: id}" } ?: "Profile"
            "$where · ${placement.kind.name.lowercase()}"
        }.joinToString("\n")

    /**
     * Moves every memory's old change log into its versions, for memories
     * nobody has opened since versions began. Dry run unless [apply].
     */
    suspend fun migrateHistory(apply: Boolean): MemoryHistoryMigrationReport {
        val pending = memoryRepository.scanUnversioned()
        var moved = 0
        if (apply) pending.forEach { (customerId, memory) ->
            if (memoryRepository.ensureVersioned(customerId, memory) != null) moved++
        }
        logger.info("Memory history migration (apply={}): {} memories pending, {} moved", apply, pending.size, moved)
        return MemoryHistoryMigrationReport(
            pending = pending.size,
            customers = pending.map { it.first }.distinct().size,
            moved = moved,
            applied = apply,
        )
    }

    /** Runs outlive a memory because they explain its siblings, so they keep only that it existed. */
    private suspend fun forgetInRun(customerId: String, runId: String, memoryId: String) {
        val run = memoryRepository.getRun(customerId, runId) ?: return
        if (run.operations.none { it.memoryId == memoryId && (it.text != null || it.reason != null) }) return
        memoryRepository.putRun(
            customerId,
            run.copy(operations = run.operations.map { if (it.memoryId == memoryId) it.copy(text = null, reason = null) else it })
        )
    }

    /** Why a conditional write was refused: the memory is gone, or it changed. */
    private suspend fun refusal(customerId: String, memoryId: String): Exception =
        if (memoryRepository.getMemory(customerId, memoryId) == null) MemoryNotFoundException()
        else MemoryConflictException(MemoryMessage.MEMORY_CHANGED_WHILE_EDITING)

    internal suspend fun requireProject(customerId: String, projectId: String) {
        projectRepository.getProject(customerId, projectId)
            ?: throw MemoryRequestException(MemoryMessage.MEMORY_PROJECT_NOT_FOUND, params("projectId" to projectId))
    }

    internal fun validText(text: String): String {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) throw MemoryRequestException(MemoryMessage.MEMORY_TEXT_BLANK)
        if (trimmed.length > MAX_TEXT_CHARS) throw MemoryRequestException(MemoryMessage.MEMORY_TEXT_TOO_LONG, params("max" to MAX_TEXT_CHARS))
        return trimmed
    }

    private data class ConversationInfo(val title: String?, val available: Boolean)

    /** Title and availability of each conversation, read once per id. */
    private suspend fun conversationInfo(customerId: String, conversationIds: List<String>): Map<String, ConversationInfo> =
        coroutineScope {
            conversationIds.distinct().map { id ->
                async {
                    id to try {
                        ConversationInfo(conversationService.getConversationTitle(id, customerId), available = true)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        ConversationInfo(title = null, available = false)
                    }
                }
            }.awaitAll().toMap()
        }

    /** The user's own message that caused the change, shortened. Other people's words are never quoted. */
    private suspend fun youSaid(customerId: String, change: MemoryChange): String? {
        val conversationId = change.conversationId ?: return null
        val messageId = change.messageId ?: return null
        val message = try {
            conversationService.getMessage(conversationId, messageId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            logger.warn("Could not read message $messageId for memory change ${change.changeId}: ${e.message}")
            null
        } ?: return null
        if (message.customerId != customerId || message.role != "user") return null
        val text = message.text.trim()
        return if (text.length <= MAX_QUOTE_CHARS) text else text.take(MAX_QUOTE_CHARS).trimEnd() + "…"
    }

    companion object {
        const val MAX_TEXT_CHARS = 500
        const val MAX_QUOTE_CHARS = 280
        const val MAX_USAGE_PAGE = 50
    }
}

@kotlinx.serialization.Serializable
data class MemoryHistoryMigrationReport(
    /** Memories whose history wasn't in versions yet. */
    val pending: Int,
    val customers: Int,
    /** Memories moved by this run (0 on a dry run). */
    val moved: Int,
    val applied: Boolean,
)

/**
 * A message as a one-paragraph quote: markdown marks, code fences, links and
 * list bullets removed, whitespace collapsed. Replies are markdown; a quote
 * of "**learn Rive next** ### Why" reads as noise.
 */
internal fun plainQuote(markdown: String): String = markdown
    .replace(Regex("```[\\s\\S]*?```"), " ")
    .replace(Regex("`([^`]*)`"), "$1")
    .replace(Regex("!?\\[([^\\]]*)]\\([^)]*\\)"), "$1")
    .replace(Regex("(?m)^\\s{0,3}#{1,6}\\s+"), "")
    .replace(Regex("(?m)^\\s*>\\s?"), "")
    .replace(Regex("(?m)^\\s*(?:[-*+]|\\d+[.)])\\s+"), "")
    .replace(Regex("(\\*\\*|__)(.+?)\\1"), "$2")
    .replace(Regex("(?<![\\w*])\\*(?!\\s)(.+?)(?<!\\s)\\*(?![\\w*])"), "$1")
    .replace(Regex("\\s+"), " ")
    .trim()
