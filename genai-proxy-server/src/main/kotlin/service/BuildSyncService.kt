package com.genflowly.service

import com.genflowly.DynamoDBConstants.ARCHIVED_AT_KEY
import com.genflowly.DynamoDBConstants.BUILD_CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_AGENT_ID_KEY
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_SYNC_CLIENT_ID_KEY
import com.genflowly.DynamoDBConstants.LAST_READ_AT_KEY
import com.genflowly.DynamoDBConstants.LAST_REPLY_AT_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.PARENT_CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.PINNED_AT_KEY
import com.genflowly.DynamoDBConstants.PIN_UPDATED_AT_KEY
import com.genflowly.DynamoDBConstants.PROJECT_ID_KEY
import com.genflowly.DynamoDBConstants.PROJECT_NAME_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.invalidInput
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AgentCategory
import com.genflowly.models.GraphNodeTypes
import com.genflowly.models.Message
import com.genflowly.models.VersionReason
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ConversationRepository.BuildConversationSync
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.LocalEventsResult
import com.genflowly.repository.ProjectRepository
import java.time.Duration
import java.time.Instant
import java.time.format.DateTimeParseException
import java.util.Base64
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

private val logger = KotlinLogging.logger {}

/**
 * The Mac app's offline-first Build space, mirrored on the server: a push applies the rows a Mac
 * wrote while offline (agents, projects, conversations, pins, messages, tombstones and the audit
 * record of the jobs it ran), and a pull answers everything of the account's build space that
 * changed since a cursor, server-run conversations included.
 *
 * Every row is the caller's and in the build space whatever the Mac says. Titles, projects,
 * read marks and pins are last-writer-wins by the Mac's `updatedAt` against the row's sync
 * clock ([SYNC_UPDATED_AT_KEY], [PIN_UPDATED_AT_KEY]); an `updatedAt` more than
 * [CLOCK_TOLERANCE] ahead of the server is clamped to now and the clamp goes back in the reply.
 * Messages are inserted once and never changed; a message takes the sequence after its parent,
 * and after anything newer in the conversation, as a fork's message does. Tombstones win over
 * the same push's edits. Agents go first, so a conversation may name an agent the same push
 * created; a Mac's agent id maps to the server's through [GRAPH_SYNC_CLIENT_ID_KEY] and the
 * reply's `agentIds`.
 *
 * The pull runs in two phases behind one opaque cursor: the first pull (no cursor) reads the
 * whole history page by page from the Build listing index, then the cursor switches to the
 * sync sequence ([BuildSyncSequenceRepository]) and every later pull answers the rows numbered
 * after it, in that order. Projects and Code agents ride along: all of them on the first
 * history page, then those numbered within each page's range.
 */
