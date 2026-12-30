package com.genflowly.service

import com.genflowly.config.ConversationReads
import com.genflowly.utils.HeapWeight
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
import com.genflowly.DynamoDBConstants.MEMORY_ITEM_PREFIX
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.PARENT_CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.PINNED_AT_KEY
import com.genflowly.DynamoDBConstants.PIN_UPDATED_AT_KEY
import com.genflowly.DynamoDBConstants.PROJECT_ID_KEY
import com.genflowly.DynamoDBConstants.PROJECT_NAME_KEY
import com.genflowly.DynamoDBConstants.RECENT_MESSAGES_KEY
import com.genflowly.DynamoDBConstants.SPACE_KEY
import com.genflowly.DynamoDBConstants.SYNC_SEQ_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ConversationRefusedException
import com.genflowly.messages.DesktopMessage
import com.genflowly.messages.HasServerMessage
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.RefusedException
import com.genflowly.messages.ServerMessage
import com.genflowly.messages.SyncMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.conflict
import com.genflowly.messages.invalidInput
import com.genflowly.messages.refusal
import com.genflowly.messages.requireInput
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AgentCategory
import com.genflowly.models.AttachmentRef
import com.genflowly.models.DEFAULT_ATTACHMENT_MEDIA_TYPE
import com.genflowly.models.Instruction
import com.genflowly.models.InstructionBlock
import com.genflowly.models.PartBlock
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionedType
import com.genflowly.models.ShareRole
import com.genflowly.models.Message
import com.genflowly.models.Space
import com.genflowly.models.SyncKind
import com.genflowly.models.UsageCategory
import com.genflowly.models.VersionReason
import com.genflowly.models.api.CodingScope
import com.genflowly.models.api.ConnectorOperation
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.LocalMcpServer
import com.genflowly.models.api.LocalMcpTool
import com.genflowly.models.api.McpConnectorTool
import com.genflowly.models.api.McpServerRef
import com.genflowly.models.api.SaveLocalMcpServerRequest
import com.genflowly.observability.Metrics
import com.genflowly.repository.BuildSyncSequenceRepository
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ConversationRepository.SyncedConversation
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.ItemHead
import com.genflowly.repository.LARGEST_ROW_BYTES
import com.genflowly.repository.LocalEventsResult
import com.genflowly.repository.LowestNumbered
import com.genflowly.repository.MemoryOp
import com.genflowly.repository.MessageHead
import com.genflowly.repository.NEWEST_MESSAGES
import com.genflowly.repository.NumberedRows
import com.genflowly.repository.ProjectRepository
import com.genflowly.repository.ROW_RESERVE_BYTES
import com.genflowly.repository.RecentMessage
import com.genflowly.repository.SyncChange
import com.genflowly.repository.SyncChangeRepository
import com.genflowly.repository.SyncPosition
import com.genflowly.repository.UsageSyncRepository
import com.genflowly.repository.dynamoNumber
import com.genflowly.repository.isFailedDatabaseCall
import com.genflowly.repository.hasTooLongKeyForDynamoDb
import com.genflowly.repository.isTooLargeForDynamoDb
import com.genflowly.utils.SharedMessageView
import com.genflowly.utils.StoredTextScrub
import com.genflowly.utils.isRunnerId
import java.math.BigDecimal
import java.math.RoundingMode
import java.security.MessageDigest
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.time.temporal.ChronoUnit
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.takeWhile
import kotlinx.serialization.builtins.ListSerializer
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
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException

private val logger = KotlinLogging.logger {}

/**
 * The Mac app's offline-first mirror of the account, Build and Chat spaces alike: a push applies
 * the rows a Mac wrote while offline (agents, projects, conversations, pins, messages,
 * tombstones and the audit record of the jobs it ran), and a pull answers everything of the
 * account that changed since a cursor, server-run conversations included.
 *
 * Every row is the caller's. A conversation, pin, project or tombstone names its space
 * (`space`: build or chat; none is build, as a 0.4.x Mac pushes); a message's space is its
 * conversation's. Chat rows are the web's and the iPhone's own rows (no `buildCustomerId`, no
 * sync number); a pushed Chat message lands in the shape the engine writes, so the web's history
 * reads it as any turn. Titles, projects, read marks and pins are last-writer-wins by the Mac's
 * `updatedAt` against the row's sync clock ([SYNC_UPDATED_AT_KEY], [PIN_UPDATED_AT_KEY]); an
 * `updatedAt` more than [CLOCK_TOLERANCE] ahead of the server is clamped to now and the clamp
 * goes back in the reply. Messages are inserted once and never changed; a message takes the
 * sequence after its parent, and after anything newer in the conversation, as a fork's message
 * does, so two Macs answering the same turn leave siblings (the same `previousMessageId`), which
 * the pull carries as such. A push writes only to conversations of the account itself: a row that
 * names any other's is refused as one of an unknown conversation is, and a pull carries none.
 * Tombstones win over the same push's edits. Parts go first, then
 * instructions (whose blocks may place a part the same push created), then agents, so a
 * conversation may name an agent the same push created.
 * A Mac's id of one of those maps to the server's through the client id kept on the item
 * ([SyncIdMapper]) and the reply's `partIds`, `instructionIds` and `agentIds`. Parts and
 * instructions change for their creator or an EDIT sharee only, last-writer-wins on the whole
 * snapshot, each win one IMPORTED version.
 *
 * The pull runs in three phases behind one opaque cursor: the first pull (no cursor) reads the
 * whole Build history page by page from the Build listing index, then the Chat history page by
 * page from the Chat listing index, then the cursor switches to the changes and every later pull
 * answers the Build rows numbered after its sync sequence ([BuildSyncSequenceRepository]), in
 * that order, and the Chat rows changed after its Chat watermark. Projects and Code agents ride
 * along: ahead of the history of their space, by id, then in the order of their numbers among the
 * conversations (Build) or after the last changed one (Chat). So do the parts and instructions the
 * account owns or has shared with it, and every part those instructions place, numbered on the
 * account's feed ([SyncChangeRepository]). Everything on a page is counted,
 * whatever its kind: a small account's history is one page, a large one's as many as it takes, and
 * the cursor says where among the items it stands.
 *
 * Chat turns are written by the engine as well as by this server, so Chat changes are read by
 * time, not by number: the cursor's watermark is a server instant, and a pull answers the Chat
 * conversations (and projects) whose `updatedAt` is after it, with the messages of each written
 * after the watermark less [CHAT_MESSAGE_GRACE] (a turn's prompt is stored when the turn starts,
 * its conversation touched when the reply ends). The watermark moves to the pull's own time less
 * [CHAT_WATERMARK_LAG], never past it, so a row stamped by one writer's clock and committed
 * within the lag (or still catching up in the index) is never skipped; rows in the lag window
 * come back on the next pull too, which a Mac takes as it takes any row: last-writer-wins by
 * `updatedAt`, messages once by id. The index is read from the watermark's second with the
 * fraction spelled out, since the stored times mix fraction lengths, and the exact bound is
 * applied here. The Chat space is opt-in per pull (`spaces`): a pull for Build alone, a 0.4.x
 * Mac's, gets today's rows and cursors (no watermark) and never enters the Chat phase; a cursor
 * without a watermark on a pull that asks for Chat reads the Chat history first, then the changes.
 *
 * Connectors, Mac-run (local MCP) servers and coding preferences sync as settings: a push
 * applies each row last-writer-wins by `updatedAt` through the same checks as their own routes,
 * after everything else (a preference may name a chat, project, agent or server the same push
 * made), and `macKeys` replaces what one Mac says it holds keys for. A pull answers all three as
 * one snapshot, with its hash, whenever the hash differs from the one the Mac has (`settingsHash`):
 * a row missing from it was removed. The snapshot also names the connector keys stored here and when
 * each was saved (`connectorKeys`), so that a key typed on a Mac later can say which one it replaces.
 *
 * Memories sync as operations ([MemorySyncService]): a push's `memoryOps` apply in the order
 * they happened, each once, a later change winning and a beaten text kept in the history; a
 * pull that asks for them (`kinds=memoryOps`) answers the operations numbered after its
 * cursor, after one CREATE per live memory the first time it asks, by the memory's id over as many
 * pages as they take (the cursor remembers).
 * The Macs' usage rows (`usage`) are added to the account's rollup exactly once each, by the
 * number the Mac gave them ([UsageSyncRepository]); the reply's `usageSeq` is the last added.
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
    private val parts: PartService? = null,
    private val instructions: InstructionService? = null,
    private val versioning: VersioningService? = null,
    private val syncChanges: SyncChangeRepository? = null,
    private val connectors: ConnectorsService? = null,
    private val localServers: LocalMcpServerService? = null,
    private val codingPreferences: CodingPreferenceService? = null,
    private val cacheVersions: CacheVersionService? = null,
    private val memorySync: MemorySyncService? = null,
    private val usageSync: UsageSyncRepository? = null,
) {
    private val reads: ConversationReads get() = conversations.reads

    /** A row the push didn't take, and why; the rest of the push applied. */
    data class Rejected(val table: String, val id: String, val code: ServerMessage, val params: Map<String, String> = emptyMap())

    /** A row the server kept otherwise than it was pushed (its `updatedAt` ahead of the clock, or a part box), and the time it has there. */
    data class Clamped(val table: String, val id: String, val updatedAt: String)

    class PushResult(
        val cursor: String,
        val agentIds: Map<String, String>,
        val rejected: List<Rejected>,
        val clamped: List<Clamped>,
        val partIds: Map<String, String> = emptyMap(),
        val instructionIds: Map<String, String> = emptyMap(),
        val connectorIds: Map<String, String> = emptyMap(),
        /** The number of the last usage row of this Mac the cloud has; null when the push named no Mac. */
        val usageSeq: Long? = null,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("cursor", cursor)
            usageSeq?.let { put("usageSeq", it) }
            put("agentIds", JsonObject(agentIds.mapValues { JsonPrimitive(it.value) }))
            put("partIds", JsonObject(partIds.mapValues { JsonPrimitive(it.value) }))
            put("instructionIds", JsonObject(instructionIds.mapValues { JsonPrimitive(it.value) }))
            put("connectorIds", JsonObject(connectorIds.mapValues { JsonPrimitive(it.value) }))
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
        val parts = rows(PARTS)
        val instructions = rows(INSTRUCTIONS)
        val agents = rows(AGENTS)
        val conversations = rows(CONVERSATIONS)
        val messages = rows(MESSAGES)
        val projects = rows(PROJECTS)
        val pins = rows(PINS)
        val tombstones = rows(TOMBSTONES)
        val jobs = rows(JOBS)
        val connectors = rows(CONNECTORS)
        val localMcpServers = rows(LOCAL_MCP_SERVERS)
        val codingPreferences = rows(CODING_PREFERENCES)
        val macKeys = rows(MAC_KEYS)
        val memoryOps = rows(MEMORY_OPS)
        val usage = rows(USAGE)
        /** A Mac that speaks memory operations sends the table, empty or not: it has the memory history. */
        val speaksMemoryOps = body.containsKey(MEMORY_OPS)
        /** Whether this Mac's times are the cloud's (`cloudTimes`); else its clock may be off by any amount. */
        val inCloudTime = (body["cloudTimes"] as? JsonPrimitive)?.takeUnless { it.isString }?.contentOrNull == "true"
    }

    /** The ids [push]'s tombstones of [table] name. */
    private fun deleted(push: Push, table: String): Set<String> =
        push.tombstones.filter { it.string("table") == table }.mapNotNull { it.string("id") }.toSet()

    /** One push's bookkeeping. */
    private inner class PushContext(val customerId: String, val bearerToken: String?, val inCloudTime: Boolean, agentIds: Map<String, String>) {
        val now: Instant = clock()
        val rejected = mutableListOf<Rejected>()
        val clamped = mutableListOf<Clamped>()
        val agents = SyncIdMapper({ true }) { clientId -> agentIds[clientId] }
        val parts = SyncIdMapper({ UUID_V4.matches(it) }) { clientId -> this@BuildSyncService.parts?.idForClient(customerId, clientId) }
        val instructions = SyncIdMapper({ UUID_V4.matches(it) }) { clientId -> this@BuildSyncService.instructions?.idForClient(customerId, clientId) }
        /** A pushed connector's id, to the server's, where the server named it otherwise. */
        val connectorIds = linkedMapOf<String, String>()
        private val anotherAccounts = mutableMapOf<String, Boolean>()

        /**
         * [rows] of [table] but for those of another account's conversation, which [conversationOf] names:
         * each is refused as a row of an unknown conversation is.
         */
        suspend fun ofOwnConversations(
            table: String, rows: List<JsonObject>, idOf: (JsonObject) -> String? = { it.string("id") }, conversationOf: (JsonObject) -> String?,
        ): List<JsonObject> = rows.filter { row ->
            val conversationId = conversationOf(row)?.takeIf { it.isNotBlank() } ?: return@filter true
            val refused = anotherAccounts.getOrPut(conversationId) { conversations.isAnotherAccounts(customerId, conversationId) }
            if (refused) reject(table, idOf(row).orEmpty(), SyncMessage.SYNC_UNKNOWN_CONVERSATION)
            !refused
        }

        /** [value] as an instant no later than [CLOCK_TOLERANCE] after now; null when it isn't a time. */
        fun clampedTime(table: String, id: String, value: String?, report: Boolean): String? {
            val at = value?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
            if (at <= now.plus(CLOCK_TOLERANCE)) return at.toString()
            if (report) clamped += Clamped(table, id, now.toString())
            return now.toString()
        }

        /**
         * When an edit pushed as made at [madeAt] was made, for the item the sync showed with [shown] until now: never after
         * now, and shown later than both, so that every Mac takes it. Null for a Mac whose times aren't the cloud's: its edit
         * counts from its arrival.
         */
        fun pushedEdit(table: String, id: String, madeAt: String, shown: String?): PushedEdit? {
            if (!inCloudTime) return null
            val edited = minOf(Instant.parse(madeAt), clock())
            val before = shown?.let { runCatching { Instant.parse(it) }.getOrNull() }
            val shownAt = maxOf(edited, before ?: edited).plusMillis(1).toString()
            if (!Instant.parse(shownAt).isAfter(Instant.parse(madeAt)) && clamped.none { it.table == table && it.id == id }) clamped += Clamped(table, id, shownAt)
            return PushedEdit(edited.toString(), shownAt)
        }

        fun reject(table: String, id: String, code: ServerMessage, vararg params: Pair<String, String>) {
            rejected += Rejected(table, id, code, params.toMap())
        }
    }

    // ─── Push ─────────────────────────────────────────────────────────────────

    /**
     * Applies [body]'s rows for [customerId] and answers the cursor to pull from, the id maps,
     * the rows refused and the clocks clamped. A part or an instruction a push creates is indexed
     * for search on [bearerToken], the caller's, as any create is; a win over a known one isn't,
     * as a re-render isn't.
     * @throws com.genflowly.messages.InvalidInputException SYNC_BAD_ID when a row's id isn't one the Mac makes; nothing is applied then.
     */
    suspend fun push(customerId: String, body: JsonObject, bearerToken: String? = null, deviceId: String? = null): PushResult {
        val push = Push(body)
        validateIds(push)
        val context = PushContext(customerId, bearerToken, push.inCloudTime, agentIdsByClientId(customerId))

        val deletedParts = push.tombstones.filter { it.string("table") == PARTS }.mapNotNull { it.string("id") }.toSet()
        val deletedInstructions = push.tombstones.filter { it.string("table") == INSTRUCTIONS }.mapNotNull { it.string("id") }.toSet()
        applyParts(context, push.parts.filterNot { it.string("id") in deletedParts })
        applyInstructions(context, push.instructions.filterNot { it.string("id") in deletedInstructions })
        applyAgents(context, push.agents)
        val deletedConversations = push.tombstones.filter { it.string("table") == CONVERSATIONS }.mapNotNull { it.string("id") }.toSet()
        val deletedProjects = push.tombstones.filter { it.string("table") == PROJECTS }.mapNotNull { it.string("id") }.toSet()
        applyTombstones(context, push.tombstones)
        val knownProjects = applyProjects(context, push.projects.filterNot { it.string("id") in deletedProjects }, deletedProjects)
        val live = { rows: List<JsonObject> -> rows.filterNot { it.string("id") in deletedConversations } }
        applyConversations(context, context.ofOwnConversations(CONVERSATIONS, live(push.conversations)) { it.string("id") }, knownProjects)
        applyPins(context, context.ofOwnConversations(PINS, live(push.pins)) { it.string("id") })
        applyMessages(context, context.ofOwnConversations(MESSAGES, push.messages) { it.string("conversationId") })
        applyJobs(context, context.ofOwnConversations(JOBS, push.jobs, { it.job("jobId") }) { it.job("conversationId") })
        applyConnectors(context, push.connectors.filterNot { it.string("id") in deleted(push, CONNECTORS) })
        applyLocalServers(context, push.localMcpServers.filterNot { it.string("id") in deleted(push, LOCAL_MCP_SERVERS) })
        applyMacKeys(context, push.macKeys)
        applyCodingPreferences(context, push.codingPreferences.filterNot { preferenceKey(it) in deleted(push, CODING_PREFERENCES) })
        val memoriesChanged = applyMemoryOps(context, push.memoryOps)
        val usageSeq = applyUsage(context, push.usage, deviceId)
        bumpCacheVersions(customerId, push, deletedConversations, deletedProjects, memoriesChanged)

        return PushResult(
            encode(Cursor.Changes(Feed(sequence.current(customerId)), context.now.minus(CHAT_WATERMARK_LAG), memories = Memories(sent = push.speaksMemoryOps))),
            context.agents.ids, context.rejected, context.clamped,
            partIds = context.parts.ids, instructionIds = context.instructions.ids, connectorIds = context.connectorIds, usageSeq = usageSeq,
        )
    }

    /** The live agents a Mac made, by the id it gave them. */
    private suspend fun agentIdsByClientId(customerId: String): Map<String, String> {
        val ids = HashMap<String, String>()
        graphRepository.syncedGraphPages(customerId).collect { page ->
            page.filterNot { it.containsKey(DELETED_AT_KEY) }.forEach { row ->
                row[GRAPH_SYNC_CLIENT_ID_KEY]?.s()?.let { clientId -> row[GRAPH_ID_KEY]?.s()?.let { ids.putIfAbsent(clientId, it) } }
            }
        }
        return ids
    }

    /** The web and the iPhone refetch what a push may have changed: the conversations (turns and pins too), the projects and the memories. */
    private suspend fun bumpCacheVersions(customerId: String, push: Push, deletedConversations: Set<String>, deletedProjects: Set<String>, memoriesChanged: Boolean) {
        val versions = cacheVersions ?: return
        if (push.conversations.isNotEmpty() || push.pins.isNotEmpty() || push.messages.isNotEmpty() || deletedConversations.isNotEmpty()) {
            versions.bumpCustomer(customerId, CacheVersionRepository.Resource.CONVERSATIONS)
        }
        if (push.projects.isNotEmpty() || deletedProjects.isNotEmpty()) versions.bumpCustomer(customerId, CacheVersionRepository.Resource.PROJECTS)
        if (memoriesChanged) versions.bumpCustomer(customerId, CacheVersionRepository.Resource.MEMORIES)
    }

    // ─── Memories and usage ───────────────────────────────────────────────────

    /** The memory operations, through [MemorySyncService]; true when one changed a memory. */
    private suspend fun applyMemoryOps(context: PushContext, rows: List<JsonObject>): Boolean {
        val sync = memorySync ?: return false
        if (rows.isEmpty()) return false
        val outcomes = sync.apply(context.customerId, rows) { id, createdAt -> context.clampedTime(MEMORY_OPS, id, createdAt, report = true) }
        outcomes.filterIsInstance<MemorySyncService.Refused>().forEach { context.reject(MEMORY_OPS, it.id, it.code, *it.params.toList().toTypedArray()) }
        return outcomes.any { it is MemorySyncService.Applied }
    }

    /** One usage row as pushed: its number on the Mac, the rollup row it adds to, and the counters it adds. */
    private class UsageRow(val seq: Long, val usageDate: String, val counters: Map<String, BigDecimal>)

    /**
     * The usage rows of the Mac [deviceId] (its runner id), each added once: those numbered
     * past the last one the cloud has, in number order. Answers that number afterwards; null
     * when the push named no Mac, which refuses every row.
     */
    private suspend fun applyUsage(context: PushContext, rows: List<JsonObject>, deviceId: String?): Long? {
        val usage = usageSync ?: return null
        if (deviceId == null) {
            rows.forEach { context.badRow(USAGE, it["seq"]?.toString().orEmpty(), "deviceId") }
            return null
        }
        var last = usage.lastSeq(context.customerId, deviceId)
        val parsed = rows.mapNotNull { row -> usageRow(context, row) }.sortedBy { it.seq }
        for (row in parsed) {
            if (row.seq <= last) continue
            refusing(context, USAGE, row.seq.toString()) {
                // A refused add means another push of this Mac got there first: its number stands.
                last = if (usage.add(context.customerId, deviceId, row.seq, row.usageDate, row.counters)) row.seq else usage.lastSeq(context.customerId, deviceId)
            }
        }
        return last
    }

    private fun usageRow(context: PushContext, row: JsonObject): UsageRow? {
        val id = row["seq"]?.toString().orEmpty()
        val seq = (row["seq"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull()?.takeIf { it > 0 } ?: return context.badRow(USAGE, id, "seq")
        val usageDate = row.string("usageDate")?.takeIf { USAGE_DATE.matches(it) && UsageCategory.fromStorageKey(it.split('#')[1]) != null }
            ?: return context.badRow(USAGE, id, "usageDate")
        val counters = (row["counters"] as? JsonObject)?.takeIf { it.isNotEmpty() && it.size <= MAX_USAGE_COUNTERS }
            ?.mapValues { (name, value) ->
                if (!COUNTER_NAME.matches(name) || name in RESERVED_USAGE_KEYS) return context.badRow(USAGE, id, "counters")
                (value as? JsonPrimitive)?.takeIf { !it.isString }?.content?.let(::usageCount) ?: return context.badRow(USAGE, id, "counters")
            } ?: return context.badRow(USAGE, id, "counters")
        return UsageRow(seq, usageDate, counters)
    }

    /** [text] as a number a rollup can add up without running past the digits DynamoDB keeps of a sum; null when it isn't one. */
    private fun usageCount(text: String): BigDecimal? =
        dynamoNumber(text)?.takeIf { it.abs() < MAX_USAGE_COUNT }?.let { if (it.scale() > USAGE_DECIMALS) it.setScale(USAGE_DECIMALS, RoundingMode.HALF_EVEN) else it }

    /** The space a pushed row names; build when it names none (a 0.4.x push), null when it names something else. */
    private fun spaceOf(row: JsonObject): Space? = when (row.string("space")) {
        null, Space.BUILD.wire -> Space.BUILD
        Space.CHAT.wire -> Space.CHAT
        else -> null
    }

    private fun validateIds(push: Push) {
        fun check(table: String, id: String?, server: Regex? = null, shape: Regex = UUID_V4) {
            if (id == null || shape.matches(id) || server?.matches(id) == true) return
            invalidInput(SyncMessage.SYNC_BAD_ID, "id" to id, "table" to table)
        }
        push.agents.forEach { check(AGENTS, it.string("id") ?: "") }
        push.conversations.forEach { check(CONVERSATIONS, it.string("id") ?: "") }
        push.pins.forEach { check(PINS, it.string("id") ?: "") }
        push.projects.forEach { check(PROJECTS, it.string("id") ?: "", SERVER_PROJECT_ID) }
        push.parts.forEach { check(PARTS, it.string("id") ?: "", SERVER_PART_ID) }
        push.instructions.forEach { check(INSTRUCTIONS, it.string("id") ?: "", SERVER_INSTRUCTION_ID) }
        push.tombstones.filterNot { it.string("table") in SETTINGS_TABLES }.forEach { check(TOMBSTONES, it.string("id") ?: "", SERVER_ITEM_ID) }
        push.messages.forEach {
            check(MESSAGES, it.string("id") ?: "", shape = UUID)
            check(MESSAGES, it.string("conversationId") ?: "")
            it.string("previousMessageId")?.takeIf { p -> p.isNotBlank() }?.let { p -> check(MESSAGES, p, shape = UUID) }
        }
    }

    private suspend fun applyAgents(context: PushContext, rows: List<JsonObject>) {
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
            refusing(context, AGENTS, id) { applyAgent(context, id, updatedAt, text, format) }
        }
    }

    private suspend fun applyAgent(context: PushContext, id: String, updatedAt: String, text: String, format: String?) {
        try {
            agentSpecs.importing(context.customerId, text, format, null) { request ->
                // Every step kind runs on the Mac (I-9), so any agent syncs; a Coding agent step makes it a Code agent.
                val category = AgentCategory.of(request.nodes.map { it.nodeType }, request.category ?: AgentCategory.CONVERSATION.name)
                var stored = false
                context.agents.apply(
                    id,
                    create = {
                        val created = graphService.createGraphAgent(context.customerId, request.copy(category = category), reason = VersionReason.IMPORTED, syncClientId = id)
                        logger.info { "Build sync: created agent ${created.graphId} from the Mac's $id for ${context.customerId}" }
                        stored = true
                        created.graphId
                    },
                    update = update@{ graphId ->
                        val published = graphService.publishedAgent(graphId) ?: return@update
                        if (!wins(updatedAt, published.syncUpdatedAt)) return@update
                        val snapshot = EditorGraph(
                            name = request.name,
                            category = category,
                            maxIterations = request.maxIterations,
                            inputName = request.inputName,
                            entryPoint = request.entryPoint,
                            edges = request.edges,
                            nodes = request.nodes.map { EditorGraphNode(it.tempId, it.nodeType, it.name, it.config) },
                        )
                        val plan = graphService.planAgentCommit(
                            context.customerId, graphId, published, snapshot, version = published.version + 1,
                            isDefault = published.row[GRAPH_IS_DEFAULT_KEY]?.bool() ?: false,
                            syncUpdatedAt = context.pushedEdit(AGENTS, id, updatedAt, published.syncUpdatedAt)?.shownAt,
                        )
                        if (!graphService.commitAgent(context.customerId, plan, published, VersionReason.IMPORTED, refusedIsConflict = false)) {
                            conflict(VersionMessage.VERSION_DRAFT_CHANGED)
                        }
                        stored = true
                    },
                )
                stored
            }
        } catch (e: AgentSpecInvalidException) {
            context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_INVALID, "detail" to e.issues.joinToString(" ") { issueText(it) })
        } catch (e: IllegalArgumentException) {
            context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_INVALID, "detail" to rejectionDetail(e))
        } catch (e: DynamoDbException) {
            if (e.isFailedDatabaseCall() || e.isTooLargeForDynamoDb()) throw e
            // The stored agent asks for a read DynamoDB never takes: thrown, it would fail every push from now on.
            logger.warn { "Build sync: the Mac's agent $id is refused, the server's copy can't be read: ${e.javaClass.simpleName}" }
            unreadable("push")
            context.reject(AGENTS, id, SyncMessage.SYNC_AGENT_INVALID, "detail" to rejectionDetail(IllegalArgumentException()))
        }
    }

    private fun unreadable(on: String) = Metrics.count("build_sync_agent_unreadable_total", 1.0, "on" to on)

    /** A row's `snapshot`: an object, or a string holding one; null otherwise. */
    private fun snapshotOf(row: JsonObject): JsonObject? = when (val value = row["snapshot"]) {
        is JsonObject -> value
        is JsonPrimitive -> if (value.isString) runCatching { Json.parseToJsonElement(value.content) as? JsonObject }.getOrNull() else null
        else -> null
    }

    /**
     * Runs [block] for a pushed row, refusing that row alone: with the code of a coded failure, or with
     * SYNC_ROW_TOO_LARGE when the database takes nothing of its size, or of the length of an id it names. The Mac never sends such a row again, so any
     * other failure, and a refusal that trying again later helps, is the whole push's. An item that other commits kept
     * overtaking is refused with SYNC_UNKNOWN_PARENT, which the Mac answers by sending that row again after its next
     * pull, whatever kind it is, while every other row goes on. A refused tombstone is final whatever its code: the Mac
     * takes the item back.
     */
    private suspend fun refusing(context: PushContext, table: String, id: String, block: suspend () -> Unit) {
        try {
            block()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            when {
                e is RefusedException && e.retryAfterSeconds != null -> throw e
                e is ConflictException && e.serverMessage == VersionMessage.VERSION_DRAFT_CHANGED && table != TOMBSTONES ->
                    context.reject(table, id, SyncMessage.SYNC_UNKNOWN_PARENT, "id" to id)
                e is HasServerMessage -> context.reject(table, id, e.serverMessage, *e.params.toList().toTypedArray())
                e.isTooLargeForDynamoDb() || e.hasTooLongKeyForDynamoDb() -> context.reject(table, id, SyncMessage.SYNC_ROW_TOO_LARGE, "table" to table, "id" to id)
                else -> throw e
            }
        }
    }

    /**
     * The parts: a Mac id nothing was made from becomes a new part (v1
     * CREATED), whose server id goes back in `partIds`; a known one changes
     * only for its creator or an EDIT sharee (else SYNC_FORBIDDEN), and only
     * when the push's `updatedAt` is later than its last edit, which counts from
     * when it was made ([PushContext.pushedEdit]): one IMPORTED version, re-rendered into the instructions that follow it.
     */
    private suspend fun applyParts(context: PushContext, rows: List<JsonObject>) {
        val parts = parts ?: return
        for (row in rows) {
            val id = row.string("id") ?: continue
            val updatedAt = context.clampedTime(PARTS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(PARTS, id, SyncMessage.SYNC_BAD_ROW, "table" to PARTS, "field" to "updatedAt"); continue }
            val draft = snapshotOf(row)?.let { runCatching { PartSnapshot.from(it) }.getOrNull() }
            if (draft == null) { context.reject(PARTS, id, SyncMessage.SYNC_BAD_ROW, "table" to PARTS, "field" to "snapshot"); continue }
            val name = row.string("name") ?: draft.name
            refusing(context, PARTS, id) {
                context.parts.apply(
                    id,
                    create = {
                        parts.createPart(context.customerId, name, draft.text, bearerToken = context.bearerToken, syncClientId = id).id
                            .also { logger.info { "Build sync: created part $it from the Mac's $id for ${context.customerId}" } }
                    },
                    update = { partId -> ontoNewest update@{
                        val (latest, access) = parts.latestFor(context.customerId, partId)
                            ?: return@update context.reject(PARTS, id, SyncMessage.SYNC_FORBIDDEN, "id" to id, "table" to PARTS)
                        if (!access.role.canEdit) return@update context.reject(PARTS, id, SyncMessage.SYNC_FORBIDDEN, "id" to id, "table" to PARTS)
                        if (!wins(updatedAt, latest.createdAt) && !winsOverEdit(updatedAt, VersionedType.PART, partId, latest.version, latest.createdAt)) return@update
                        val pushed = PartSnapshot(name, draft.text)
                        if (pushed == PartSnapshot.of(latest)) return@update
                        versioning?.commitSystem(
                            context.customerId, VersionedType.PART, partId, latest.version, pushed.toJson(), VersionReason.IMPORTED,
                            pushed = context.pushedEdit(PARTS, id, updatedAt, latest.syncUpdatedAt ?: latest.createdAt),
                        )
                    } },
                )
            }
        }
    }

    /**
     * The instructions, after the parts, their part boxes as [takenBlocks]
     * takes them. A Mac id nothing was made from becomes a new instruction
     * rendered from its blocks (its persona after the reply), whose server id
     * goes back in `instructionIds`; a known one changes as a part does, its
     * blocks rendered into one IMPORTED version, except that a version made by
     * a change to a part it places is no edit to win over. A row whose part boxes the
     * server changed is answered in `clamped`, at the time of the copy the
     * Mac then takes from the pull; one that lost to a later change isn't,
     * since the pull's copy wins by itself.
     */
    private suspend fun applyInstructions(context: PushContext, rows: List<JsonObject>) {
        val instructions = instructions ?: return
        for (row in rows) {
            val id = row.string("id") ?: continue
            val updatedAt = context.clampedTime(INSTRUCTIONS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(INSTRUCTIONS, id, SyncMessage.SYNC_BAD_ROW, "table" to INSTRUCTIONS, "field" to "updatedAt"); continue }
            val draft = snapshotOf(row)?.let { runCatching { InstructionSnapshot.from(it) }.getOrNull() }
            if (draft == null) { context.reject(INSTRUCTIONS, id, SyncMessage.SYNC_BAD_ROW, "table" to INSTRUCTIONS, "field" to "snapshot"); continue }
            val name = row.string("name") ?: draft.name
            fun boxChanged(blocks: List<InstructionBlock>) =
                draft.content.zip(blocks).any { (pushed, box) -> pushed is PartBlock && (box as? PartBlock)?.copy(partId = pushed.partId) != pushed }
            fun taken(blocks: List<InstructionBlock>, at: String?) {
                if (boxChanged(blocks) && at != null) context.clamped += Clamped(INSTRUCTIONS, id, at)
            }
            refusing(context, INSTRUCTIONS, id) {
                context.instructions.apply(
                    id,
                    create = create@{
                        val blocks = takenBlocks(context, id, draft.content, published = null) ?: return@create null
                        instructions.createInstructionWithGeneratedPersona(
                            context.customerId, name, "", null, bearerToken = context.bearerToken, blocks = blocks, syncClientId = id,
                        ).id.also {
                            taken(blocks, context.now.toString())
                            logger.info { "Build sync: created instruction $it from the Mac's $id for ${context.customerId}" }
                        }
                    },
                    update = { instructionId -> ontoNewest update@{
                        val (latest, role) = instructions.latestFor(context.customerId, instructionId)
                            ?: return@update context.reject(INSTRUCTIONS, id, SyncMessage.SYNC_FORBIDDEN, "id" to id, "table" to INSTRUCTIONS)
                        if (!role.canEdit) return@update context.reject(INSTRUCTIONS, id, SyncMessage.SYNC_FORBIDDEN, "id" to id, "table" to INSTRUCTIONS)
                        if (!wins(updatedAt, latest.createdAt) && !winsOverEdit(updatedAt, VersionedType.INSTRUCTION, instructionId, latest.version ?: 1, latest.createdAt)) return@update
                        val blocks = takenBlocks(context, id, draft.content, published = latest) ?: return@update
                        val pushed = InstructionSnapshot(name, blocks = blocks)
                        if (pushed.comparable() == InstructionSnapshot.of(latest).comparable()) return@update taken(blocks, latest.syncUpdatedAt ?: latest.createdAt)
                        // What the server changed of it is newer than the edit: it counts from now.
                        val edit = if (boxChanged(blocks)) null else context.pushedEdit(INSTRUCTIONS, id, updatedAt, latest.syncUpdatedAt ?: latest.createdAt)
                        versioning?.commitSystem(
                            context.customerId, VersionedType.INSTRUCTION, instructionId, latest.version ?: 1, pushed.toJson(), VersionReason.IMPORTED, pushed = edit,
                        )
                        taken(blocks, context.now.toString())
                    } },
                )
            }
        }
    }

    /**
     * The pushed [content] as the server takes it for the instruction [id], whose latest version the caller read as
     * [published] (null: a new one): each part's id translated through this push's `partIds`, a pin past the part's
     * latest version pinned to it. The commit renders as the instruction's owner, who may see parts the caller can't,
     * so a box of such a part is not the caller's to change: it stays as published, or, once it is gone from there,
     * becomes the text it last showed. Null, the row refused with SYNC_UNKNOWN_PART, when the server doesn't have a
     * part, or the caller can't see it and no version placed it.
     */
    private suspend fun takenBlocks(context: PushContext, id: String, content: List<InstructionBlock>, published: Instruction?): List<InstructionBlock>? {
        val instructions = instructions ?: return null
        val parts = parts ?: return null
        fun unknown(partId: String): Nothing? {
            context.reject(INSTRUCTIONS, id, SyncMessage.SYNC_UNKNOWN_PART, "id" to id, "partId" to partId)
            return null
        }
        val placed = mutableSetOf<String>()
        val unseen = linkedMapOf<String, String>()
        val blocks = content.map { block ->
            if (block !is PartBlock) return@map block
            val partId = context.parts.serverId(block.partId) ?: return unknown(block.partId)
            requireInput(placed.add(partId), InstructionMessage.INSTRUCTION_PART_DUPLICATE)
            val latest = parts.latestFor(context.customerId, partId)?.first
            if (latest == null) unseen[partId] = block.partId
            PartBlock(partId, if (latest == null) block.version else block.version?.let { minOf(it, latest.version) })
        }
        val kept = published?.content.orEmpty().filterIsInstance<PartBlock>().filter { it.partId in unseen }.associateBy { it.partId }
        val gone = unseen.keys - kept.keys
        val shown = if (published == null || gone.isEmpty()) emptyMap() else instructions.lastShown(context.customerId, published.id, gone)
        gone.firstOrNull { it !in shown }?.let { return unknown(unseen.getValue(it)) }
        return blocks.map { block ->
            if (block !is PartBlock || block.partId !in unseen) block else kept[block.partId] ?: TextBlock(shown.getValue(block.partId).text)
        }
    }

    /**
     * Runs [change], which reads an item's latest version and commits onto it, and again when another commit overtook
     * it, so it meets that version ([COMMIT_ATTEMPTS] times at most; the last conflict is thrown).
     */
    private suspend fun ontoNewest(change: suspend () -> Unit) {
        repeat(COMMIT_ATTEMPTS - 1) {
            try {
                return change()
            } catch (e: ConflictException) {
                if (e.serverMessage != VersionMessage.VERSION_DRAFT_CHANGED) throw e
            }
        }
        change()
    }

    /** Whether a row pushed as changed at [pushedAt] wins over the server's copy, last changed at [serverAt]. */
    private fun wins(pushedAt: String, serverAt: String?): Boolean {
        val server = serverAt?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return true
        return Instant.parse(pushedAt).isAfter(server)
    }

    /** Whether an item pushed as changed at [pushedAt] wins over the last edit of its [version], made at [madeAt]: when that edit was made, not when it came, and below what a part's changes made of it. */
    private suspend fun winsOverEdit(pushedAt: String, type: VersionedType, id: String, version: Int, madeAt: String?): Boolean =
        versioning != null && wins(pushedAt, versioning.editedAt(type, id, version, madeAt))

    private suspend fun applyTombstones(context: PushContext, rows: List<JsonObject>) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            refusing(context, TOMBSTONES, id) { applyTombstone(context, row.string("table"), id) }
        }
    }

    private suspend fun applyTombstone(context: PushContext, table: String?, id: String) {
        when (table) {
            CONVERSATIONS -> try {
                conversationManagement.deleteConversation(id, context.customerId)
            } catch (e: Exception) {
                if (e !is HasServerMessage || e is RefusedException) throw e
                logger.info { "Build sync: tombstone of conversation $id found nothing to delete" }
            }
            PROJECTS -> try {
                projectService.deleteProject(context.customerId, id)
            } catch (_: ProjectNotFoundException) {
            }
            PARTS -> {
                val partId = context.parts.serverId(id) ?: return
                try {
                    parts?.deletePart(context.customerId, partId, freezeOwn = true)
                } catch (_: com.genflowly.messages.NotFoundException) {
                } catch (_: com.genflowly.messages.ForbiddenException) {
                    context.reject(TOMBSTONES, id, SyncMessage.SYNC_FORBIDDEN, "id" to id, "table" to PARTS)
                }
            }
            INSTRUCTIONS -> {
                val instructionId = context.instructions.serverId(id) ?: return
                try {
                    instructions?.deleteInstruction(context.customerId, instructionId)
                } catch (_: SecurityException) {
                    context.reject(TOMBSTONES, id, SyncMessage.SYNC_FORBIDDEN, "id" to id, "table" to INSTRUCTIONS)
                }
            }
            CONNECTORS -> try {
                connectors?.deleteRemoteConnector(context.customerId, id)
            } catch (_: com.genflowly.messages.NotFoundException) {
            }
            LOCAL_MCP_SERVERS -> try {
                if (LocalMcpServerService.ID.matches(id)) localServers?.remove(context.customerId, id)
            } catch (_: com.genflowly.messages.NotFoundException) {
            }
            CODING_PREFERENCES -> {
                val scope = CodingScope.fromCode(id.substringBefore('#', ""))
                val target = id.substringAfter('#', "")
                if (scope == null || target.isEmpty()) {
                    return context.reject(TOMBSTONES, id, SyncMessage.SYNC_BAD_ROW, "table" to TOMBSTONES, "field" to "id")
                }
                codingPreferences?.forget(context.customerId, scope, preferenceTarget(context, scope, target))
            }
            else -> context.reject(TOMBSTONES, id, SyncMessage.SYNC_BAD_ROW, "table" to TOMBSTONES, "field" to "table")
        }
    }

    // ─── Settings: connectors, Mac-run servers, coding preferences ────────────

    /**
     * The connectors, through [ConnectorsService]'s checks: an mcp one by its id, renamed when
     * another server or tool has that name, and an openapi one by its spec url's slug; a
     * renamed id goes back in `connectorIds`.
     */
    private suspend fun applyConnectors(context: PushContext, rows: List<JsonObject>) {
        val connectors = connectors ?: return
        for (row in rows) {
            val id = row.string("id")?.takeIf { it.isNotBlank() && it.length <= MAX_SETTING_ID_LENGTH }
                ?: context.badRow(CONNECTORS, row.string("id") ?: "", "id") ?: continue
            val updatedAt = context.clampedTime(CONNECTORS, id, row.string("updatedAt"), report = true)
                ?: context.badRow(CONNECTORS, id, "updatedAt") ?: continue
            val ref = row.string("ref") ?: context.badRow(CONNECTORS, id, "ref") ?: continue
            val credentialRef = (if (row["credentialRef"] == null || row["credentialRef"] is JsonNull) "" else row.string("credentialRef"))
                ?: context.badRow(CONNECTORS, id, "credentialRef") ?: continue
            val serverId = when (row.string("kind")) {
                MCP -> {
                    val headers = stringMap(row["headers"]) ?: context.badRow(CONNECTORS, id, "headers") ?: continue
                    val tools = decoded(row["tools"], mcpToolsSerializer) ?: context.badRow(CONNECTORS, id, "tools") ?: continue
                    settled(context, CONNECTORS, id) {
                        connectors.syncMcp(context.customerId, id, row.string("label").orEmpty(), ref, credentialRef, headers, tools, updatedAt)
                    }
                }
                OPENAPI -> {
                    val operations = decoded(row["operations"], operationsSerializer) ?: context.badRow(CONNECTORS, id, "operations") ?: continue
                    settled(context, CONNECTORS, id) {
                        connectors.syncOpenApi(context.customerId, id, ref, credentialRef, operations, updatedAt)
                    }
                }
                else -> context.badRow(CONNECTORS, id, "kind") ?: continue
            }
            if (serverId != null && serverId != id) context.connectorIds[id] = serverId
        }
    }

    /** The Mac-run servers: each by the `lms_` id the Mac made, created or last-writer-wins. */
    private suspend fun applyLocalServers(context: PushContext, rows: List<JsonObject>) {
        val servers = localServers ?: return
        for (row in rows) {
            val id = row.string("id")?.takeIf { LocalMcpServerService.ID.matches(it) }
                ?: context.badRow(LOCAL_MCP_SERVERS, row.string("id") ?: "", "id") ?: continue
            val updatedAt = context.clampedTime(LOCAL_MCP_SERVERS, id, row.string("updatedAt"), report = true)
                ?: context.badRow(LOCAL_MCP_SERVERS, id, "updatedAt") ?: continue
            val name = row.string("name") ?: context.badRow(LOCAL_MCP_SERVERS, id, "name") ?: continue
            val command = row.string("command") ?: context.badRow(LOCAL_MCP_SERVERS, id, "command") ?: continue
            val args = stringList(row["args"]) ?: context.badRow(LOCAL_MCP_SERVERS, id, "args") ?: continue
            val secretNames = stringList(row["secretNames"]) ?: context.badRow(LOCAL_MCP_SERVERS, id, "secretNames") ?: continue
            val tools = decoded(row["tools"], localToolsSerializer) ?: context.badRow(LOCAL_MCP_SERVERS, id, "tools") ?: continue
            val reportedAt = context.clampedTime(LOCAL_MCP_SERVERS, id, row.string("toolsReportedAt"), report = false)
            settled(context, LOCAL_MCP_SERVERS, id) {
                servers.sync(context.customerId, id, SaveLocalMcpServerRequest(name, command, args, secretNames), tools, reportedAt, updatedAt)
            }
        }
    }

    /** Each Mac's list of the Mac-run servers it holds every secret of; it replaces what that Mac said before. */
    private suspend fun applyMacKeys(context: PushContext, rows: List<JsonObject>) {
        val servers = localServers ?: return
        for (row in rows) {
            val deviceId = row.string("deviceId")?.takeIf { isRunnerId(it) }
                ?: context.badRow(MAC_KEYS, row.string("deviceId") ?: "", "deviceId") ?: continue
            val name = row.string("deviceName")?.trim()?.takeIf { it.isNotEmpty() && it.length <= MAX_DEVICE_NAME_LENGTH }
                ?: context.badRow(MAC_KEYS, deviceId, "deviceName") ?: continue
            val held = stringList(row[LOCAL_MCP_SERVERS]) ?: context.badRow(MAC_KEYS, deviceId, LOCAL_MCP_SERVERS) ?: continue
            refusing(context, MAC_KEYS, deviceId) { servers.setMacKeys(context.customerId, deviceId, name, held.toSet(), context.now.toString()) }
        }
    }

    /**
     * The coding preferences, by `{scope}#{id}`: an agent's Mac id translated through this push's
     * `agentIds`, and a connector it allows through `connectorIds`.
     */
    private suspend fun applyCodingPreferences(context: PushContext, rows: List<JsonObject>) {
        val preferences = codingPreferences ?: return
        for (row in rows) {
            val key = preferenceKey(row)
            val scopeCode = row.string("scope") ?: context.badRow(CODING_PREFERENCES, key, "scope") ?: continue
            val target = row.string("id")?.takeIf { it.isNotBlank() } ?: context.badRow(CODING_PREFERENCES, key, "id") ?: continue
            val updatedAt = context.clampedTime(CODING_PREFERENCES, key, row.string("updatedAt"), report = true)
                ?: context.badRow(CODING_PREFERENCES, key, "updatedAt") ?: continue
            val level = row.string("level") ?: context.badRow(CODING_PREFERENCES, key, "level") ?: continue
            val servers = decoded(row["mcpServers"], serverRefsSerializer) ?: context.badRow(CODING_PREFERENCES, key, "mcpServers") ?: continue
            val scope = CodingScope.fromCode(scopeCode)
            val id = if (scope == null) target else preferenceTarget(context, scope, target)
            val allowed = servers.map { if (it.kind == LocalMcpServerService.CONNECTOR) it.copy(id = context.connectorIds[it.id] ?: it.id) else it }
            settled(context, CODING_PREFERENCES, key) { preferences.sync(context.customerId, scopeCode, id, level, allowed, updatedAt) }
        }
    }

    /** Refuses a row of [table] for its [field] (SYNC_BAD_ROW); null, for the caller to skip the row. */
    private fun PushContext.badRow(table: String, id: String, field: String): Nothing? {
        reject(table, id, SyncMessage.SYNC_BAD_ROW, "table" to table, "field" to field)
        return null
    }

    /** A coding preference's id in the push and its tombstones: `{scope}#{id}`. */
    private fun preferenceKey(row: JsonObject): String = "${row.string("scope").orEmpty()}#${row.string("id").orEmpty()}"

    /** What a preference names, as the server knows it: an agent's Mac id is the agent the server made from it. */
    private suspend fun preferenceTarget(context: PushContext, scope: CodingScope, id: String): String =
        if (scope == CodingScope.AGENT && UUID_V4.matches(id)) context.agents.serverId(id) ?: id else id

    /** [block]'s answer, or null when it failed with a code, which refuses the row. */
    private suspend fun <T> settled(context: PushContext, table: String, id: String, block: suspend () -> T): T? {
        var result: T? = null
        refusing(context, table, id) { result = block() }
        return result
    }

    private fun stringList(value: JsonElement?): List<String>? = when (value) {
        null, JsonNull -> emptyList()
        is JsonArray -> value.map { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content ?: return null }
        else -> null
    }

    private fun stringMap(value: JsonElement?): Map<String, String>? = when (value) {
        null, JsonNull -> emptyMap()
        is JsonObject -> value.mapValues { (_, v) -> (v as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null }
        else -> null
    }

    private fun <T> decoded(value: JsonElement?, serializer: kotlinx.serialization.KSerializer<List<T>>): List<T>? = when (value) {
        null, JsonNull -> emptyList()
        else -> runCatching { settingsJson.decodeFromJsonElement(serializer, value) }.getOrNull()
    }

    /** Applies the projects; answers the ids the push and the server know, for the conversations' project refs. */
    private suspend fun applyProjects(context: PushContext, rows: List<JsonObject>, deleted: Set<String>): MutableSet<String> {
        val known = mutableSetOf<String>()
        for (row in rows) {
            val id = row.string("id") ?: continue
            val space = spaceOf(row) ?: context.badRow(PROJECTS, id, "space") ?: continue
            val name = row.string("name")?.trim()?.takeIf { it.isNotEmpty() && it.length <= ProjectService.MAX_NAME_LENGTH }
            if (name == null) { context.reject(PROJECTS, id, SyncMessage.SYNC_BAD_ROW, "table" to PROJECTS, "field" to "name"); continue }
            val updatedAt = context.clampedTime(PROJECTS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(PROJECTS, id, SyncMessage.SYNC_BAD_ROW, "table" to PROJECTS, "field" to "updatedAt"); continue }
            val createdAt = context.clampedTime(PROJECTS, id, row.string("createdAt"), report = false) ?: updatedAt
            refusing(context, PROJECTS, id) {
                projects.upsertSyncedProject(context.customerId, id, name, createdAt, updatedAt, space)
                known += id
            }
        }
        known -= deleted
        return known
    }

    private suspend fun applyConversations(
        context: PushContext,
        rows: List<JsonObject>,
        knownProjects: MutableSet<String>,
    ) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            val space = spaceOf(row) ?: context.badRow(CONVERSATIONS, id, "space") ?: continue
            val updatedAt = context.clampedTime(CONVERSATIONS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(CONVERSATIONS, id, SyncMessage.SYNC_BAD_ROW, "table" to CONVERSATIONS, "field" to "updatedAt"); continue }
            val createdAt = context.clampedTime(CONVERSATIONS, id, row.string("createdAt"), report = false) ?: updatedAt
            // A chat conversation runs no agent of its own: the request names one.
            val agentId = row.string("agentId")?.takeIf { space == Space.BUILD }?.let { ref ->
                when {
                    ref.startsWith(BUNDLED_AGENT_PREFIX) -> ref
                    UUID_V4.matches(ref) -> context.agents.serverId(ref)
                        ?: run { context.reject(CONVERSATIONS, id, SyncMessage.SYNC_UNKNOWN_AGENT); return@let null }
                    else -> ref
                }
            }
            if (context.rejected.any { it.table == CONVERSATIONS && it.id == id }) continue
            refusing(context, CONVERSATIONS, id) {
                val projectId = row.string("projectId")?.takeIf { it.isNotBlank() }?.takeIf { pid ->
                    pid in knownProjects || (projects.getProject(context.customerId, pid) != null).also { if (it) knownProjects += pid }
                }
                conversations.upsertSyncedConversation(
                    context.customerId,
                    SyncedConversation(
                        conversationId = id,
                        title = row.string("title")?.take(MAX_TITLE_LENGTH),
                        projectId = projectId,
                        lastReadAt = context.clampedTime(CONVERSATIONS, id, row.string("lastReadAt"), report = false),
                        lastReplyAt = context.clampedTime(CONVERSATIONS, id, row.string("lastReplyAt"), report = false),
                        agentId = agentId,
                        client = row.string("client") ?: MAC_CLIENT,
                        createdAt = createdAt,
                        updatedAt = updatedAt,
                        space = space,
                    ),
                )
            }
        }
    }

    private suspend fun applyPins(context: PushContext, rows: List<JsonObject>) {
        for (row in rows) {
            val id = row.string("id") ?: continue
            val space = spaceOf(row) ?: context.badRow(PINS, id, "space") ?: continue
            val updatedAt = context.clampedTime(PINS, id, row.string("updatedAt"), report = true)
            if (updatedAt == null) { context.reject(PINS, id, SyncMessage.SYNC_BAD_ROW, "table" to PINS, "field" to "updatedAt"); continue }
            val pinnedAt = context.clampedTime(PINS, id, row.string("pinnedAt"), report = false)
            refusing(context, PINS, id) {
                if (!conversations.setSyncedPin(context.customerId, id, pinnedAt, updatedAt, space) && conversations.getConversationRow(context.customerId, id) == null) {
                    context.reject(PINS, id, SyncMessage.SYNC_UNKNOWN_CONVERSATION)
                }
            }
        }
    }

    /**
     * A conversation as the push works through it: which of the push's messages, and of those they answer, the server has or was given
     * ([known]), and the end of the conversation ([newest], in its order). Its space is the row's.
     */
    private class Thread(val row: Map<String, AttributeValue>?, val known: MutableSet<String>, var newest: List<MessageHead>) {
        /** Set by the first message past the conversation's maximum: the later ones, which may answer it, stay out too. */
        var full = false
        /** Replies the newest turn had no room for, and what follows them. */
        val leftOut = mutableSetOf<String>()
        /** The first message has the number 1. */
        val nextSequence get() = (newest.lastOrNull()?.sequence ?: 0) + 1
        val live get() = row != null && !row.containsKey(ARCHIVED_AT_KEY)
        val space get() = Space.ofStored(row?.get(SPACE_KEY)?.s())
    }

    /** What a push needs to know of [conversationId]: as much is read however long the conversation is. */
    private suspend fun threadOf(customerId: String, conversationId: String, rows: List<JsonObject>): Thread {
        val row = conversations.getConversationRow(customerId, conversationId) ?: return Thread(null, mutableSetOf(), emptyList())
        val named = rows.filter { it.string("conversationId") == conversationId }
            .flatMap { listOfNotNull(it.string("id"), it.string("previousMessageId")?.takeIf(String::isNotBlank)) }
        val known = conversations.getMessageHeads(conversationId, named, usageOf = "").mapTo(mutableSetOf()) { it.messageId }
        val recent = row[RECENT_MESSAGES_KEY]?.ss().orEmpty().mapNotNull { RecentMessage.decode(it)?.messageId }
        return Thread(row, known, conversations.getNewestMessages(conversationId, recent))
    }

    private suspend fun applyMessages(context: PushContext, rows: List<JsonObject>) {
        val threads = mutableMapOf<String, Thread>()
        val turnRoom = TurnRoom(conversations)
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
                val thread = threads.getOrPut(conversationId) { threadOf(context.customerId, conversationId, rows) }
                if (!thread.live) {
                    context.reject(MESSAGES, id, SyncMessage.SYNC_UNKNOWN_CONVERSATION); iterator.remove(); progress = true; continue
                }
                if (id in thread.known) { iterator.remove(); progress = true; continue }
                if (thread.full || !reads.limits.takesAnother(thread.newest.lastOrNull()?.sequence)) {
                    thread.full = true
                    context.reject(MESSAGES, id, SyncMessage.SYNC_CONVERSATION_FULL); iterator.remove(); progress = true; continue
                }
                val parentId = row.string("previousMessageId")?.takeIf { it.isNotBlank() }
                if (parentId != null && parentId !in thread.known) {
                    if (pending.none { it.string("id") == parentId && it.string("conversationId") == conversationId && it !== row }) {
                        // The Mac pushes a message again as long as its parent is unknown. One that was left out never comes; after an
                        // earlier push, all that is left to tell it by is that its turn still has no room.
                        val isLeftOut = parentId in thread.leftOut || turnRoom.isFull(conversationId, thread.newest)
                        if (isLeftOut) thread.leftOut += id
                        context.reject(MESSAGES, id, if (isLeftOut) SyncMessage.SYNC_CONVERSATION_FULL else SyncMessage.SYNC_UNKNOWN_PARENT)
                        iterator.remove(); progress = true
                    }
                    continue
                }
                val message = messageOf(context, row, id, conversationId, parentId, thread.nextSequence, thread.row)
                if (message == null) { iterator.remove(); progress = true; continue }
                if ((message.role == MessageHead.ASSISTANT || turnRoom.joins(message, thread.newest)) && turnRoom.isFull(conversationId, thread.newest)) {
                    thread.leftOut += id
                    context.reject(MESSAGES, id, SyncMessage.SYNC_CONVERSATION_FULL); iterator.remove(); progress = true; continue
                }
                // A refused message stays out of the thread, so the ones that answer it name a parent the server doesn't have.
                refusing(context, MESSAGES, id) {
                    if (conversations.storedBytes(message) > LARGEST_ROW_BYTES - ROW_RESERVE_BYTES) {
                        return@refusing context.reject(MESSAGES, id, SyncMessage.SYNC_ROW_TOO_LARGE, "table" to MESSAGES, "id" to id)
                    }
                    val isNew = conversations.insertSyncedMessage(context.customerId, message, thread.space)
                    thread.known += id
                    if (isNew) {
                        thread.newest = (thread.newest + MessageHead.of(message, usageOf = "")).takeLast(NEWEST_MESSAGES)
                        if (message.role == "user") message.instructionId?.let { instructions?.trackInstructionUsage(context.customerId, conversationId, it) }
                    }
                }
                iterator.remove(); progress = true
            }
        }
        pending.forEach { row -> row.string("id")?.let { context.reject(MESSAGES, it, SyncMessage.SYNC_UNKNOWN_PARENT) } }
    }

    private suspend fun messageOf(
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
        // Cut or left out where a message can't keep them (MAX_TURN_FIELD_CHARS), never refused: a refused message would stay on the Mac.
        val aiConfig = (row["aiConfig"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().mapNotNull { config ->
            val vendor = config.string("aiVendor")?.let { name -> AIVendor.entries.firstOrNull { it.name == name } } ?: return@mapNotNull null
            AIConfig(aiVendor = vendor, model = config.string("model").orEmpty().take(MAX_TURN_FIELD_CHARS))
        }.take(MAX_TURN_MODELS)
        // The attachments the message names stay references: the bytes go through the blob sync
        // route under the account's own prefix, so a key outside it is nobody's to name here.
        val attachments = (row["attachments"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().map { ref ->
            val attachmentId = ref.string("attachmentId")
            val key = ref.string("s3Key")
            if (attachmentId.isNullOrBlank() || key == null || !key.startsWith("customers/${context.customerId}/")) {
                context.reject(MESSAGES, id, SyncMessage.SYNC_BAD_ROW, "table" to MESSAGES, "field" to "attachments"); return null
            }
            AttachmentRef(attachmentId, key, ref.string("mediaType") ?: DEFAULT_ATTACHMENT_MEDIA_TYPE, ref.string("filename"))
        }
        return Message(
            messageId = id,
            conversationId = conversationId,
            text = text,
            attachments = attachments,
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
            costUsd = (row["costUsd"] as? JsonPrimitive)?.doubleOrNull?.takeIf { dynamoNumber(it.toString()) != null },
            createdAt = createdAt,
            instructionId = instructionIdOf(context, row)?.takeIf { it.length <= MAX_TURN_FIELD_CHARS },
            instructionVersion = (row["instructionVersion"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.takeIf { it.length <= MAX_TURN_FIELD_CHARS },
        )
    }

    /** The instruction [row] names, as the server knows it: a Mac id through this push's `instructionIds`; null when it names none the server has. */
    private suspend fun instructionIdOf(context: PushContext, row: JsonObject): String? {
        val named = row.string("instructionId")?.takeIf { it.isNotBlank() } ?: return null
        return context.instructions.serverId(named)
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
            refusing(context, JOBS, jobId) { mirrorJob(context, audit, jobId, record, events.map { it as JsonObject }, chunks) }
        }
    }

    /**
     * Stores one Mac-run job: its record, its new events, its end and its diff. When one of them is too large for the
     * database, what this push stored of the job is taken back, which it can be only while the job hasn't ended: so the
     * end goes after the events.
     */
    private suspend fun mirrorJob(context: PushContext, audit: CodingAuditRepository, jobId: String, record: JsonObject, events: List<JsonObject>, chunks: List<String>) {
        val created = audit.putLocalJob(context.customerId, withServerInstruction(context, record))
        val existing = if (created) null else audit.getLocalJob(context.customerId, jobId) ?: return notTaken(context, jobId, record)
        var stored = emptyList<Int>()
        try {
            if (events.isNotEmpty()) {
                when (val result = audit.putLocalEvents(context.customerId, jobId, events)) {
                    is LocalEventsResult.Gap -> context.reject(JOBS, jobId, DesktopMessage.DESKTOP_EVENTS_GAP, "jobId" to jobId, "expectedSeq" to result.expectedSeq.toString())
                    LocalEventsResult.NotFound -> context.reject(JOBS, jobId, SyncMessage.SYNC_BAD_ROW, "table" to JOBS, "field" to "jobId")
                    is LocalEventsResult.Stored -> stored = result.seqs
                }
            }
            val status = record.string("status")
            if (existing?.fields?.get("status")?.s() == CodingAuditRepository.RUNNING && status != null && status != CodingAuditRepository.RUNNING) {
                audit.recordEnd(
                    context.customerId, jobId, status,
                    result = endResult(record, chunks), code = record.string("errorCode"), params = record["errorParams"],
                )
            } else if (chunks.isNotEmpty()) {
                audit.putLocalDiff(context.customerId, jobId, chunks)
            }
        } catch (e: Exception) {
            if (e.isTooLargeForDynamoDb()) audit.takeBackLocal(context.customerId, jobId, stored, existing)
            throw e
        }
    }

    /** Refuses a job the server didn't store: its conversation was deleted, or the account's job by that id isn't one the Mac may change. */
    private suspend fun notTaken(context: PushContext, jobId: String, record: JsonObject) {
        val conversation = record.string("conversationId")?.let { conversations.getConversationRow(context.customerId, it) }
        if (conversation?.containsKey(ARCHIVED_AT_KEY) == true) context.reject(JOBS, jobId, SyncMessage.SYNC_UNKNOWN_CONVERSATION)
        else context.reject(JOBS, jobId, SyncMessage.SYNC_BAD_ROW, "table" to JOBS, "field" to "jobId")
    }

    /** [record] naming its instruction as the server knows it, or none when the server has no such instruction. */
    private suspend fun withServerInstruction(context: PushContext, record: JsonObject): JsonObject {
        if (record.string("instructionId") == null) return record
        val instructionId = instructionIdOf(context, record)
        return JsonObject(if (instructionId == null) record - "instructionId" - "instructionVersion" else record + ("instructionId" to JsonPrimitive(instructionId)))
    }

    /** A Mac-run job's end as `recordEnd` reads a runner's result, the diff from its chunks. */
    private fun endResult(record: JsonObject, chunks: List<String>): JsonObject = buildJsonObject {
        for (key in listOf("finalAnswer", "exitStatus", "usage", "git", "filesChanged", "diffTruncated")) record[key]?.let { put(key, it) }
        if (chunks.isNotEmpty()) put("diff", chunks.joinToString(""))
    }

    // ─── Pull ─────────────────────────────────────────────────────────────────

    /**
     * Inside a conversation too large for one page: its messages up to [message] were answered, read since its row was at
     * [version] ([Versions]). One added since can sort before [message], so the conversation is read again once its row has another.
     */
    private data class Position(val conversation: String, val message: String, val version: String?)

    /** How a feed tells that a conversation changed: what [of] its row grows with every message, and which messages are [after] one. */
    private class Versions(val of: (Map<String, AttributeValue>) -> String?, val after: (Message, String) -> Boolean)

    /** Whether a feed read up to [seq] has yet to bring this message. One that is stored but got no number always comes: no feed knows whether it went. */
    private fun Message.numberedAfter(seq: Long): Boolean = (syncSeq ?: Long.MAX_VALUE) > seq

    private val numbered = Versions({ it.seq()?.toString() }) { message, version -> message.numberedAfter(version.toLong()) }
    private val timed = Versions({ it["updatedAt"]?.s() }) { message, version ->
        message.time()?.isAfter(Instant.parse(version).minus(CHAT_MESSAGE_GRACE)) == true
    }
    /** For a history: whatever changes while it is read comes again as a change. */
    private val unversioned = Versions({ null }) { _, _ -> true }

    /**
     * Where the numbered Build feed stands: read up to [seq] and, on the way through a page's worth
     * of changes, inside a conversation ([at]). [floor] is the number the way began at: a
     * conversation numbered late can hold messages numbered early, so every page of it carries the
     * messages after [floor], not after [seq]. After a history that is [WHOLE_CONVERSATIONS]: one
     * written to just before or during it can be missing where the history looked for it, and then the
     * Mac has none of its messages. [back] is where the next way begins when this one passed numbers
     * whose rows can't all have been seen ([SyncPosition.sure]).
     */
    private data class Feed(val seq: Long, val floor: Long? = null, val at: Position? = null, val back: Long? = null) {
        val messagesAfter get() = floor ?: seq
    }

    /** What a history answers beside its conversations, before them and in this order. */
    private enum class ItemKind { PROJECT, AGENT, PART, INSTRUCTION }

    /** The items up to [id] among [kind]'s, in id order, were answered; none of them while [id] is empty. */
    private data class ItemsAt(val kind: ItemKind, val id: String = "")

    /**
     * The memory history (one CREATE per live memory): [sent] once the Mac has it all, so a pull that
     * asks for memory operations gets the changes alone; before that, those up to the memory [at].
     */
    private data class Memories(val sent: Boolean = false, val at: String? = null)

    /**
     * Where a pull continues: a history's index page, or the number and the time read up to. `items`
     * is where its items stand while some are still to come, null once all went.
     */
    private sealed class Cursor {
        abstract val memories: Memories
        /**
         * The first pull, page by page over the Build listing after the items. [seq] is the last number every index
         * showed when it began ([SyncPosition.shown]): what is numbered after it comes with the changes, in the history or not.
         */
        data class History(
            val seq: Long, val key: Map<String, String>? = null, val at: Position? = null, val items: ItemsAt? = ItemsAt(ItemKind.PROJECT),
            override val memories: Memories = Memories(),
        ) : Cursor()
        /** After the Build history, page by page over the Chat listing after the Chat projects; [since] is the Chat watermark, fixed when this pass began. */
        data class ChatHistory(
            val feed: Feed, val key: Map<String, String>? = null, val since: Instant? = null, val at: Position? = null,
            val items: ItemsAt? = ItemsAt(ItemKind.PROJECT), override val memories: Memories = Memories(),
        ) : Cursor()
        /**
         * Every later pull: the Build rows numbered after [feed] and, with a watermark, the Chat rows
         * changed after [since]; [key] and [at] continue a Chat page, [items] the Chat projects after the last one,
         * which began to be read at [projectsAt]. [historyTo] is when the Chat history ended: a
         * conversation changed until then comes whole, as with [WHOLE_CONVERSATIONS], for one page of that
         * history can take several listings.
         */
        data class Changes(
            val feed: Feed, val since: Instant?, val key: Map<String, String>? = null, val at: Position? = null, val items: ItemsAt? = null,
            val projectsAt: Instant? = null, val historyTo: Instant? = null,
            override val memories: Memories = Memories(),
        ) : Cursor()

        fun with(memories: Memories): Cursor = when (this) {
            is History -> copy(memories = memories)
            is ChatHistory -> copy(memories = memories)
            is Changes -> copy(memories = memories)
        }
    }

    private fun encode(cursor: Cursor): String {
        fun MutableMap<String, String>.position(at: Position?, conversation: String, message: String, version: String) {
            if (at != null) { put(conversation, at.conversation); put(message, at.message); at.version?.let { put(version, it) } }
        }
        fun MutableMap<String, String>.feed(feed: Feed) {
            put(SEQ, feed.seq.toString())
            feed.floor?.let { put(FLOOR, it.toString()) }
            feed.back?.let { put(BACK, it.toString()) }
            position(feed.at, FEED_AT_CONVERSATION, FEED_AT_MESSAGE, FEED_AT_VERSION)
        }
        // A history with neither a key nor a position hasn't begun its conversations, so its items' end is spelled out.
        fun MutableMap<String, String>.items(items: ItemsAt?, begun: Boolean) {
            if (items != null) put(ITEMS, "${items.kind}:${items.id}") else if (!begun) put(ITEMS, ITEMS_DONE)
        }
        val values = buildMap {
            when (cursor) {
                is Cursor.History -> {
                    put(PHASE, HISTORY); put(SEQ, cursor.seq.toString()); items(cursor.items, cursor.key != null || cursor.at != null)
                    position(cursor.at, AT_CONVERSATION, AT_MESSAGE, AT_VERSION); putAll(cursor.key.orEmpty())
                }
                is Cursor.ChatHistory -> {
                    put(PHASE, CHAT); feed(cursor.feed); cursor.since?.let { put(CHAT_SINCE, it.toString()) }
                    items(cursor.items, cursor.key != null || cursor.at != null)
                    position(cursor.at, AT_CONVERSATION, AT_MESSAGE, AT_VERSION); putAll(cursor.key.orEmpty())
                }
                is Cursor.Changes -> {
                    put(PHASE, CHANGES); feed(cursor.feed); cursor.since?.let { put(CHAT_SINCE, it.toString()) }; items(cursor.items, begun = true)
                    cursor.projectsAt?.let { put(CHAT_PROJECTS_AT, it.toString()) }
                    cursor.historyTo?.let { put(CHAT_HISTORY_TO, it.toString()) }
                    position(cursor.at, AT_CONVERSATION, AT_MESSAGE, AT_VERSION); putAll(cursor.key.orEmpty())
                }
            }
            if (cursor.memories.sent) put(MEMORIES, "1")
            cursor.memories.at?.let { put(MEMORIES_AT, it) }
        }
        return Base64.getUrlEncoder().withoutPadding().encodeToString(Json.encodeToString(cursorSerializer, values).toByteArray())
    }

    /**
     * The cursor [since] stands for; null starts the history. Refused unless it is this account's and as [encode]
     * writes them: it comes back from a client.
     * A changes cursor without a watermark is a Build-only pull's: when this pull asks for
     * [chat] too, its Chat history comes first.
     */
    private fun decode(customerId: String, since: String?, chat: Boolean): Cursor? {
        if (since.isNullOrBlank()) return null
        val values = try {
            Json.decodeFromString(cursorSerializer, String(Base64.getUrlDecoder().decode(since.trim())))
        } catch (e: Exception) {
            refuseCursor()
        }
        fun number(field: String, from: Long): Long? = values[field]?.let { text -> text.toLongOrNull()?.takeIf { it >= from } ?: refuseCursor() }
        fun instant(field: String): Instant? = values[field]?.let { text -> runCatching { Instant.parse(text) }.getOrNull()?.takeIf { it.epochSecond in TIMES } ?: refuseCursor() }
        fun position(conversation: String, message: String, version: String?): Position? {
            if (conversation !in values && message !in values) return null
            return Position(values[conversation]?.takeIf(::isId) ?: refuseCursor(), values[message]?.takeIf(::isId) ?: refuseCursor(), version)
        }
        val seq = number(SEQ, 0) ?: refuseCursor()
        val watermark = instant(CHAT_SINCE)
        val memories = Memories(
            sent = values[MEMORIES] == "1",
            at = values[MEMORIES_AT]?.also { if (!it.startsWith(MEMORY_ITEM_PREFIX) || !isId(it)) refuseCursor() },
        )
        val at = position(AT_CONVERSATION, AT_MESSAGE, instant(AT_VERSION)?.let { values[AT_VERSION] })
        val feed = Feed(
            seq, number(FLOOR, WHOLE_CONVERSATIONS), position(FEED_AT_CONVERSATION, FEED_AT_MESSAGE, number(FEED_AT_VERSION, 0)?.toString()), number(BACK, 0),
        )
        val key = (values - CURSOR_FIELDS).takeIf { it.isNotEmpty() }
        if (key != null) {
            val listing = if (values[PHASE] == HISTORY) BUILD_LISTING else CHAT_LISTING
            if (key.keys != listing || !key.values.all(::isId) || listOf(CUSTOMER_ID_KEY, BUILD_CUSTOMER_ID_KEY).any { it in key && key[it] != customerId }) refuseCursor()
            // DynamoDB takes no place before the listing's own start.
            if (values[PHASE] == CHANGES && watermark != null && key.getValue("updatedAt") < indexBound(watermark)) refuseCursor()
        }
        // A history's cursor from before items were paged has a key or a position, and its first page carried them all.
        val items = when (val value = values[ITEMS]) {
            null -> ItemsAt(ItemKind.PROJECT).takeIf { key == null && at == null }
            ITEMS_DONE -> null
            else -> ItemKind.entries.find { it.name == value.substringBefore(':') }?.let { ItemsAt(it, value.substringAfter(':', "")) }
                ?.takeIf { it.id.isEmpty() || isId(it.id) } ?: refuseCursor()
        }
        return when (values[PHASE]) {
            HISTORY -> Cursor.History(seq, key, at, items, memories)
            // One from before [WHOLE_CONVERSATIONS] doesn't say whether the Build history missed any.
            CHAT -> Cursor.ChatHistory(feed.copy(floor = feed.floor ?: WHOLE_CONVERSATIONS), key, watermark, at, items, memories)
            CHANGES -> if (watermark == null && chat) Cursor.ChatHistory(feed, memories = memories)
                else Cursor.Changes(feed, watermark, key, at, items.takeIf { ITEMS in values }, instant(CHAT_PROJECTS_AT), instant(CHAT_HISTORY_TO), memories)
            else -> refuseCursor()
        }
    }

    private fun refuseCursor(): Nothing = invalidInput(SyncMessage.SYNC_CURSOR_INVALID)

    /** Something a table can be asked for, and no longer than any id made here. */
    private fun isId(value: String): Boolean = value.isNotBlank() && value.length <= MAX_ID_CHARS

    /**
     * The account's [spaces] as they changed since [since] (null: from the beginning), as much of
     * them as one page holds ([com.genflowly.config.ConversationLimits]) and at most [limit]
     * conversations a space, with the cursor to continue from. A conversation too large for a page
     * comes over several, its messages in id order: a Mac inserts each message once, whatever the
     * page it came in. The page counts what it gathers ([ConversationReads.gather]); run it inside
     * [ConversationReads.leased] and answer there. Build alone is the
     * 0.4.x pull, rows as before; Chat rows come only when asked for, and the memory operations
     * ([kinds]) likewise: the whole state as CREATEs the first time, then the operations numbered
     * after the cursor.
     * @throws com.genflowly.messages.InvalidInputException SYNC_CURSOR_INVALID for a cursor that isn't this account's.
     */
    suspend fun pull(
        customerId: String,
        since: String?,
        limit: Int,
        settingsHash: String? = null,
        spaces: Set<Space> = setOf(Space.BUILD),
        kinds: Set<SyncKind> = emptySet(),
    ): JsonObject = reads.gather(customerId, tooLarge = { ConversationRefusedException.tooLarge() }) { gathering ->
        val chat = Space.CHAT in spaces
        val start = decode(customerId, since, chat) ?: Cursor.History(sequence.position(customerId).shown)
        val out = PullPage(customerId, gathering)
        val ops = SyncKind.MEMORY_OPS in kinds && memorySync != null
        out.includeMemoryOps = ops
        val memoryHistory = ops && !start.memories.sent
        // Read before the memories: one that changes after them has a later number, and comes with the next pull.
        val position = if (start is Cursor.History) SyncPosition(start.seq) else sequence.position(customerId)
        val memories = if (memoryHistory) out.memoryHistory(start.memories.at) else start.memories
        // Memories that changed while their history took several pages have numbers past the feed's:
        // the feed stands still until the history is over, and the next pull carries them.
        val next = if (memoryHistory && (!memories.sent || start.memories.at != null || out.isFull)) {
            out.hasMore = true
            start
        } else {
            page(customerId, start, position, limit, chat, ops && !memoryHistory, out)
        }
        settings(customerId)?.takeIf { it["hash"]?.let { h -> (h as JsonPrimitive).content } != settingsHash }?.let { out.settings(it) }
        out.toJson(encode(next.with(memories)))
    }

    private suspend fun page(customerId: String, cursor: Cursor, position: SyncPosition, limit: Int, chat: Boolean, memoryOps: Boolean, out: PullPage): Cursor = when (cursor) {
        is Cursor.History -> {
            val items = cursor.items?.let { out.historyItems(it) }
            if (items != null || out.isFull) {
                out.hasMore = true
                cursor.copy(items = items)
            } else {
                val page = conversations.listBuildRowsByActivity(customerId, cursor.key?.mapValues { av(it.value) }, limit)
                val stop = out.fill(page.rows, Space.BUILD, cursor.at, unversioned) { true }
                val nextKey = page.keyAt(stop, cursor.key)
                val feed = Feed(cursor.seq, WHOLE_CONVERSATIONS)
                val chatHistory = Cursor.ChatHistory(feed)
                when {
                    stop != null || nextKey != null -> { out.hasMore = true; Cursor.History(cursor.seq, nextKey, stop?.at, items = null) }
                    !chat -> Cursor.Changes(feed, null)
                    out.isFull -> { out.hasMore = true; chatHistory }
                    else -> chatHistory(customerId, chatHistory, limit, out)
                }
            }
        }
        // A Build-only pull leaves a Chat history where it stands, for a pull that asks for Chat to finish.
        is Cursor.ChatHistory -> if (chat) chatHistory(customerId, cursor, limit, out) else cursor.copy(feed = buildChanges(customerId, cursor.feed, position, limit, out, memoryOps))
        is Cursor.Changes -> {
            val feed = buildChanges(customerId, cursor.feed, position, limit, out, memoryOps)
            if (chat && cursor.since != null && !out.isFull) chatChanges(customerId, cursor.copy(feed = feed), cursor.since, limit, out)
            else {
                out.hasMore = out.hasMore || (chat && cursor.since != null)
                cursor.copy(feed = feed)
            }
        }
    }

    /** The listing's key to read on from: after the row before [stop], or after the page when all of it went. */
    private fun ConversationRepository.BuildRowsPage.keyAt(stop: Stop?, from: Map<String, String>?): Map<String, String>? = when {
        stop == null -> nextKey?.encoded()
        stop.index == 0 -> from
        else -> keys[stop.index - 1].encoded()
    }

    /**
     * One page of the Build rows numbered after [feed], conversations, projects, agents, parts,
     * instructions and ([memoryOps]) memory operations in the order of their numbers; answers where
     * the feed stands now: everything numbered up to it went, and it is never past [position], the
     * counter as it was before any of them was read. Once all went it goes back over the newest
     * numbers, whose rows may not all have been there to see, and what they number comes again.
     *
     * A conversation has one number, the last it was written at, while its messages keep theirs. So
     * once the items reach the counter the conversations are listed past it too: one written again since
     * the counter was read is at a later number, and is the only way to its earlier messages. The feed
     * moves by the number a conversation was listed at: its row is read later, and whatever was
     * numbered between the two wasn't listed. Until the listing is over the floor stays, for those
     * still to come; and longer while one can have been missed, for it may hold messages from anywhere
     * above the floor. None was when all that the index may lack is named and the counter stood still
     * meanwhile, for no conversation left its place then.
     */
    private suspend fun buildChanges(customerId: String, feed: Feed, position: SyncPosition, limit: Int, out: PullPage, memoryOps: Boolean): Feed {
        val upper = position.seq
        // Past the counter there is nothing yet, and what comes there would be taken for sent.
        if (feed.seq > upper) refuseCursor()
        // Nothing is numbered after the feed, and so neither is a conversation that an earlier way or a history missed.
        if (feed.seq == upper && feed.at == null && feed.back == null) return Feed(minOf(upper, position.sure))
        val items = feedItems(customerId, feed.seq, position, memoryOps, out)
        val waiting = ArrayDeque(items.rows)
        var sent = feed.seq
        /** Adds the items numbered up to [to]; false when the page filled up before them. What shares one number goes together. */
        suspend fun itemsTo(to: Long): Boolean {
            while (waiting.isNotEmpty() && waiting.first().first <= to) {
                val (seq, add) = waiting.first()
                if (out.isFull && seq != sent) return false
                add()
                waiting.removeFirst()
                sent = seq
            }
            sent = maxOf(sent, to)
            return true
        }
        val page = conversations.listBuildRowsBySequence(customerId, feed.seq, items.end.takeIf { it < upper }, limit, position.conversations)
        val stop = out.fill(
            page.rows, Space.BUILD, feed.at, numbered,
            before = { row -> itemsTo(minOf(page.numberOf(row) - 1, items.end)) },
            after = { row -> sent = maxOf(sent, minOf(page.numberOf(row), items.end)) },
        ) { it.numberedAfter(feed.messagesAfter) }
        val listedTo = if (page.nextKey != null) minOf(page.lastNumber ?: feed.seq, items.end) else items.end
        out.hasMore = stop != null || !itemsTo(listedTo) || listedTo < upper || page.nextKey != null
        val back = minOf(feed.back ?: sent, position.sure, sent)
        if (out.hasMore) return Feed(sent, feed.messagesAfter, stop?.at, back.takeIf { it < sent })
        val floor = feed.messagesAfter.takeIf { it < back && !(feed.back == null && position.named && sequence.current(customerId) == upper) }
        return Feed(back, floor)
    }

    /**
     * What is numbered after [since] and up to [position] beside the conversations, in the order of its numbers: each
     * a call that puts it on [out] as it is by then, or as a tombstone when it is gone for the account.
     */
    private suspend fun feedItems(customerId: String, since: Long, position: SyncPosition, memoryOps: Boolean, out: PullPage): NumberedRows<suspend () -> Unit> {
        val upper = position.seq
        val projectRows = LowestNumbered<Map<String, AttributeValue>>(since, upper)
        projects.projectRows(customerId, Space.BUILD).collect { row -> row.seq()?.let { projectRows.add(it, row) } }
        val agentIds = LowestNumbered<String>(since, upper)
        val unlisted = position.agents.toMutableMap()
        graphRepository.syncedGraphPages(customerId).collect { page ->
            page.forEach { row -> row[GRAPH_ID_KEY]?.s()?.let { id -> listOfNotNull(row.seq(), unlisted.remove(id)).maxOrNull()?.let { agentIds.add(it, id) } } }
        }
        unlisted.forEach { (id, seq) -> agentIds.add(seq, id) }
        val sources = listOfNotNull(
            projectRows.rows().map { row -> suspend { out.project(row, Space.BUILD) } },
            agentIds.rows().map { id -> suspend { agentRows(customerId, listOf(id)).collect { (row, isCode) -> if (isCode) out.agent(row) else out.agentGone(row) } } },
            syncChanges?.changes(customerId, since, upper)?.map { change -> suspend { out.changed(change) } },
            memorySync?.takeIf { memoryOps }?.changes(customerId, since, upper)?.map { op -> suspend { out.memoryOp(op) } },
        )
        val end = sources.minOf { it.end }
        return NumberedRows(sources.flatMap { it.rows }.filter { (seq, _) -> seq <= end }.sortedBy { (seq, _) -> seq }, end)
    }

    /**
     * One page of the Chat history: the Chat projects, then the conversations, newest activity first.
     * The watermark is fixed as this pass begins (the pull's time less [CHAT_WATERMARK_LAG]), so
     * whatever changes while the history is read comes again as a change, whole ([Cursor.Changes.historyTo]).
     */
    private suspend fun chatHistory(customerId: String, cursor: Cursor.ChatHistory, limit: Int, out: PullPage): Cursor {
        val since = cursor.since ?: clock().minus(CHAT_WATERMARK_LAG)
        val items = cursor.items?.let { out.projects(Space.CHAT, it.id) }
        if (items != null || out.isFull) {
            out.hasMore = true
            return cursor.copy(since = since, items = items)
        }
        val page = conversations.listChatRowsByActivity(customerId, cursor.key?.mapValues { av(it.value) }, limit, since = null)
        val stop = out.fill(page.rows, Space.CHAT, cursor.at, unversioned) { true }
        val nextKey = page.keyAt(stop, cursor.key)
        out.hasMore = stop != null || nextKey != null
        return if (out.hasMore) Cursor.ChatHistory(cursor.feed, nextKey, since, stop?.at, items = null)
        else Cursor.Changes(cursor.feed, since, historyTo = clock())
    }

    /**
     * One page of the Chat rows changed after [since], oldest first from the cursor's key: each conversation
     * (a tombstone once archived) with its messages written after the watermark less
     * [CHAT_MESSAGE_GRACE], all of them until the watermark has passed the history's end, and after the
     * last of them the projects. The watermark moves to the time the projects began to be read less
     * [CHAT_WATERMARK_LAG] once all of them went, never back: one renamed on the way through several
     * pages of them comes with the next pull.
     */
    private suspend fun chatChanges(customerId: String, cursor: Cursor.Changes, since: Instant, limit: Int, out: PullPage): Cursor {
        val projectsAt = cursor.projectsAt ?: clock()
        val page = conversations.listChatRowsByActivity(customerId, cursor.key?.mapValues { av(it.value) }, limit, since = indexBound(since))
        val messagesAfter = since.minus(CHAT_MESSAGE_GRACE)
        val whole = cursor.historyTo?.isAfter(since) == true
        val stop = out.fill(page.rows, Space.CHAT, cursor.at, timed, changed = { it.time("updatedAt")?.isAfter(since) == true }) {
            whole || it.time()?.isAfter(messagesAfter) == true
        }
        val nextKey = page.keyAt(stop, cursor.key)
        if (stop != null || nextKey != null) {
            out.hasMore = true
            return cursor.copy(key = nextKey, at = stop?.at)
        }
        val items = out.projects(Space.CHAT, cursor.items?.id.orEmpty()) { it.time("updatedAt")?.isAfter(since) == true }
            ?: return maxOf(since, projectsAt.minus(CHAT_WATERMARK_LAG)).let { next ->
                Cursor.Changes(cursor.feed, next, historyTo = cursor.historyTo?.takeIf { it.isAfter(next) }, memories = cursor.memories)
            }
        out.hasMore = true
        return cursor.copy(key = page.keys.lastOrNull()?.encoded() ?: cursor.key, at = null, items = items, projectsAt = projectsAt)
    }

    /**
     * The listing's lower bound for [since]: its second, with the fraction spelled out. Stored
     * times mix fraction lengths ("…:00Z", "…:00.120Z", "…:00.120456Z"), and as strings a
     * fractionless time sorts after every fraction of its second, so only a bound of this shape
     * is below every time at or after it; the rows read are then compared as instants.
     */
    private fun indexBound(since: Instant): String = INDEX_BOUND.format(since.truncatedTo(ChronoUnit.SECONDS))

    /**
     * The account's connectors, the names of the connector keys stored here with when each was saved,
     * Mac-run servers and coding preferences as one snapshot, each list in id order, and the SHA-256
     * (hex) of it all as `hash`; null unless all are wired.
     */
    private suspend fun settings(customerId: String): JsonObject? {
        val connectors = connectors ?: return null
        val servers = localServers ?: return null
        val preferences = codingPreferences ?: return null
        val body = buildJsonObject {
            put(CONNECTORS, JsonArray(connectors.synced(customerId)))
            put("connectorKeys", JsonArray(connectors.syncedKeys(customerId)))
            put(LOCAL_MCP_SERVERS, JsonArray(servers.list(customerId).sortedBy { it.id }.map { localServerJson(it) }))
            put(CODING_PREFERENCES, JsonArray(preferences.synced(customerId).map { preference ->
                buildJsonObject {
                    put("scope", preference.scope)
                    put("id", preference.id)
                    put("level", preference.level)
                    put("mcpServers", buildJsonArray { preference.mcpServers.forEach { add(buildJsonObject { put("kind", it.kind); put("id", it.id) }) } })
                    put("updatedAt", preference.changedAt)
                }
            }))
        }
        val hash = MessageDigest.getInstance("SHA-256").digest(body.toString().toByteArray()).joinToString("") { "%02x".format(it) }
        return JsonObject(mapOf("hash" to JsonPrimitive(hash)) + body)
    }

    private fun localServerJson(server: LocalMcpServer): JsonObject = buildJsonObject {
        put("id", server.id)
        put("name", server.name)
        put("command", server.command)
        put("args", JsonArray(server.args.map { JsonPrimitive(it) }))
        put("secretNames", JsonArray(server.secretNames.map { JsonPrimitive(it) }))
        put("tools", buildJsonArray { server.tools.forEach { add(buildJsonObject { put("name", it.name); put("description", it.description) }) } })
        put("toolsReportedAt", server.toolsReportedAt)
        put("updatedAt", server.updatedAt)
        put("macs", buildJsonArray { server.macs.forEach { add(buildJsonObject { put("id", it.id); put("name", it.name) }) } })
    }

    /**
     * The rows of those of [graphIds] that are the customer's agents, in that order, each with whether it
     * is a live Code agent. Nothing of their steps is read but the types. A live agent with a step whose type
     * isn't known, and none that makes it a Code agent, is left out: the Mac would delete its copy of an agent
     * that is said to be none.
     */
    private fun agentRows(customerId: String, graphIds: List<String>): Flow<Pair<Map<String, AttributeValue>, Boolean>> = flow {
        for (ids in graphIds.chunked(AGENTS_AT_ONCE)) {
            val rows = graphRepository.graphHeads(customerId, ids).associateBy { it[GRAPH_ID_KEY]?.s() }
            fun nodeIdsOf(row: Map<String, AttributeValue>) = row[GRAPH_NODE_IDS_KEY]?.l()?.map { it.s().orEmpty() }.orEmpty()
            val live = rows.values.filterNot { it.containsKey(DELETED_AT_KEY) }
            val typeById = graphRepository.nodeTypes(live.flatMap(::nodeIdsOf)).associate { it[NODE_ID_KEY]?.s() to it[NODE_TYPE_KEY]?.s() }
            for (row in ids.mapNotNull { rows[it] }) {
                val isLive = !row.containsKey(DELETED_AT_KEY)
                val types = nodeIdsOf(row).map { typeById[it] }
                val isCode = isLive && AgentCategory.of(types, row[GRAPH_CATEGORY_KEY]?.s() ?: AgentCategory.CONVERSATION.name) == AgentCategory.CODE.name
                if (isLive && !isCode && (types.isEmpty() || null in types)) {
                    logger.warn { "Build sync: agent ${row[GRAPH_ID_KEY]?.s()} goes to no Mac, it has a step without a type" }
                    unreadable("pull")
                    continue
                }
                emit(row to isCode)
            }
        }
    }

    /**
     * The agent as the account's Mac keeps it; null, and the Mac goes without it, when it can't be exported or
     * its texts take more than half of what one answer may: whatever page it comes to has room for the
     * other half, so one agent never keeps a pull from ending. A database that doesn't answer fails the pull
     * instead: one that went on would never come back to this agent.
     */
    private suspend fun specOf(customerId: String, graphId: String, gathering: ConversationReads.Gathering): JsonObject? {
        val spec = try {
            gathering.aside(reads.limits.readHeapBytes / 2) { agentSpecs.export(customerId, graphId, gathering) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ConversationReads.OutOfRoom) {
            throw e
        } catch (e: Exception) {
            if (e.refusal()?.retryAfterSeconds != null || e.isFailedDatabaseCall()) throw e
            logger.warn { "Build sync: agent $graphId goes to no Mac, its export failed: ${e.javaClass.simpleName}" }
            unreadable("pull")
            return null
        }
        if (spec == null) logger.warn { "Build sync: agent $graphId goes to no Mac, it is too large" }
        return spec
    }

    /** Where a full page stopped in the rows it was given: before row [index], or inside its messages at [at]. */
    private class Stop(val index: Int, val at: Position?)

    /**
     * One pull's answer for [customerId]'s Mac as [gathering] counts it. It ends once it takes
     * `pullPageHeapBytes`; one item more than fills it (an agent with the texts of its instructions, an
     * instruction with the parts it places) goes on top.
     */
    private inner class PullPage(val customerId: String, private val gathering: ConversationReads.Gathering) {
        private var heapLeft = reads.limits.pullPageHeapBytes
        private var readLeft = reads.limits.pullPageReadBytes
        /** Nothing more goes in. Never true of an empty page, so a pull always gets further. */
        val isFull get() = heapLeft <= 0 || readLeft <= 0

        val conversations = mutableListOf<JsonObject>()
        val messages = mutableListOf<JsonObject>()
        val projects = mutableListOf<JsonObject>()
        val pins = mutableListOf<JsonObject>()
        val tombstones = mutableListOf<JsonObject>()
        val agents = mutableListOf<JsonObject>()
        val parts = linkedMapOf<String, JsonObject>()
        val instructions = linkedMapOf<String, JsonObject>()
        val memoryOps = mutableListOf<JsonObject>()
        /** Only a pull that asked for memory operations carries the table, so a 0.4.x pull reads as before. */
        var includeMemoryOps = false
        private var settings: JsonObject? = null
        private val names = mutableMapOf<String, String?>()
        var hasMore = false

        private fun count(row: JsonObject): Long {
            val bytes = HeapWeight.ofJson(row)
            gathering.take(bytes)
            heapLeft -= bytes
            return bytes
        }

        private fun MutableList<JsonObject>.put(row: JsonObject) {
            count(row)
            this += row
        }

        /** Adds each of [items], which are in id order after [after], until the page is full: the id of the last one, null when all went. */
        private suspend fun <T> addEach(items: Flow<T>, after: String, idOf: (T) -> String, add: suspend (T) -> Unit): String? {
            var last = after
            var full = false
            items.takeWhile { full = isFull; !full }.collect { add(it); last = idOf(it) }
            return last.takeIf { full }
        }

        /**
         * Everything of the account that isn't in a conversation, from [at] on: projects, Code agents,
         * and the parts and instructions its Mac keeps, each kind by id. Where the page filled up, or
         * null when all went. A small account's go on its first page, with its conversations.
         */
        suspend fun historyItems(at: ItemsAt): ItemsAt? {
            var partHeads: List<Pair<ItemHead, ShareRole>>? = null
            suspend fun syncedParts() = partHeads ?: this@BuildSyncService.parts?.syncedHeads(customerId).orEmpty().also { partHeads = it }
            for (kind in ItemKind.entries.filter { it >= at.kind }) {
                val after = if (kind == at.kind) at.id else ""
                val stopped: String? = when (kind) {
                    ItemKind.PROJECT -> projects(Space.BUILD, after)?.id
                    ItemKind.AGENT -> {
                        val ids = mutableListOf<String>()
                        graphRepository.syncedGraphPages(customerId).collect { page ->
                            page.filterNot { it.containsKey(DELETED_AT_KEY) }.mapNotNullTo(ids) { row -> row[GRAPH_ID_KEY]?.s()?.takeIf { it > after } }
                        }
                        addEach(agentRows(customerId, ids.sorted()), after, { it.first.getValue(GRAPH_ID_KEY).s() }) { (row, isCode) -> if (isCode) agent(row) }
                    }
                    ItemKind.PART -> this@BuildSyncService.parts?.let { service ->
                        val heads = syncedParts().filter { (head, _) -> head.id > after }
                        val roles = heads.associate { (head, role) -> head.id to role }
                        addEach(service.rowsOf(heads.map { it.first }), after, { it.id }) { part(it, roles.getValue(it.id)) }
                    }
                    ItemKind.INSTRUCTION -> this@BuildSyncService.instructions?.let { service ->
                        val heads = service.syncedHeads(customerId).filter { (head, _) -> head.id > after }
                        val roles = heads.associate { (head, role) -> head.id to role }
                        val sent = if (heads.isEmpty()) emptySet() else syncedParts().mapTo(HashSet()) { (head, _) -> head.id }
                        addEach(service.rowsOf(heads.map { it.first }), after, { it.id }) { instruction(it, roles.getValue(it.id), sent) }
                    }
                }
                if (stopped != null) return ItemsAt(kind, stopped)
            }
            return null
        }

        /** The account's projects of [space] after [after] that [changed], tombstones of deleted ones included; as [historyItems] answers. */
        suspend fun projects(space: Space, after: String, changed: (Map<String, AttributeValue>) -> Boolean = { true }): ItemsAt? =
            addEach(
                this@BuildSyncService.projects.projectRows(customerId, space, after.ifEmpty { null }).filter { changed(it) },
                after, { it.getValue(PROJECT_ID_KEY).s() },
            ) { project(it, space) }?.let { ItemsAt(ItemKind.PROJECT, it) }

        /** One CREATE per live memory, those after the memory [after] on. */
        suspend fun memoryHistory(after: String?): Memories =
            addEach(memorySync!!.history(customerId, after), after.orEmpty(), { it.target }) { memoryOp(it) }?.let { Memories(at = it) } ?: Memories(sent = true)

        suspend fun memoryOp(op: MemoryOp) = memoryOps.put(op.toJson())

        /** The account's connectors, Mac-run servers and coding preferences, on whatever page asks: a snapshot isn't cut. */
        suspend fun settings(snapshot: JsonObject) {
            settings = snapshot
            count(snapshot)
        }

        /** A part or an instruction as it is now, with the parts it places; a tombstone when the account can no longer see it. */
        suspend fun changed(change: SyncChange) {
            when (change.table) {
                PARTS -> {
                    val latest = this@BuildSyncService.parts?.latest(change.itemId, consistent = true)
                    val access = latest?.let { this@BuildSyncService.parts.accessOf(customerId, it) }
                    if (latest == null || access == null) tombstones.put(tombstone(PARTS, change.itemId, change.at)) else part(latest, access.role)
                }
                INSTRUCTIONS -> {
                    val seen = this@BuildSyncService.instructions?.latestFor(customerId, change.itemId)
                    if (seen == null) tombstones.put(tombstone(INSTRUCTIONS, change.itemId, change.at)) else instruction(seen.first, seen.second)
                }
            }
        }

        /** A part as the account's Mac keeps it: its latest version, the account's role on it and who made it. What it takes. */
        suspend fun part(part: com.genflowly.models.Part, role: ShareRole): Long {
            if (part.id in parts) return 0
            val row = buildJsonObject {
                put("id", part.id)
                put("clientId", this@BuildSyncService.parts?.clientIdOf(part.id))
                put("name", part.name)
                put("version", part.version)
                put("role", role.name)
                put("creatorName", this@BuildSyncService.parts?.usernameOf(part.creator, names))
                put("updatedAt", part.syncUpdatedAt ?: part.createdAt)
                put("snapshot", PartSnapshot.of(part).toJson())
            }
            parts[part.id] = row
            return count(row)
        }

        /**
         * An instruction as the account's Mac keeps it: its latest version with its blocks and rendered text,
         * the account's role on it and who made it; then the parts it places, but for those [sent].
         */
        suspend fun instruction(row: com.genflowly.models.Instruction, role: ShareRole, sent: Set<String> = emptySet()) {
            if (row.id in instructions) return
            val json = buildJsonObject {
                put("id", row.id)
                put("clientId", this@BuildSyncService.instructions?.clientIdOf(row.id))
                put("name", row.name)
                put("version", row.version ?: 1)
                put("role", role.name)
                put("creatorName", this@BuildSyncService.parts?.usernameOf(row.creator, names))
                put("updatedAt", row.syncUpdatedAt ?: row.createdAt)
                put("snapshot", InstructionSnapshot.of(row).toJson())
            }
            instructions[row.id] = json
            count(json)
            placedParts(row.content.filterIsInstance<PartBlock>().map { it.partId }.toSet() - sent)
        }

        /**
         * Those of [partIds] the account can see, Library parts included, read-only, as long as they take
         * no more than a page between them: the instruction placing them carries the text of each.
         */
        private suspend fun placedParts(partIds: Set<String>) {
            val service = this@BuildSyncService.parts ?: return
            var room = reads.limits.pullPageHeapBytes
            for (partId in partIds - parts.keys) {
                if (room <= 0) return
                val latest = service.latest(partId) ?: continue
                val access = service.accessOf(customerId, latest) ?: continue
                room -= part(latest, access.role)
            }
        }

        /**
         * Finishes the conversation the last page stopped in ([at]), then adds the [changed] ones of
         * [rows] with their messages until the page is full; null when all went. The conversation is
         * read by its id: written to since, it has left its place in the listing. [before] adds what
         * comes ahead of a row, false when that filled the page, and [after] hears that a row went. Listed again
         * with another version ([versions]) than when its reading began, the conversation of [at] comes
         * again, with the messages after that version.
         */
        suspend fun fill(
            rows: List<Map<String, AttributeValue>>, space: Space, at: Position?, versions: Versions,
            changed: (Map<String, AttributeValue>) -> Boolean = { true },
            before: suspend (Map<String, AttributeValue>) -> Boolean = { true }, after: (Map<String, AttributeValue>) -> Unit = {},
            carries: (Message) -> Boolean,
        ): Stop? {
            if (at != null) {
                val row = this@BuildSyncService.conversations.getConversationRow(customerId, at.conversation)
                if (row != null) conversation(at.conversation, row, space, at.message, carries)?.let { return Stop(0, at.copy(message = it)) }
            }
            rows.forEachIndexed { index, row ->
                val id = row[CONVERSATION_ID_KEY]?.s() ?: return@forEachIndexed
                if (!changed(row)) return@forEachIndexed
                if (!before(row)) return Stop(index, null)
                val version = versions.of(row)
                val finished = at?.takeIf { it.conversation == id }
                if (finished == null || finished.version != version) {
                    if (isFull) return Stop(index, null)
                    val since = finished?.version
                    conversation(id, row, space, null) { carries(it) && (since == null || versions.after(it, since)) }
                        ?.let { return Stop(index, Position(id, it, version)) }
                }
                after(row)
            }
            return null
        }

        /**
         * A conversation row of [space] and the messages of it after [after] that [carries]; a
         * tombstone when archived, nothing when the conversation is another account's. The message
         * the page filled up at, or null when all went.
         */
        private suspend fun conversation(id: String, row: Map<String, AttributeValue>, space: Space, after: String?, carries: (Message) -> Boolean): String? {
            row[ARCHIVED_AT_KEY]?.s()?.let { tombstones += tombstone(CONVERSATIONS, id, it, space); return null }
            if (this@BuildSyncService.conversations.isAnotherAccounts(customerId, id)) return null
            conversations += buildJsonObject {
                put("id", id)
                put("space", space.wire)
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
                put("space", space.wire)
                put("pinnedAt", row[PINNED_AT_KEY]?.s())
                put("updatedAt", row[PIN_UPDATED_AT_KEY]?.s() ?: row[PINNED_AT_KEY]?.s() ?: row["createdAt"]?.s())
            }
            val rowBytes = HeapWeight.ofRow(row)
            gathering.take(rowBytes)
            // The Build feed passes a number once: a message a lagging replica left out would never come. A Chat pull looks back an hour.
            val page = this@BuildSyncService.conversations.getMessagesPage(id, after, heapLeft, readLeft, gathering::take, consistent = space == Space.BUILD) { message ->
                if (carries(message)) (message.sequence ?: 0) to messageJson(message, space, customerId) else null
            }
            heapLeft -= page.heapBytes + rowBytes
            readLeft -= page.readBytes
            page.messages.sortedBy { (sequence, _) -> sequence }.forEach { (_, json) -> messages += json }
            return page.next
        }

        /** A project row of [space]; a tombstone when deleted. A chat row's clock is its sync clock, when a push set one. */
        suspend fun project(row: Map<String, AttributeValue>, space: Space) {
            val id = row[PROJECT_ID_KEY]?.s() ?: return
            row[DELETED_AT_KEY]?.s()?.let { tombstones.put(tombstone(PROJECTS, id, it, space)); return }
            projects.put(buildJsonObject {
                put("id", id)
                put("space", space.wire)
                put("name", row[PROJECT_NAME_KEY]?.s())
                put("createdAt", row["createdAt"]?.s())
                put("updatedAt", (if (space == Space.CHAT) row[SYNC_UPDATED_AT_KEY]?.s() else null) ?: row["updatedAt"]?.s())
            })
        }

        /** The live Code agent of [row], with its spec. */
        suspend fun agent(row: Map<String, AttributeValue>) {
            val id = row[GRAPH_ID_KEY]?.s() ?: return
            val spec = specOf(customerId, id, gathering) ?: return
            agents.put(buildJsonObject {
                put("id", id)
                put("clientId", row[GRAPH_SYNC_CLIENT_ID_KEY]?.s())
                put("updatedAt", row[SYNC_UPDATED_AT_KEY]?.s() ?: row["updatedAt"]?.s() ?: row["createdAt"]?.s())
                put("spec", spec)
            })
        }

        /** The agent of [row] was deleted, or is no Code agent any more. */
        suspend fun agentGone(row: Map<String, AttributeValue>) {
            val id = row[GRAPH_ID_KEY]?.s() ?: return
            tombstones.put(tombstone(AGENTS, id, row[DELETED_AT_KEY]?.s() ?: row["updatedAt"]?.s() ?: clock().toString()))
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
            put(PARTS, JsonArray(parts.values.toList()))
            put(INSTRUCTIONS, JsonArray(instructions.values.toList()))
            if (includeMemoryOps) put(MEMORY_OPS, JsonArray(memoryOps))
            settings?.let { put("settings", it) }
        }
    }

    private fun tombstone(table: String, id: String, deletedAt: String, space: Space? = null) = buildJsonObject {
        put("table", table)
        put("id", id)
        space?.let { put("space", it.wire) }
        put("deletedAt", deletedAt)
    }

    /**
     * [message] as [viewer]'s Mac gets it: whole when [viewer] wrote it, else
     * as the shared view shows it (no attachment keys, tool calls or results,
     * tokens, costs or instruction, the activity log memory-redacted), as for
     * the copies in a fork of someone else's conversation.
     */
    private fun messageJson(message: Message, space: Space, viewer: String): JsonObject = buildJsonObject {
        val own = message.customerId == viewer
        put("id", message.messageId)
        put("conversationId", message.conversationId)
        put("space", space.wire)
        put("role", message.role)
        put("text", message.text)
        put("previousMessageId", message.previousMessageId?.takeIf { it.isNotBlank() })
        put("sequence", message.sequence)
        put("createdAt", message.createdAt)
        put("aiConfig", buildJsonArray {
            message.aiConfig.forEach { add(buildJsonObject { put("aiVendor", it.aiVendor.name); put("model", it.model) }) }
        })
        if (message.attachments.isNotEmpty()) put("attachments", buildJsonArray {
            (if (own) message.attachments else SharedMessageView.withoutKeys(message.attachments)).forEach { ref ->
                add(buildJsonObject {
                    put("attachmentId", ref.attachmentId); put("s3Key", ref.s3Key); put("mediaType", ref.mediaType); put("filename", ref.filename)
                })
            }
        })
        message.activityJson?.let { raw ->
            val activity = if (own) StoredTextScrub.json(raw, StoredTextScrub::activity) else SharedMessageView.activityJson(raw)
            activity?.let { put("activityJson", it) }
        }
        message.stopReason?.let { put("stopReason", it) }
        message.errorJson?.let { raw ->
            val error = if (own) StoredTextScrub.json(raw, StoredTextScrub::error) else SharedMessageView.errorJson(raw)
            error?.let { put("errorJson", it) }
        }
        message.forkedFromMessageId?.let { put("forkedFromMessageId", it) }
        if (own) {
            message.toolCallsJson?.let { put("toolCallsJson", it) }
            message.toolResultsJson?.let { put("toolResultsJson", it) }
            message.inputTokens?.let { put("inputTokens", it) }
            message.outputTokens?.let { put("outputTokens", it) }
            message.totalTokens?.let { put("totalTokens", it) }
            message.costUsd?.let { put("costUsd", it) }
            message.instructionId?.let { put("instructionId", it) }
            message.instructionVersion?.let { put("instructionVersion", it) }
        }
    }

    private fun Map<String, AttributeValue>.seq(): Long? = this[SYNC_SEQ_KEY]?.n()?.toLongOrNull()
    private fun Map<String, AttributeValue>.time(key: String): Instant? = this[key]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() }
    /** When a message row was written: its updatedAt, or its createdAt on a row from before updatedAt was stamped. */
    private fun Message.time(): Instant? = (updatedAt ?: createdAt)?.let { runCatching { Instant.parse(it) }.getOrNull() }
    /** A listing's key as the cursor carries it. */
    private fun Map<String, AttributeValue>.encoded(): Map<String, String> = mapValues { it.value.s() ?: it.value.n() ?: "" }
    private fun av(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    /** [key] of a pushed coding job's record. */
    private fun JsonObject.job(key: String): String? = (this["record"] as? JsonObject)?.string(key)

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
        const val PARTS = "parts"
        const val INSTRUCTIONS = "instructions"
        const val CONNECTORS = "connectors"
        const val LOCAL_MCP_SERVERS = "localMcpServers"
        const val CODING_PREFERENCES = "codingPreferences"
        const val MAC_KEYS = "macKeys"
        const val MEMORY_OPS = MemorySyncService.TABLE
        const val USAGE = "usage"
        val TABLES = listOf(
            PARTS, INSTRUCTIONS, AGENTS, CONVERSATIONS, MESSAGES, PROJECTS, PINS, TOMBSTONES, JOBS,
            CONNECTORS, LOCAL_MCP_SERVERS, CODING_PREFERENCES, MAC_KEYS, MEMORY_OPS, USAGE,
        )
        /** A pushed usage row's rollup key: `<YYYY-MM-DD>#<category>#<vendor>#<dim3>`. */
        private val USAGE_DATE = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}#[a-z_]+#[^#]{1,64}#[^#]{1,128}")
        private val COUNTER_NAME = Regex("[A-Za-z][A-Za-z0-9_.]{0,63}")
        private const val MAX_USAGE_COUNTERS = 50
        private val MAX_USAGE_COUNT = BigDecimal("1E15")
        private const val USAGE_DECIMALS = 15
        private const val COMMIT_ATTEMPTS = 3
        /** The rollup row's own attributes, which no counter may be named after. */
        private val RESERVED_USAGE_KEYS = setOf(CUSTOMER_ID_KEY, "usageDate", "category", "vendor", "dim3")
        /** The tables the pull answers as the settings snapshot; their tombstones name their own ids. */
        private val SETTINGS_TABLES = setOf(CONNECTORS, LOCAL_MCP_SERVERS, CODING_PREFERENCES)
        private const val MCP = "mcp"
        private const val OPENAPI = "openapi"
        private const val MAX_SETTING_ID_LENGTH = 128
        /** A Mac's name as the person sees it: its host name. */
        private const val MAX_DEVICE_NAME_LENGTH = 128

        /** How far ahead of the server's clock a row's time may be before it is clamped. */
        val CLOCK_TOLERANCE: Duration = Duration.ofMinutes(5)
        /**
         * How far behind a pull's time the Chat watermark stays: what a writer's clock may lag the
         * server's, plus the listing index catching up, with the rows in the window read again.
         */
        val CHAT_WATERMARK_LAG: Duration = Duration.ofSeconds(30)
        /** How far before the watermark a changed Chat conversation's messages are read: the longest turn between its prompt and its reply. */
        val CHAT_MESSAGE_GRACE: Duration = Duration.ofHours(1)
        private val INDEX_BOUND: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
        /** The cursor's own fields; the rest is a listing's key. */
        private const val PHASE = "phase"
        private const val SEQ = "seq"
        private const val FLOOR = "floor"
        private const val BACK = "back"
        private const val FEED_AT_CONVERSATION = "feedAtConversation"
        private const val FEED_AT_MESSAGE = "feedAtMessage"
        private const val FEED_AT_VERSION = "feedAtVersion"
        private const val CHAT_SINCE = "chatSince"
        private const val AT_CONVERSATION = "atConversation"
        private const val AT_MESSAGE = "atMessage"
        private const val AT_VERSION = "atVersion"
        private const val CHAT_PROJECTS_AT = "chatProjectsAt"
        private const val CHAT_HISTORY_TO = "chatHistoryTo"
        private const val MEMORIES = "mem"
        private const val MEMORIES_AT = "memAt"
        private const val ITEMS = "items"
        private const val ITEMS_DONE = "DONE"
        private val CURSOR_FIELDS = setOf(
            PHASE, SEQ, FLOOR, BACK, FEED_AT_CONVERSATION, FEED_AT_MESSAGE, CHAT_SINCE, AT_CONVERSATION, AT_MESSAGE, MEMORIES, MEMORIES_AT, ITEMS,
            FEED_AT_VERSION, AT_VERSION, CHAT_PROJECTS_AT, CHAT_HISTORY_TO,
        )
        /** A [Feed.floor] below every message: a conversation comes whole. */
        private const val WHOLE_CONVERSATIONS = -2L
        /** The fields of a place in the Build and the Chat listing. */
        private val BUILD_LISTING = setOf(BUILD_CUSTOMER_ID_KEY, "updatedAt", CUSTOMER_ID_KEY, CONVERSATION_ID_KEY)
        private val CHAT_LISTING = setOf(CUSTOMER_ID_KEY, "updatedAt", CONVERSATION_ID_KEY)
        /** The times that can be reckoned with and compared as text: up to the year 9999. */
        private val TIMES = 0..253_402_300_799L
        /** Longer than any id made here; a cursor comes back from a client. */
        private const val MAX_ID_CHARS = 128
        /** The agents whose steps' types one read finds. */
        private const val AGENTS_AT_ONCE = 50
        private const val HISTORY = "history"
        private const val CHAT = "chat"
        private const val CHANGES = "changes"
        /** The client a Mac-written row records when it names none. */
        const val MAC_CLIENT = "MAC_APP"
        /** An agent the Mac app ships, named as is. */
        const val BUNDLED_AGENT_PREFIX = "bundled:"
        const val MAX_TITLE_LENGTH = 200
        /** A Mac-run job's events in one push, and the longest event: the runner's own limits. */
        const val MAX_EVENTS_PER_JOB = 500
        const val MAX_EVENT_CHARS = 300_000

        /** A client-made id: the Mac names its rows with v4, and the id-mapped kinds tell a client id from a server one by it. */
        private val UUID_V4 = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}")
        /**
         * Any RFC 4122 UUID, for messages alone: the engine names a turn's messages by content (`turn_semantics/ids.py`,
         * version 3), as the Kotlin turn path always did (MessageIds), so a message id and its parent are not v4.
         */
        private val UUID = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}")
        /** A project the server made (generateProjectId), which a Mac may rename or delete. */
        private val SERVER_PROJECT_ID = Regex("PRJ[0-9A-F]{12}")
        /** A part or an instruction the server made, which the Mac names once the push that made it answered. */
        private val SERVER_PART_ID = Regex("PRT-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
        private val SERVER_INSTRUCTION_ID = Regex("INS-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
        private val SERVER_ITEM_ID = Regex("${SERVER_PROJECT_ID.pattern}|${SERVER_PART_ID.pattern}|${SERVER_INSTRUCTION_ID.pattern}")
        private val JOB_ID = Regex("[A-Za-z0-9_-]{1,128}")
        private val cursorSerializer = MapSerializer(String.serializer(), String.serializer())
        private val settingsJson = Json { ignoreUnknownKeys = true }
        private val mcpToolsSerializer = ListSerializer(McpConnectorTool.serializer())
        private val operationsSerializer = ListSerializer(ConnectorOperation.serializer())
        private val localToolsSerializer = ListSerializer(LocalMcpTool.serializer())
        private val serverRefsSerializer = ListSerializer(McpServerRef.serializer())
    }
}

/**
 * What a refused agent's sync reply says: a coded failure's own text (the server wrote it), never
 * an uncoded exception's message, which can quote the spec (a parser's) or name server classes.
 */
internal fun rejectionDetail(e: Throwable): String =
    if (e is com.genflowly.messages.HasServerMessage) e.serverMessage.text(e.params) else "it is not an agent this server can read"

private val SERVER_MESSAGES_BY_CODE by lazy { com.genflowly.messages.ALL_SERVER_MESSAGES.associateBy { it.name } }

/** A spec issue in the sync reply: its code's own text with its params, a fixed one when it has no code. */
internal fun issueText(issue: com.genflowly.models.api.ValidationIssue): String =
    issue.code?.let { SERVER_MESSAGES_BY_CODE[it] }?.text(issue.params.orEmpty()) ?: "it is not an agent this server can read"