class BuildSyncService(
    private val conversations: ConversationRepository,
    private val projects: ProjectRepository,
    private val projectService: ProjectService,
    private val conversationManagement: ConversationManagementService,
    private val graphRepository: GraphRepository,
    private val graphService: GraphService,
    private val agentSpecs: AgentSpecService,
    private val sequence: BuildSyncSequenceRepository,
    private val codingAudit: CodingAuditRepository? = null,
    private val clock: () -> Instant = Instant::now,
) {

    /** A row the push didn't take, and why; the rest of the push applied. */
    data class Rejected(val table: String, val id: String, val code: ServerMessage, val params: Map<String, String> = emptyMap())

    /** A row whose `updatedAt` was ahead of the server's clock, and the value the server kept. */
    data class Clamped(val table: String, val id: String, val updatedAt: String)

    class PushResult(
        val cursor: String,
        val agentIds: Map<String, String>,
        val rejected: List<Rejected>,
        val clamped: List<Clamped>,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("cursor", cursor)
            put("agentIds", JsonObject(agentIds.mapValues { JsonPrimitive(it.value) }))
            put("rejected", buildJsonArray {
                rejected.forEach { r ->
                    add(buildJsonObject {
                        put("table", r.table)
                        put("id", r.id)
                        put("code", r.code.name)
                        if (r.params.isNotEmpty()) put("params", JsonObject(r.params.mapValues { JsonPrimitive(it.value) }))
                    })
                }
            })
            put("clamped", buildJsonArray {
                clamped.forEach { c -> add(buildJsonObject { put("table", c.table); put("id", c.id); put("updatedAt", c.updatedAt) }) }
            })
        }
    }

    /** The push as parsed: each table's rows, missing tables empty. */
    private class Push(private val body: JsonObject) {
        fun rows(table: String): List<JsonObject> = (body[table] as? JsonArray)?.filterIsInstance<JsonObject>().orEmpty()
        val agents = rows(AGENTS)
        val conversations = rows(CONVERSATIONS)
        val messages = rows(MESSAGES)
        val projects = rows(PROJECTS)
        val pins = rows(PINS)
        val tombstones = rows(TOMBSTONES)
        val jobs = rows(JOBS)
    }

    /** One push's bookkeeping. */
    private inner class PushContext(val customerId: String) {
        val now: Instant = clock()
        val rejected = mutableListOf<Rejected>()
        val clamped = mutableListOf<Clamped>()
        val agentIds = linkedMapOf<String, String>()

        /** [value] as an instant no later than [CLOCK_TOLERANCE] after now; null when it isn't a time. */
        fun clampedTime(table: String, id: String, value: String?, report: Boolean): String? {
            val at = value?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
            if (at <= now.plus(CLOCK_TOLERANCE)) return at.toString()
            if (report) clamped += Clamped(table, id, now.toString())
            return now.toString()
        }

        fun reject(table: String, id: String, code: ServerMessage, vararg params: Pair<String, String>) {
            rejected += Rejected(table, id, code, params.toMap())
        }
    }

    // ─── Push ─────────────────────────────────────────────────────────────────

    /**
     * Applies [body]'s rows for [customerId] and answers the cursor to pull from, the agent id
     * map, the rows refused and the clocks clamped.
     * @throws com.genflowly.messages.InvalidInputException SYNC_BAD_ID when a row's id isn't one the Mac makes; nothing is applied then.
     */
    suspend fun push(customerId: String, body: JsonObject): PushResult {
        val push = Push(body)
        validateIds(push)
        val context = PushContext(customerId)
        val graphRows = graphRepository.listCustomerGraphRows(customerId).filterNot { it.containsKey(DELETED_AT_KEY) }.toMutableList()

        applyAgents(context, push.agents, graphRows)
        val deletedConversations = push.tombstones.filter { it.string("table") == CONVERSATIONS }.mapNotNull { it.string("id") }.toSet()
        val deletedProjects = push.tombstones.filter { it.string("table") == PROJECTS }.mapNotNull { it.string("id") }.toSet()
        applyTombstones(context, push.tombstones)
        val knownProjects = applyProjects(context, push.projects.filterNot { it.string("id") in deletedProjects }, deletedProjects)
        applyConversations(context, push.conversations.filterNot { it.string("id") in deletedConversations }, graphRows, knownProjects)
        applyPins(context, push.pins.filterNot { it.string("id") in deletedConversations })
        applyMessages(context, push.messages)
        applyJobs(context, push.jobs)

        return PushResult(encode(Cursor.Changes(sequence.current(customerId))), context.agentIds, context.rejected, context.clamped)
    }

    private fun validateIds(push: Push) {
        fun check(table: String, id: String?, server: Regex? = null) {
            if (id == null || UUID_V4.matches(id) || server?.matches(id) == true) return
            invalidInput(SyncMessage.SYNC_BAD_ID, "id" to id, "table" to table)
        }
        push.agents.forEach { check(AGENTS, it.string("id") ?: "") }
        push.conversations.forEach { check(CONVERSATIONS, it.string("id") ?: "") }
        push.pins.forEach { check(PINS, it.string("id") ?: "") }
        push.projects.forEach { check(PROJECTS, it.string("id") ?: "", SERVER_PROJECT_ID) }
        push.tombstones.forEach { check(TOMBSTONES, it.string("id") ?: "", SERVER_PROJECT_ID) }
        push.messages.forEach {
            check(MESSAGES, it.string("id") ?: "")
            check(MESSAGES, it.string("conversationId") ?: "")
            it.string("previousMessageId")?.takeIf { p -> p.isNotBlank() }?.let { p -> check(MESSAGES, p) }
        }
    }

    private suspend fun applyAgents(context: PushContext, rows: List<JsonObject>, graphRows: MutableList<Map<String, AttributeValue>>) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            val updatedAt = context.clampedTime(AGENTS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(AGENTS, id, SyncMessage.SYNC_BAD_ROW, "table" to AGENTS, "field" to "updatedAt"); continue }
            val spec = row["spec"]
            val (text, format) = when (spec) {
                is JsonObject -> spec.toString() to "json"
                is JsonPrimitive -> if (spec.isString) spec.content to row.string("format") else null to null
                else -> null to null
            }
            if (text == null) { context.reject(AGENTS, id, SyncMessage.SYNC_BAD_ROW, "table" to AGENTS, "field" to "spec"); continue }
            val request = try {
                agentSpecs.importRequest(context.customerId, text, format, null)
            } catch (e: AgentSpecInvalidException) {
                context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_INVALID, "detail" to e.issues.joinToString(" ") { it.message }); continue
            } catch (e: IllegalArgumentException) {
                context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_INVALID, "detail" to e.message.orEmpty()); continue
            }
            if (request.nodes.any { !GraphNodeTypes.isCoding(it.nodeType) }) {
                context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_NOT_CODING); continue
            }
            val existing = graphRows.firstOrNull { it[GRAPH_SYNC_CLIENT_ID_KEY]?.s() == id }
            try {
                if (existing == null) {
                    val created = graphService.createGraphAgent(context.customerId, request.copy(category = AgentCategory.CODE.name), reason = VersionReason.IMPORTED)
                    graphRepository.setGraphSyncClientId(created.graphId, id)
                    graphRows += mapOf(GRAPH_ID_KEY to av(created.graphId), GRAPH_SYNC_CLIENT_ID_KEY to av(id))
                    context.agentIds[id] = created.graphId
                    logger.info { "Build sync: created agent ${created.graphId} from the Mac's $id for ${context.customerId}" }
                } else {
                    val graphId = existing[GRAPH_ID_KEY]?.s() ?: continue
                    context.agentIds[id] = graphId
                    val published = graphService.publishedAgent(graphId) ?: continue
                    val serverAt = published.updatedAt?.let { runCatching { Instant.parse(it) }.getOrNull() }
                    if (serverAt != null && !Instant.parse(updatedAt).isAfter(serverAt)) continue
                    val snapshot = EditorGraph(
                        name = request.name,
                        category = AgentCategory.CODE.name,
                        maxIterations = request.maxIterations,
                        inputName = request.inputName,
                        entryPoint = request.entryPoint,
                        edges = request.edges,
                        nodes = request.nodes.map { EditorGraphNode(it.tempId, it.nodeType, it.name, it.config) },
                    )
                    val plan = graphService.planAgentCommit(
                        context.customerId, graphId, published, snapshot, version = published.version + 1,
                        isDefault = published.row[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false,
                    )
                    graphService.commitAgent(context.customerId, plan, published, VersionReason.IMPORTED, refusedIsConflict = false)
                }
            } catch (e: IllegalArgumentException) {
                context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_INVALID, "detail" to e.message.orEmpty())
            }
        }
    }

    private suspend fun applyTombstones(context: PushContext, rows: List<JsonObject>) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            when (val table = row.string("table")) {
                CONVERSATIONS -> try {
                    conversationManagement.deleteConversation(id, context.customerId)
                } catch (e: Exception) {
                    if (e is HasServerMessage) logger.info { "Build sync: tombstone of conversation $id found nothing to delete" } else throw e
                }
                PROJECTS -> try {
                    projectService.deleteProject(context.customerId, id)
                } catch (_: ProjectNotFoundException) {
                }
                else -> context.reject(TOMBSTONES, id, SyncMessage.SYNC_BAD_ROW, "table" to TOMBSTONES, "field" to "table")
            }
        }
    }

    /** Applies the projects; answers the ids the push and the server know, for the conversations' project refs. */
    private suspend fun applyProjects(context: PushContext, rows: List<JsonObject>, deleted: Set<String>): MutableSet<String> {
        val known = mutableSetOf<String>()
        for (row in rows) {
            val id = row.string("id") ?: continue
            val name = row.string("name")?.trim()?.takeIf { it.isNotEmpty() && it.length <= ProjectService.MAX_NAME_LENGTH }
            if (name == null) { context.reject(PROJECTS, id, SyncMessage.SYNC_BAD_ROW, "table" to PROJECTS, "field" to "name"); continue }
            val updatedAt = context.clampedTime(PROJECTS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(PROJECTS, id, SyncMessage.SYNC_BAD_ROW, "table" to PROJECTS, "field" to "updatedAt"); continue }
            val createdAt = context.clampedTime(PROJECTS, id, row.string("createdAt"), report = false) ?: updatedAt
            projects.upsertBuildProject(context.customerId, id, name, createdAt, updatedAt)
            known += id
        }
        known -= deleted
        return known
    }

    private suspend fun applyConversations(
        context: PushContext,
        rows: List<JsonObject>,
        graphRows: List<Map<String, AttributeValue>>,
        knownProjects: MutableSet<String>,
    ) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            val updatedAt = context.clampedTime(CONVERSATIONS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(CONVERSATIONS, id, SyncMessage.SYNC_BAD_ROW, "table" to CONVERSATIONS, "field" to "updatedAt"); continue }
            val createdAt = context.clampedTime(CONVERSATIONS, id, row.string("createdAt"), report = false) ?: updatedAt
            val agentId = row.string("agentId")?.let { ref ->
                when {
                    ref.startsWith(BUNDLED_AGENT_PREFIX) -> ref
                    UUID_V4.matches(ref) -> context.agentIds[ref] ?: graphRows.firstOrNull { it[GRAPH_SYNC_CLIENT_ID_KEY]?.s() == ref }?.get(GRAPH_ID_KEY)?.s()
                        ?: run { context.reject(CONVERSATIONS, id, SyncMessage.SYNC_UNKNOWN_AGENT); return@let null }
                    else -> ref
                }
            }
            if (context.rejected.any { it.table == CONVERSATIONS && it.id == id }) continue
            val projectId = row.string("projectId")?.takeIf { pid ->
                pid in knownProjects || (projects.getProject(context.customerId, pid) != null).also { if (it) knownProjects += pid }
            }
            conversations.upsertBuildConversation(
                context.customerId,
                BuildConversationSync(
                    conversationId = id,
                    title = row.string("title")?.take(MAX_TITLE_LENGTH),
                    projectId = projectId,
                    lastReadAt = context.clampedTime(CONVERSATIONS, id, row.string("lastReadAt"), report = false),
                    agentId = agentId,
                    client = row.string("client") ?: MAC_CLIENT,
                    createdAt = createdAt,
                    updatedAt = updatedAt,
                ),
            )
        }
    }

    private suspend fun applyPins(context: PushContext, rows: List<JsonObject>) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            val updatedAt = context.clampedTime(PINS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(PINS, id, SyncMessage.SYNC_BAD_ROW, "table" to PINS, "field" to "updatedAt"); continue }
            val pinnedAt = context.clampedTime(PINS, id, row.string("pinnedAt"), report = false)
            if (!conversations.setBuildPin(context.customerId, id, pinnedAt, updatedAt) && conversations.getConversationRow(context.customerId, id) == null) {
                context.reject(PINS, id, SyncMessage.SYNC_UNKNOWN_CONVERSATION)
            }
        }
    }

    /** A conversation's messages as the push works through it: what the server has, plus what the push inserted. */
    private class Thread(val row: Map<String, AttributeValue>?, messages: List<Message>) {
        val sequences = messages.associate { it.messageId to (it.sequence ?: 0) }.toMutableMap()
        var latest = messages.maxOfOrNull { it.sequence ?: 0 } ?: 0
        val live get() = row != null && !row.containsKey(ARCHIVED_AT_KEY)
    }

    private suspend fun applyMessages(context: PushContext, rows: List<JsonObject>) {
        val threads = mutableMapOf<String, Thread>()
        suspend fun threadOf(conversationId: String): Thread = threads.getOrPut(conversationId) {
            val row = conversations.getConversationRow(context.customerId, conversationId)
            Thread(row, if (row == null) emptyList() else conversations.getMessagesForConversation(conversationId))
        }
        // Parents go before their children, whatever order the push lists them in: a message whose
        // parent is in the push waits for it; one whose parent never comes is refused.
        val pending = rows.toMutableList()
        var progress = true
        while (pending.isNotEmpty() && progress) {
            progress = false
            val iterator = pending.iterator()
            while (iterator.hasNext()) {
                val row = iterator.next()
                val id = row.string("id")
                val conversationId = row.string("conversationId")
                if (id == null || conversationId == null) { iterator.remove(); continue }
                val thread = threadOf(conversationId)
                if (!thread.live) {
                    context.reject(MESSAGES, id, SyncMessage.SYNC_UNKNOWN_CONVERSATION); iterator.remove(); progress = true; continue
                }
                if (id in thread.sequences) { iterator.remove(); progress = true; continue }
                val parentId = row.string("previousMessageId")?.takeIf { it.isNotBlank() }
                val parentSequence = if (parentId == null) 0 else thread.sequences[parentId]
                if (parentSequence == null) {
                    if (pending.none { it.string("id") == parentId && it.string("conversationId") == conversationId && it !== row }) {
                        context.reject(MESSAGES, id, SyncMessage.SYNC_UNKNOWN_PARENT); iterator.remove(); progress = true
                    }
                    continue
                }
                val message = messageOf(context, row, id, conversationId, parentId, maxOf(parentSequence + 1, thread.latest + 1), thread.row)
                if (message == null) { iterator.remove(); progress = true; continue }
                if (conversations.insertBuildMessage(context.customerId, message)) {
                    thread.sequences[id] = message.sequence ?: 0
                    thread.latest = maxOf(thread.latest, message.sequence ?: 0)
                } else {
                    thread.sequences[id] = thread.sequences[id] ?: (message.sequence ?: 0)
                }
                iterator.remove(); progress = true
            }
        }
        pending.forEach { row -> row.string("id")?.let { context.reject(MESSAGES, it, SyncMessage.SYNC_UNKNOWN_PARENT) } }
    }

    private fun messageOf(
        context: PushContext,
        row: JsonObject,
        id: String,
        conversationId: String,
        parentId: String?,
        sequence: Int,
        conversation: Map<String, AttributeValue>?,
    ): Message? {
        val role = row.string("role")?.takeIf { it == "user" || it == "assistant" }
            ?: run { context.reject(MESSAGES, id, SyncMessage.SYNC_BAD_ROW, "table" to MESSAGES, "field" to "role"); return null }
        val text = row.string("text")
            ?: run { context.reject(MESSAGES, id, SyncMessage.SYNC_BAD_ROW, "table" to MESSAGES, "field" to "text"); return null }
        val createdAt = context.clampedTime(MESSAGES, id, row.string("createdAt"), report = false) ?: context.now.toString()
        val aiConfig = (row["aiConfig"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().mapNotNull { config ->
            val vendor = config.string("aiVendor")?.let { name -> AIVendor.entries.firstOrNull { it.name == name } } ?: return@mapNotNull null
            AIConfig(aiVendor = vendor, model = config.string("model") ?: "")
        }
        return Message(
            messageId = id,
            conversationId = conversationId,
            text = text,
            client = row.string("client") ?: conversation?.get("client")?.s() ?: MAC_CLIENT,
            role = role,
            customerId = context.customerId,
            sequence = sequence,
            systemPrompt = "",
            aiConfig = aiConfig,
            previousMessageId = parentId ?: "",
            toolCallsJson = row.string("toolCallsJson"),
            toolResultsJson = row.string("toolResultsJson"),
            activityJson = row.string("activityJson"),
            stopReason = row.string("stopReason"),
            errorJson = row.string("errorJson"),
            inputTokens = row.int("inputTokens"),
            outputTokens = row.int("outputTokens"),
            totalTokens = row.int("totalTokens"),
            costUsd = (row["costUsd"] as? JsonPrimitive)?.doubleOrNull,
            createdAt = createdAt,
        )
    }

    private suspend fun applyJobs(context: PushContext, rows: List<JsonObject>) {
        val audit = codingAudit ?: return
        for (row in rows) {
            val record = row["record"] as? JsonObject
            val jobId = record?.string("jobId")?.takeIf { JOB_ID.matches(it) }
            if (record == null || jobId == null) {
                context.reject(JOBS, record?.string("jobId") ?: "", SyncMessage.SYNC_BAD_ROW, "table" to JOBS, "field" to "jobId"); continue
            }
            val events = (row["events"] as? JsonArray).orEmpty()
            if (events.any { it !is JsonObject || ((it["seq"] as? JsonPrimitive)?.intOrNull ?: 0) < 1 }) {
                context.reject(JOBS, jobId, DesktopMessage.DESKTOP_EVENTS_INVALID); continue
            }
            if (events.size > MAX_EVENTS_PER_JOB) {
                context.reject(JOBS, jobId, DesktopMessage.DESKTOP_EVENTS_TOO_MANY, "max" to MAX_EVENTS_PER_JOB.toString()); continue
            }
            if (events.any { it.toString().length > MAX_EVENT_CHARS }) {
                context.reject(JOBS, jobId, DesktopMessage.DESKTOP_EVENT_TOO_LARGE, "max" to MAX_EVENT_CHARS.toString()); continue
            }
            val chunks = (row["diffChunks"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            val created = audit.putLocalJob(context.customerId, record)
            if (!created) {
                val existing = audit.getLocalJob(context.customerId, jobId)
                if (existing == null) { context.reject(JOBS, jobId, SyncMessage.SYNC_BAD_ROW, "table" to JOBS, "field" to "jobId"); continue }
                val status = record.string("status")
                if (existing.fields["status"]?.s() == CodingAuditRepository.RUNNING && status != null && status != CodingAuditRepository.RUNNING) {
                    audit.recordEnd(
                        context.customerId, jobId, status,
                        result = endResult(record, chunks), code = record.string("errorCode"), params = record["errorParams"],
                    )
                }
            }
            if (events.isNotEmpty()) {
                when (val stored = audit.putLocalEvents(context.customerId, jobId, events.map { it as JsonObject })) {
                    is LocalEventsResult.Gap -> context.reject(JOBS, jobId, DesktopMessage.DESKTOP_EVENTS_GAP, "jobId" to jobId, "expectedSeq" to stored.expectedSeq.toString())
                    LocalEventsResult.NotFound -> context.reject(JOBS, jobId, SyncMessage.SYNC_BAD_ROW, "table" to JOBS, "field" to "jobId")
                    is LocalEventsResult.Stored -> Unit
                }
            }
            if (created && chunks.isNotEmpty()) audit.putLocalDiff(context.customerId, jobId, chunks)
        }
    }

    /** A Mac-run job's end as `recordEnd` reads a runner's result, the diff from its chunks. */
    private fun endResult(record: JsonObject, chunks: List<String>): JsonObject = buildJsonObject {
        for (key in listOf("finalAnswer", "exitStatus", "usage", "git", "filesChanged", "diffTruncated")) record[key]?.let { put(key, it) }
        if (chunks.isNotEmpty()) put("diff", chunks.joinToString(""))
    }

    // ─── Pull ─────────────────────────────────────────────────────────────────

    /** Where a pull continues: the history's index page, or the sequence number read up to. */
    private sealed class Cursor {
        abstract val seq: Long
        /** The first pull, page by page over the Build listing; [seq] is the sequence when it began. */
        data class History(override val seq: Long, val key: Map<String, String>?) : Cursor()
        /** Every later pull: the rows numbered after [seq]. */
        data class Changes(override val seq: Long) : Cursor()
    }

    private fun encode(cursor: Cursor): String {
        val values = when (cursor) {
            is Cursor.History -> mapOf("phase" to "history", "seq" to cursor.seq.toString()) + cursor.key.orEmpty()
            is Cursor.Changes -> mapOf("phase" to "changes", "seq" to cursor.seq.toString())
        }
        return Base64.getUrlEncoder().withoutPadding().encodeToString(Json.encodeToString(cursorSerializer, values).toByteArray())
    }

    /** The cursor [since] stands for; null starts the history. Refused unless it is this account's. */
    private fun decode(customerId: String, since: String?): Cursor? {
        if (since.isNullOrBlank()) return null
        val values = try {
            Json.decodeFromString(cursorSerializer, String(Base64.getUrlDecoder().decode(since.trim())))
        } catch (e: Exception) {
            invalidInput(SyncMessage.SYNC_CURSOR_INVALID)
        }
        val seq = values["seq"]?.toLongOrNull() ?: invalidInput(SyncMessage.SYNC_CURSOR_INVALID)
        return when (values["phase"]) {
            "changes" -> Cursor.Changes(seq)
            "history" -> {
                val key = values - setOf("phase", "seq")
                if (key.isEmpty()) Cursor.History(seq, null)
                else {
                    if (key[BUILD_CUSTOMER_ID_KEY] != customerId || key[CUSTOMER_ID_KEY] != customerId) invalidInput(SyncMessage.SYNC_CURSOR_INVALID)
                    Cursor.History(seq, key)
                }
            }
            else -> invalidInput(SyncMessage.SYNC_CURSOR_INVALID)
        }
    }

    /**
     * The build space of [customerId] as it changed since [since] (null: from the beginning),
     * at most [limit] conversations a page, with the cursor to continue from.
     * @throws com.genflowly.messages.InvalidInputException SYNC_CURSOR_INVALID for a cursor that isn't this account's.
     */
    suspend fun pull(customerId: String, since: String?, limit: Int): JsonObject {
        val cursor = decode(customerId, since) ?: Cursor.History(sequence.current(customerId), null)
        val out = PullPage()
        val next: Cursor
        when (cursor) {
            is Cursor.History -> {
                val page = conversations.listBuildRowsByActivity(customerId, cursor.key?.mapValues { av(it.value) }, limit)
                page.rows.forEach { out.conversation(it, messagesSince = null) }
                if (cursor.key == null) {
                    projects.listBuildProjectRows(customerId).forEach { out.project(it) }
                    codeAgents(customerId).forEach { out.agent(it) }
                }
                val nextKey = page.nextKey?.mapValues { it.value.s() ?: it.value.n() ?: "" }
                next = if (nextKey != null) Cursor.History(cursor.seq, nextKey) else Cursor.Changes(cursor.seq)
                out.hasMore = nextKey != null
            }
            is Cursor.Changes -> {
                val upper = sequence.current(customerId)
                val page = conversations.listBuildRowsBySequence(customerId, cursor.seq, upper, limit)
                page.rows.forEach { out.conversation(it, messagesSince = cursor.seq) }
                val bound = if (page.nextKey != null) page.rows.last().seq() ?: upper else upper
                projects.listBuildProjectRows(customerId).filter { it.seq()?.let { s -> s > cursor.seq && s <= bound } == true }.forEach { out.project(it) }
                codeAgents(customerId, since = cursor.seq, upper = bound).forEach { out.agent(it) }
                next = Cursor.Changes(bound)
                out.hasMore = page.nextKey != null
            }
        }
        return out.toJson(encode(next))
    }

    /** A Code agent for the pull: its live row and spec, or the row of a deleted or no longer Code agent (a tombstone). */
    private class PulledAgent(val row: Map<String, AttributeValue>, val spec: JsonObject?)

    /**
     * The customer's Code agents: every live one when [since] is null (the history), else the
     * agents numbered in ([since], [upper]], live Code ones with their spec and the rest as
     * tombstones.
     */
    private suspend fun codeAgents(customerId: String, since: Long? = null, upper: Long = Long.MAX_VALUE): List<PulledAgent> {
        val rows = graphRepository.listCustomerGraphRows(customerId)
            .filter { row -> since == null || row.seq()?.let { it > since && it <= upper } == true }
        if (rows.isEmpty()) return emptyList()
        val nodeIds = rows.filterNot { it.containsKey(DELETED_AT_KEY) }.flatMap { row -> row[GRAPH_NODE_IDS_KEY]?.l()?.mapNotNull { it.s() }.orEmpty() }
        val typeById = graphRepository.getCustomerGraphNodes(nodeIds).associate { (it["nodeId"]?.s() ?: "") to it[NODE_TYPE_KEY]?.s() }
        return rows.mapNotNull { row ->
            val graphId = row[GRAPH_ID_KEY]?.s() ?: return@mapNotNull null
            val deleted = row.containsKey(DELETED_AT_KEY)
            val isCode = !deleted && AgentCategory.of(
                row[GRAPH_NODE_IDS_KEY]?.l()?.map { typeById[it.s()] }.orEmpty(),
                row[GRAPH_CATEGORY_KEY]?.s() ?: AgentCategory.CONVERSATION.name,
            ) == AgentCategory.CODE.name
            when {
                isCode -> PulledAgent(row, runCatching { agentSpecs.export(customerId, graphId) }.getOrNull() ?: return@mapNotNull null)
                since == null -> null
                else -> PulledAgent(row, null)
            }
        }
    }

    /** One pull's answer as it is gathered. */
    private inner class PullPage {
        val conversations = mutableListOf<JsonObject>()
        val messages = mutableListOf<JsonObject>()
        val projects = mutableListOf<JsonObject>()
        val pins = mutableListOf<JsonObject>()
        val tombstones = mutableListOf<JsonObject>()
        val agents = mutableListOf<JsonObject>()
        var hasMore = false

        /** A conversation row and its messages: all of them, or those numbered after [messagesSince]. */
        suspend fun conversation(row: Map<String, AttributeValue>, messagesSince: Long?) {
            val id = row[CONVERSATION_ID_KEY]?.s() ?: return
            row[ARCHIVED_AT_KEY]?.s()?.let { tombstones += tombstone(CONVERSATIONS, id, it); return }
            conversations += buildJsonObject {
                put("id", id)
                put("title", row["title"]?.s())
                put("projectId", row[PROJECT_ID_KEY]?.s())
                put("pinnedAt", row[PINNED_AT_KEY]?.s())
                put("lastReadAt", row[LAST_READ_AT_KEY]?.s())
                put("lastReplyAt", row[LAST_REPLY_AT_KEY]?.s())
                put("agentId", row[CONVERSATION_AGENT_ID_KEY]?.s())
                put("parentConversationId", row[PARENT_CONVERSATION_ID_KEY]?.s())
                put("client", row["client"]?.s())
                put("createdAt", row["createdAt"]?.s())
                put("updatedAt", row[SYNC_UPDATED_AT_KEY]?.s() ?: row["createdAt"]?.s())
                put("activityAt", row["updatedAt"]?.s())
            }
            pins += buildJsonObject {
                put("id", id)
                put("pinnedAt", row[PINNED_AT_KEY]?.s())
                put("updatedAt", row[PIN_UPDATED_AT_KEY]?.s() ?: row[PINNED_AT_KEY]?.s() ?: row["createdAt"]?.s())
            }
            this@BuildSyncService.conversations.getMessagesForConversation(id)
                .filter { messagesSince == null || (it.syncSeq ?: -1) > messagesSince }
                .sortedBy { it.sequence ?: 0 }
                .forEach { messages += messageJson(it) }
        }

        fun project(row: Map<String, AttributeValue>) {
            val id = row[PROJECT_ID_KEY]?.s() ?: return
            row[DELETED_AT_KEY]?.s()?.let { tombstones += tombstone(PROJECTS, id, it); return }
            projects += buildJsonObject {
                put("id", id)
                put("name", row[PROJECT_NAME_KEY]?.s())
                put("createdAt", row["createdAt"]?.s())
                put("updatedAt", row["updatedAt"]?.s())
            }
        }

        fun agent(pulled: PulledAgent) {
            val id = pulled.row[GRAPH_ID_KEY]?.s() ?: return
            val spec = pulled.spec
            if (spec == null) {
                tombstones += tombstone(AGENTS, id, pulled.row[DELETED_AT_KEY]?.s() ?: pulled.row["updatedAt"]?.s() ?: clock().toString())
                return
            }
            agents += buildJsonObject {
                put("id", id)
                put("clientId", pulled.row[GRAPH_SYNC_CLIENT_ID_KEY]?.s())
                put("updatedAt", pulled.row["updatedAt"]?.s() ?: pulled.row["createdAt"]?.s())
                put("spec", spec)
            }
        }

        fun toJson(cursor: String): JsonObject = buildJsonObject {
            put("cursor", cursor)
            put("hasMore", hasMore)
            put(CONVERSATIONS, JsonArray(conversations))
            put(MESSAGES, JsonArray(messages))
            put(PROJECTS, JsonArray(projects))
            put(PINS, JsonArray(pins))
            put(TOMBSTONES, JsonArray(tombstones))
            put(AGENTS, JsonArray(agents))
        }
    }

    private fun tombstone(table: String, id: String, deletedAt: String) = buildJsonObject {
        put("table", table)
        put("id", id)
        put("deletedAt", deletedAt)
    }

    private fun messageJson(message: Message): JsonObject = buildJsonObject {
        put("id", message.messageId)
        put("conversationId", message.conversationId)
        put("role", message.role)
        put("text", message.text)
        put("previousMessageId", message.previousMessageId?.takeIf { it.isNotBlank() })
        put("sequence", message.sequence)
        put("createdAt", message.createdAt)
        put("aiConfig", buildJsonArray {
            message.aiConfig.forEach { add(buildJsonObject { put("aiVendor", it.aiVendor.name); put("model", it.model) }) }
        })
        message.activityJson?.let { put("activityJson", it) }
        message.toolCallsJson?.let { put("toolCallsJson", it) }
        message.toolResultsJson?.let { put("toolResultsJson", it) }
        message.stopReason?.let { put("stopReason", it) }
        message.errorJson?.let { put("errorJson", it) }
        message.inputTokens?.let { put("inputTokens", it) }
        message.outputTokens?.let { put("outputTokens", it) }
        message.totalTokens?.let { put("totalTokens", it) }
        message.costUsd?.let { put("costUsd", it) }
        message.forkedFromMessageId?.let { put("forkedFromMessageId", it) }
    }

    private fun Map<String, AttributeValue>.seq(): Long? = this[SYNC_SEQ_KEY]?.n()?.toLongOrNull()
    private fun av(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull

    companion object {
        const val AGENTS = "agents"
        const val CONVERSATIONS = "conversations"
        const val MESSAGES = "messages"
        const val PROJECTS = "projects"
        const val PINS = "pins"
        const val TOMBSTONES = "tombstones"
        const val JOBS = "jobs"
        val TABLES = listOf(AGENTS, CONVERSATIONS, MESSAGES, PROJECTS, PINS, TOMBSTONES, JOBS)

        /** How far ahead of the server's clock a row's time may be before it is clamped. */
        val CLOCK_TOLERANCE: Duration = Duration.ofMinutes(5)
        /** The client a Mac-written row records when it names none. */
        const val MAC_CLIENT = "MAC_APP"
        /** An agent the Mac app ships, named as is. */
        const val BUNDLED_AGENT_PREFIX = "bundled:"
        const val MAX_TITLE_LENGTH = 200
        /** A Mac-run job's events in one push, and the longest event: the runner's own limits. */
        const val MAX_EVENTS_PER_JOB = 500
        const val MAX_EVENT_CHARS = 300_000

        private val UUID_V4 = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}")
        /** A project the server made (generateProjectId), which a Mac may rename or delete. */
        private val SERVER_PROJECT_ID = Regex("PRJ[0-9A-F]{12}")
        private val JOB_ID = Regex("[A-Za-z0-9_-]{1,128}")
        private val cursorSerializer = MapSerializer(String.serializer(), String.serializer())
    }
}
