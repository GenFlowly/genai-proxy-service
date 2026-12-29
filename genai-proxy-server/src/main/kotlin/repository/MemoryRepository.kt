package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.MEMORY_CHANGE_PREFIX
import com.genflowly.DynamoDBConstants.MEMORY_CONV_META_PREFIX
import com.genflowly.DynamoDBConstants.MEMORY_ID_KEY
import com.genflowly.DynamoDBConstants.MEMORY_ITEM_PREFIX
import com.genflowly.DynamoDBConstants.MEMORY_PROFILE_PLACEMENT
import com.genflowly.DynamoDBConstants.MEMORY_USAGE_PREFIX
import com.genflowly.models.api.CustomerMemory
import com.genflowly.models.api.MemoryChange
import com.genflowly.models.api.MemoryChangeType
import com.genflowly.models.api.MemoryKind
import com.genflowly.models.api.MemoryPlacement
import com.genflowly.models.api.MemoryRun
import com.genflowly.models.api.MemoryRunOperation
import com.genflowly.models.api.MemorySourceType
import com.genflowly.models.api.MemoryUsage
import com.genflowly.models.api.effectivePlacements
import com.genflowly.models.VersionedType
import java.time.Instant
import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/** What caused a change, as recorded on its change-log row. */
data class MemoryChangeCause(
    val type: MemoryChangeType,
    val sourceType: MemorySourceType? = null,
    val conversationId: String? = null,
    val messageId: String? = null,
    val noteKey: String? = null,
    val reason: String? = null,
    /** The extraction run that proposed it, when one is recorded. */
    val runId: String? = null,
)

/**
 * Data access for the CustomerMemory table. Memory items live under the
 * "MEM#" sort-key prefix; per-conversation extraction bookkeeping lives under
 * "META#CONV#" and is invisible to listings (key-condition prefix, not a
 * filter, so listing cost stays proportional to real memories).
 *
 * Every change to a memory is one transaction: the memory row and its next
 * version in the versioning system (see [MemoryHistory]) written together,
 * conditioned on the version it was read at, so a change based on a stale
 * read is refused instead of overwriting a newer one. With an operation log
 * ([ops]) the transaction also writes the change as a sync operation
 * ([MemoryOp]), numbered for the Macs' pull; a Mac's own operation keeps its
 * id ([opId]) and its time ([at]), so a repeated push finds it taken.
 */
class MemoryRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    private val versions: EntityVersionRepository,
    private val ops: MemoryOpLog? = null,
) {

    /** Creates a memory as version 1, with the change-log entry that says why; [memoryId] when a Mac named it. */
    suspend fun createMemory(
        customerId: String,
        text: String,
        placements: List<MemoryPlacement>,
        category: String?,
        sourceType: MemorySourceType,
        sourceId: String?,
        cause: MemoryChangeCause,
        memoryId: String? = null,
        at: String? = null,
        opId: String? = null,
    ): CustomerMemory = withContext(Dispatchers.IO) {
        require(placements.isNotEmpty()) { "A memory must apply somewhere" }
        val now = at ?: Instant.now().toString()
        val ordered = ordered(placements)
        val memory = CustomerMemory(
            memoryId = memoryId ?: "$MEMORY_ITEM_PREFIX${UUID.randomUUID()}",
            text = text,
            kind = ordered.first().kind,
            category = category,
            sourceType = sourceType,
            sourceId = sourceId,
            createdAt = now,
            updatedAt = now,
            placements = ordered,
            version = 1,
            tracked = true,
            versioned = true,
            rev = 1,
        )
        val item = mutableMapOf(
            CUSTOMER_ID_KEY to s(customerId),
            MEMORY_ID_KEY to s(memory.memoryId),
            "text" to s(memory.text),
            "kind" to s(memory.kind.name),
            "sourceType" to s(memory.sourceType.name),
            "createdAt" to s(now),
            "updatedAt" to s(now),
            PLACEMENTS to placementsValue(ordered),
            VERSION to n(1),
            REV to n(1),
            HISTORY to s(HISTORY_IN_VERSIONS),
        )
        memory.category?.let { item["category"] = s(it) }
        memory.sourceId?.let { item["sourceId"] = s(it) }

        val items = listOf(
            TransactWriteItem.builder().put(
                Put.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .item(item)
                    .conditionExpression("attribute_not_exists($MEMORY_ID_KEY)")
                    .build()
            ).build(),
            versions.versionPut(
                VersionedType.MEMORY, memory.memoryId,
                MemoryHistory.row(customerId, 1, MemorySnapshot(text, ordered), cause, now),
            ),
        )
        if (ops == null) {
            dynamoDbClient.transactWriteItems(TransactWriteItemsRequest.builder().transactItems(items).build())
        } else {
            check(ops.record(customerId, MemoryOp.of(opId, MemoryOpKind.CREATE, memory, cause, now), items)) {
                "Memory ${memory.memoryId} of $customerId exists already"
            }
        }
        logger.info { "Created memory ${memory.memoryId} for customer $customerId" }
        memory
    }

    /**
     * Saves [text] as the next version of [memory] (as read). Returns false
     * when the memory is gone or a newer version was saved since it was read.
     */
    suspend fun updateMemoryText(
        customerId: String,
        memory: CustomerMemory,
        text: String,
        cause: MemoryChangeCause,
        at: String? = null,
        opId: String? = null,
    ): Boolean {
        val current = versionedAsRead(customerId, memory) ?: return false
        val snapshot = MemorySnapshot(text, ordered(current.effectivePlacements()))
        return commit(customerId, current, snapshot, cause, "update text of ${memory.memoryId}", at = at, opId = opId)
    }

    /**
     * Sets where [memory] (as read) applies, as its next version, recording
     * the move or copy. Returns false when it is gone or changed since it was
     * read.
     */
    suspend fun setPlacements(
        customerId: String,
        memory: CustomerMemory,
        placements: List<MemoryPlacement>,
        cause: MemoryChangeCause,
        from: List<MemoryPlacement>,
        to: List<MemoryPlacement>,
        at: String? = null,
        opId: String? = null,
    ): Boolean {
        require(placements.isNotEmpty()) { "A memory must apply somewhere" }
        val current = versionedAsRead(customerId, memory) ?: return false
        val snapshot = MemorySnapshot(current.text, ordered(placements))
        return commit(customerId, current, snapshot, cause, "set placements of ${memory.memoryId}", from, to, at, opId)
    }

    /**
     * Records a Mac's operation that a later change had already beaten: its
     * [snapshot] becomes the version after [memory]'s, so the text it set is
     * in the history, and the memory as it stands follows as the version
     * after that, its time untouched, so it still wins. False when the memory
     * is gone or changed since it was read.
     */
    suspend fun recordSuperseded(
        customerId: String,
        memory: CustomerMemory,
        snapshot: MemorySnapshot,
        cause: MemoryChangeCause,
        at: String,
        opId: String,
        from: List<MemoryPlacement>? = null,
        to: List<MemoryPlacement>? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val current = versionedAsRead(customerId, memory) ?: return@withContext false
        val head = versions.getVersion(VersionedType.MEMORY, current.memoryId, current.version)
        val standing = MemorySnapshot.of(current)
        val restored = head?.copy(version = current.version + 2)
            ?: MemoryHistory.row(customerId, current.version + 2, standing, MemoryChangeCause(MemoryChangeType.LEGACY, current.sourceType), current.updatedAt)
        val items = listOf(
            memoryRowUpdate(customerId, current.memoryId, standing, base = current.version, now = current.updatedAt, next = current.version + 2),
            versions.versionPut(VersionedType.MEMORY, current.memoryId, MemoryHistory.row(customerId, current.version + 1, snapshot, cause, at, from, to)),
            versions.versionPut(VersionedType.MEMORY, current.memoryId, restored),
        )
        val recorded = current.copy(text = snapshot.text, placements = snapshot.placements, kind = snapshot.placements.first().kind, version = current.version + 1)
        val op = MemoryOp.of(opId, if (snapshot.text != current.text) MemoryOpKind.SET_TEXT else MemoryOpKind.SET_PLACEMENTS, recorded, cause, at, current.text.takeIf { it != snapshot.text }, from, to)
        ops?.record(customerId, op, items) ?: transact(items, "record a superseded change of ${current.memoryId}")
    }

    /** Commits [snapshot] as the version after [memory]'s, made by [cause] at [at] (now when null). */
    private suspend fun commit(
        customerId: String,
        memory: CustomerMemory,
        snapshot: MemorySnapshot,
        cause: MemoryChangeCause,
        what: String,
        from: List<MemoryPlacement>? = null,
        to: List<MemoryPlacement>? = null,
        at: String? = null,
        opId: String? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val version = memory.version + 1
        val now = at ?: Instant.now().toString()
        val items = listOf(
            memoryRowUpdate(customerId, memory.memoryId, snapshot, base = memory.version, now = now),
            versions.versionPut(
                VersionedType.MEMORY, memory.memoryId,
                MemoryHistory.row(customerId, version, snapshot, cause, now, from, to),
            ),
        )
        if (ops == null) return@withContext transact(items, what)
        val changed = memory.copy(text = snapshot.text, placements = snapshot.placements, kind = snapshot.placements.first().kind, version = version)
        val kind = if (snapshot.text != memory.text) MemoryOpKind.SET_TEXT else MemoryOpKind.SET_PLACEMENTS
        ops.record(customerId, MemoryOp.of(opId, kind, changed, cause, now, memory.text.takeIf { it != snapshot.text }, from, to), items)
    }

    /**
     * The write that makes [snapshot] the memory's version [next], refused
     * unless it is still at [base].
     */
    fun memoryRowUpdate(
        customerId: String,
        memoryId: String,
        snapshot: MemorySnapshot,
        base: Int,
        now: String = Instant.now().toString(),
        next: Int = base + 1,
    ): TransactWriteItem {
        val placements = ordered(snapshot.placements)
        return TransactWriteItem.builder().update(
            Update.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, memoryId))
                .updateExpression(
                    "SET #text = :text, #placements = :p, #kind = :k, #version = :nv, #updatedAt = :now, " +
                        "#rev = if_not_exists(#rev, :zero) + :one"
                )
                .conditionExpression("#version = :base AND #history = :versions")
                .expressionAttributeNames(
                    mapOf(
                        "#text" to "text", "#placements" to PLACEMENTS, "#kind" to "kind", "#version" to VERSION,
                        "#updatedAt" to "updatedAt", "#rev" to REV, "#history" to HISTORY,
                    )
                )
                .expressionAttributeValues(
                    mapOf(
                        ":text" to s(snapshot.text), ":p" to placementsValue(placements), ":k" to s(placements.first().kind.name),
                        ":nv" to n(next), ":base" to n(base), ":now" to s(now), ":zero" to n(0), ":one" to n(1),
                        ":versions" to s(HISTORY_IN_VERSIONS),
                    )
                )
                .build()
        ).build()
    }

    /** Deletes every version and draft of the memory. */
    suspend fun deleteVersions(memoryId: String): Int = versions.deleteItem(VersionedType.MEMORY, memoryId)

    /**
     * Every memory, of every customer, whose history isn't in versions yet:
     * what the one-time move of the old change logs has left to do.
     */
    suspend fun scanUnversioned(): List<Pair<String, CustomerMemory>> = withContext(Dispatchers.IO) {
        dynamoDbClient.scanPaginator(
            software.amazon.awssdk.services.dynamodb.model.ScanRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .filterExpression("begins_with(#id, :prefix) AND attribute_not_exists(#history)")
                .expressionAttributeNames(mapOf("#id" to MEMORY_ID_KEY, "#history" to HISTORY))
                .expressionAttributeValues(mapOf(":prefix" to s(MEMORY_ITEM_PREFIX)))
                .build()
        ).items().mapNotNull { item ->
            val customerId = item[CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null
            itemToMemory(item)?.let { customerId to it }
        }
    }

    /** Every version of the memory, oldest first, with what made it. */
    suspend fun versionsOf(memoryId: String): List<EntityVersionRepository.VersionRow> =
        versions.allVersions(VersionedType.MEMORY, memoryId)

    /**
     * Moves [memory]'s change log into its versions, the first time it is
     * touched: each change becomes a version, numbered in order, and the
     * memory's own number follows; the change-log rows are then deleted.
     * Returns the memory as it is afterwards; null when it is gone.
     */
    suspend fun ensureVersioned(customerId: String, memory: CustomerMemory): CustomerMemory? {
        var read: CustomerMemory = memory
        repeat(MIGRATION_ATTEMPTS) {
            if (read.versioned) return read
            val changes = getChanges(customerId, read.memoryId)
            val rows = MemoryHistory.replay(customerId, read, changes)
            rows.forEach { versions.putVersionIfAbsent(VersionedType.MEMORY, read.memoryId, it) }
            if (markVersioned(customerId, read, rows.size)) {
                deleteChangeLog(customerId, changes)
                logger.info { "Moved ${changes.size} change(s) of ${read.memoryId} into ${rows.size} version(s)" }
                return read.copy(version = rows.size, versioned = true, tracked = true)
            }
            read = getMemory(customerId, read.memoryId) ?: return null
        }
        return read.takeIf { it.versioned }
    }

    /** [memory] with its history in versions ([ensureVersioned]); null when it is gone or changed since it was read. */
    private suspend fun versionedAsRead(customerId: String, memory: CustomerMemory): CustomerMemory? =
        ensureVersioned(customerId, memory)?.takeIf { it.rev == memory.rev }

    /** The condition that the row hasn't changed since [memory] was read; it names #rev and puts its value in [values]. */
    private fun sameRev(memory: CustomerMemory, values: MutableMap<String, AttributeValue>): String =
        if (memory.rev == 0L) "attribute_not_exists(#rev)" else {
            values[":rev"] = n(memory.rev)
            "#rev = :rev"
        }

    /** Points the memory at its versions, unless it changed since [memory] was read. */
    private suspend fun markVersioned(customerId: String, memory: CustomerMemory, version: Int): Boolean =
        withContext(Dispatchers.IO) {
            val values = mutableMapOf(":v" to n(version), ":versions" to s(HISTORY_IN_VERSIONS))
            val revCondition = sameRev(memory, values)
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                        .key(memoryKey(customerId, memory.memoryId))
                        .updateExpression("SET #version = :v, #history = :versions")
                        .conditionExpression("attribute_exists($MEMORY_ID_KEY) AND attribute_not_exists(#history) AND $revCondition")
                        .expressionAttributeNames(mapOf("#version" to VERSION, "#history" to HISTORY, "#rev" to REV))
                        .expressionAttributeValues(values)
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    private suspend fun deleteChangeLog(customerId: String, changes: List<MemoryChange>) = withContext(Dispatchers.IO) {
        changes.forEach { change ->
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .key(memoryKey(customerId, change.changeId))
                    .build()
            )
        }
    }

    /** The memory's old change log, oldest first: read only to move it into versions. */
    suspend fun getChanges(customerId: String, memoryId: String): List<MemoryChange> =
        withContext(Dispatchers.IO) {
            queryPrefix(customerId, "$MEMORY_CHANGE_PREFIX${uuidOf(memoryId)}#").mapNotNull { itemToChange(it) }
        }

    /**
     * One page of the memory's usage log, newest first, and the cursor of the
     * next page (null on the last one).
     */
    suspend fun getUsagePage(
        customerId: String,
        memoryId: String,
        limit: Int,
        cursor: String?,
    ): Pair<List<MemoryUsage>, String?> = withContext(Dispatchers.IO) {
        val prefix = "$MEMORY_USAGE_PREFIX${uuidOf(memoryId)}#"
        val builder = QueryRequest.builder()
            .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
            .keyConditionExpression("$CUSTOMER_ID_KEY = :cid AND begins_with($MEMORY_ID_KEY, :prefix)")
            .expressionAttributeValues(mapOf(":cid" to s(customerId), ":prefix" to s(prefix)))
            .scanIndexForward(false)
            .limit(limit)
        decodeCursor(cursor)?.takeIf { it.startsWith(prefix) }?.let {
            builder.exclusiveStartKey(memoryKey(customerId, it))
        }
        val response = dynamoDbClient.query(builder.build())
        val next = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey()[MEMORY_ID_KEY]?.s() else null
        response.items().mapNotNull { itemToUsage(it) } to next?.let { encodeCursor(it) }
    }

    /**
     * Hard delete — memories are user-visible learned data, kept only while
     * wanted. With an operation log, the DELETE operation ([cause]: the
     * person's unless said otherwise) is the memory's tombstone for the Macs.
     * False when the memory is gone, or changed since it was read as [seen].
     * The job that takes it out of everywhere else ([com.genflowly.service.MemoryCleanup]) is stored
     * in the same transaction: no memory goes without it.
     */
    suspend fun deleteMemory(
        customerId: String,
        memoryId: String,
        cause: MemoryChangeCause = MemoryChangeCause(MemoryChangeType.REMOVED_BY_YOU),
        at: String? = null,
        opId: String? = null,
        seen: CustomerMemory? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val values = mutableMapOf<String, AttributeValue>()
        val condition = "attribute_exists($MEMORY_ID_KEY)" + seen?.let { " AND ${sameRev(it, values)}" }.orEmpty()
        val names = if (seen == null) null else mapOf("#rev" to REV)
        val delete = TransactWriteItem.builder().delete(
            Delete.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, memoryId))
                .conditionExpression(condition)
                .expressionAttributeNames(names)
                .expressionAttributeValues(values.ifEmpty { null })
                .build()
        ).build()
        val now = Instant.now()
        val cleanup = PurgeJobRepository.put(PurgeJob(PurgeJobType.MEMORY, customerId, memoryId, now), dueAt = now)
        val deleted = if (ops == null) transact(listOf(delete, cleanup), "delete $memoryId") else {
            val memory = getMemory(customerId, memoryId) ?: return@withContext false
            val gone = memory.copy(version = memory.version + 1)
            ops.record(customerId, MemoryOp.of(opId, MemoryOpKind.DELETE, gone, cause, at ?: now.toString()), listOf(delete, cleanup))
        }
        if (deleted) logger.info { "Deleted memory $memoryId for customer $customerId" }
        deleted
    }

    suspend fun getMemory(customerId: String, memoryId: String): CustomerMemory? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, memoryId))
                .build()
        )
        if (response.hasItem() && response.item().isNotEmpty()) itemToMemory(response.item()) else null
    }

    /** Whether the memory is there now, whatever was read before. */
    suspend fun exists(customerId: String, memoryId: String): Boolean = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, memoryId))
                .projectionExpression(MEMORY_ID_KEY)
                .consistentRead(true)
                .build()
        ).item().orEmpty().isNotEmpty()
    }

    /**
     * The customer's memories in id order after [after] (null: from the first), a Query page (at most
     * 1 MB) at a time. Nothing limits how many a customer has, so a reader that keeps them all counts them.
     */
    fun memories(customerId: String, after: String? = null): Flow<CustomerMemory> {
        val request = QueryRequest.builder()
            .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
            .keyConditionExpression("$CUSTOMER_ID_KEY = :cid AND begins_with($MEMORY_ID_KEY, :prefix)")
            .expressionAttributeValues(mapOf(":cid" to s(customerId), ":prefix" to s(MEMORY_ITEM_PREFIX)))
        after?.let { request.exclusiveStartKey(memoryKey(customerId, it)) }
        return dynamoDbClient.queryPages(request.build()).transform { page -> page.items().forEach { item -> itemToMemory(item)?.let { emit(it) } } }
    }

    /**
     * The conversation's extraction mark. [processed] is the message count at
     * the last claim; [claimedFrom]/[claimedAt] are present only while a claim
     * is UNFINALIZED (an extraction is running — or died mid-run): claimedFrom
     * is the pre-claim count (-1 = the conversation had never been processed),
     * letting the reconciler roll a stale claim back after a crash.
     */
    data class ExtractionMark(
        val processed: Int?,
        val claimedFrom: Int?,
        val claimedAt: Instant?,
    )

    suspend fun getExtractionMark(
        customerId: String,
        conversationId: String
    ): ExtractionMark? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, "$MEMORY_CONV_META_PREFIX$conversationId"))
                .build()
        )
        val item = response.item()
        if (item.isNullOrEmpty()) return@withContext null
        ExtractionMark(
            processed = item["processedMessageCount"]?.n()?.toIntOrNull(),
            claimedFrom = item["claimedFrom"]?.n()?.toIntOrNull(),
            claimedAt = item["claimedAt"]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() },
        )
    }

    /**
     * Atomically CLAIM the extraction window [fromCount → toCount]: succeeds
     * only when the mark still reads [fromCount] (null = never processed), so
     * exactly one of several concurrent triggers (parallel vendors, reconciler
     * racing a live run) extracts a given window. Returns false when the claim
     * was lost. The claim records claimedFrom/claimedAt until
     * [finalizeConversationExtraction] (success) or
     * [rollbackConversationExtractionMark] (failure) resolves it — a claim
     * left unfinalized is a crashed run, recoverable by the reconciler.
     */
    suspend fun claimConversationExtraction(
        customerId: String,
        conversationId: String,
        fromCount: Int?,
        toCount: Int
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            val values = mutableMapOf(
                ":to" to AttributeValue.builder().n(toCount.toString()).build(),
                ":cf" to AttributeValue.builder().n((fromCount ?: -1).toString()).build(),
                ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
            )
            val condition = if (fromCount == null) {
                "attribute_not_exists(processedMessageCount)"
            } else {
                values[":from"] = AttributeValue.builder().n(fromCount.toString()).build()
                "processedMessageCount = :from"
            }
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .key(memoryKey(customerId, "$MEMORY_CONV_META_PREFIX$conversationId"))
                    .updateExpression(
                        "SET processedMessageCount = :to, claimedFrom = :cf, claimedAt = :now, updatedAt = :now"
                    )
                    .conditionExpression(condition)
                    .expressionAttributeValues(values)
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /** Settle a successful run's claim: the mark keeps [toCount], the claim markers go. */
    suspend fun finalizeConversationExtraction(
        customerId: String,
        conversationId: String,
        toCount: Int
    ) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .key(memoryKey(customerId, "$MEMORY_CONV_META_PREFIX$conversationId"))
                    .updateExpression("REMOVE claimedFrom, claimedAt SET updatedAt = :now")
                    .conditionExpression("processedMessageCount = :to")
                    .expressionAttributeValues(
                        mapOf(
                            ":to" to AttributeValue.builder().n(toCount.toString()).build(),
                            ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
                        )
                    )
                    .build()
            )
        } catch (e: ConditionalCheckFailedException) {
            // Mark moved since our claim — the newer claim owns the markers.
        }
    }

    /**
     * Release a claimed window after a failed run — but only OUR claim: the
     * mark is restored to [fromCount] solely while it still reads [toCount],
     * so a later successful claim is never clobbered. fromCount == null (the
     * conversation had never been processed) removes the mark item entirely.
     */
    suspend fun rollbackConversationExtractionMark(
        customerId: String,
        conversationId: String,
        fromCount: Int?,
        toCount: Int
    ) = withContext(Dispatchers.IO) {
        val key = memoryKey(customerId, "$MEMORY_CONV_META_PREFIX$conversationId")
        val toValue = AttributeValue.builder().n(toCount.toString()).build()
        try {
            if (fromCount == null) {
                dynamoDbClient.deleteItem(
                    DeleteItemRequest.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                        .key(key)
                        .conditionExpression("processedMessageCount = :to")
                        .expressionAttributeValues(mapOf(":to" to toValue))
                        .build()
                )
            } else {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                        .key(key)
                        .updateExpression(
                            "SET processedMessageCount = :from, updatedAt = :now REMOVE claimedFrom, claimedAt"
                        )
                        .conditionExpression("processedMessageCount = :to")
                        .expressionAttributeValues(
                            mapOf(
                                ":from" to AttributeValue.builder().n(fromCount.toString()).build(),
                                ":to" to toValue,
                                ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
                            )
                        )
                        .build()
                )
            }
            logger.info { "Rolled extraction mark for $conversationId back to $fromCount (window $toCount released)" }
        } catch (e: ConditionalCheckFailedException) {
            // Someone else advanced the mark since our claim — theirs wins.
        }
    }

    // ── Pending-extraction work queue ────────────────────────────────────────
    //
    // One "META#PENDING#<conversationId>" row per conversation with extraction
    // work outstanding, written BEFORE the in-process run starts and deleted on
    // every terminal outcome — so a crash/restart (or a retryable failure)
    // leaves a due row behind for the reconciler instead of silently losing
    // the work. The sparse GSI (pendingShard const / dueAt) is the queue view.

    data class PendingExtraction(
        val customerId: String,
        val conversationId: String,
        val dueAt: String,
        val attempts: Int,
        val responseMessageId: String?,
        /** The user message the pending turn started from; null on rows written before turns were tracked. */
        val turnMessageId: String? = null,
        /** How many responses the client said the turn has; null when it didn't say. */
        val expectedResponses: Int? = null,
        /** The turn's responses that have finished so far. */
        val responseMessageIds: List<String> = emptyList(),
    )

    /**
     * Upsert the pending row with a new due time. `attempts` survives the
     * upsert (a retry reschedule must not reset the give-up counter).
     */
    suspend fun putPendingExtraction(
        customerId: String,
        conversationId: String,
        dueAt: Instant,
        responseMessageId: String?
    ) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, "${DynamoDBConstants.MEMORY_PENDING_PREFIX}$conversationId"))
                .updateExpression(
                    "SET ${DynamoDBConstants.MEMORY_PENDING_SHARD_KEY} = :shard, " +
                            "${DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY} = :due, " +
                            "responseMessageId = :rmid, updatedAt = :now, " +
                            "attempts = if_not_exists(attempts, :zero)"
                )
                .expressionAttributeValues(
                    mapOf(
                        ":shard" to AttributeValue.builder().s(DynamoDBConstants.MEMORY_PENDING_SHARD_VALUE).build(),
                        ":due" to AttributeValue.builder().s(dueAt.toString()).build(),
                        ":rmid" to AttributeValue.builder().s(responseMessageId ?: "").build(),
                        ":now" to AttributeValue.builder().s(Instant.now().toString()).build(),
                        ":zero" to AttributeValue.builder().n("0").build()
                    )
                )
                .build()
        )
    }

    suspend fun deletePendingExtraction(customerId: String, conversationId: String) =
        withContext(Dispatchers.IO) {
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .key(memoryKey(customerId, "${DynamoDBConstants.MEMORY_PENDING_PREFIX}$conversationId"))
                    .build()
            )
        }

    /**
     * Bump the attempt counter and push dueAt out by [retryDelaySeconds] (so a
     * crashed attempt re-dispatches later instead of hot-looping). Returns the
     * new attempt count, or null when the row no longer exists (a concurrent
     * run completed and deleted it).
     */
    suspend fun startPendingAttempt(
        customerId: String,
        conversationId: String,
        retryDelaySeconds: Long
    ): Int? = withContext(Dispatchers.IO) {
        try {
            val response = dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .key(memoryKey(customerId, "${DynamoDBConstants.MEMORY_PENDING_PREFIX}$conversationId"))
                    .updateExpression(
                        "SET attempts = if_not_exists(attempts, :zero) + :one, " +
                                "${DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY} = :due, updatedAt = :now"
                    )
                    .conditionExpression("attribute_exists($MEMORY_ID_KEY)")
                    .expressionAttributeValues(
                        mapOf(
                            ":zero" to AttributeValue.builder().n("0").build(),
                            ":one" to AttributeValue.builder().n("1").build(),
                            ":due" to AttributeValue.builder()
                                .s(Instant.now().plusSeconds(retryDelaySeconds).toString()).build(),
                            ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
                        )
                    )
                    .returnValues(software.amazon.awssdk.services.dynamodb.model.ReturnValue.UPDATED_NEW)
                    .build()
            )
            response.attributes()?.get("attempts")?.n()?.toIntOrNull()
        } catch (e: ConditionalCheckFailedException) {
            null
        }
    }

    /** Pending rows due at or before [now], oldest first, across ALL customers. */
    suspend fun duePendingExtractions(now: Instant, limit: Int): List<PendingExtraction> =
        withContext(Dispatchers.IO) {
            val response = dynamoDbClient.query(
                QueryRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .indexName(DynamoDBConstants.MEMORY_PENDING_INDEX)
                    .keyConditionExpression(
                        "${DynamoDBConstants.MEMORY_PENDING_SHARD_KEY} = :shard AND " +
                                "${DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY} <= :now"
                    )
                    .expressionAttributeValues(
                        mapOf(
                            ":shard" to AttributeValue.builder().s(DynamoDBConstants.MEMORY_PENDING_SHARD_VALUE).build(),
                            ":now" to AttributeValue.builder().s(now.toString()).build()
                        )
                    )
                    .limit(limit)
                    .build()
            )
            response.items().mapNotNull { item ->
                val memoryId = item[MEMORY_ID_KEY]?.s() ?: return@mapNotNull null
                PendingExtraction(
                    customerId = item[CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null,
                    conversationId = memoryId.removePrefix(DynamoDBConstants.MEMORY_PENDING_PREFIX),
                    dueAt = item[DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY]?.s() ?: "",
                    attempts = item["attempts"]?.n()?.toIntOrNull() ?: 0,
                    responseMessageId = item["responseMessageId"]?.s()?.takeIf { it.isNotBlank() },
                    turnMessageId = item["turnMessageId"]?.s()?.takeIf { it.isNotBlank() },
                    expectedResponses = item["expectedResponses"]?.n()?.toIntOrNull(),
                    responseMessageIds = item["responseMessageIds"]?.ss().orEmpty().sorted(),
                )
            }
        }

    /**
     * Records one finished response of a turn on the conversation's pending
     * row and returns the row as it now stands. The row belongs to ONE turn:
     * a response of a newer turn replaces it (its attempts start over), a
     * response of the same turn joins the set. [dueAt] is the reconciler's
     * backstop for this response's run.
     */
    suspend fun recordTurnResponse(
        customerId: String,
        conversationId: String,
        turnMessageId: String,
        responseMessageId: String,
        expectedResponses: Int?,
        dueAt: Instant,
    ): PendingExtraction = withContext(Dispatchers.IO) {
        val key = memoryKey(customerId, "${DynamoDBConstants.MEMORY_PENDING_PREFIX}$conversationId")
        val now = Instant.now().toString()
        val common = mutableMapOf(
            ":shard" to AttributeValue.builder().s(DynamoDBConstants.MEMORY_PENDING_SHARD_VALUE).build(),
            ":due" to AttributeValue.builder().s(dueAt.toString()).build(),
            ":turn" to AttributeValue.builder().s(turnMessageId).build(),
            ":rmid" to AttributeValue.builder().s(responseMessageId).build(),
            ":ids" to AttributeValue.builder().ss(responseMessageId).build(),
            ":now" to AttributeValue.builder().s(now).build(),
            ":zero" to AttributeValue.builder().n("0").build(),
        )
        val expectedSet = if (expectedResponses != null) {
            common[":exp"] = AttributeValue.builder().n(expectedResponses.toString()).build()
            ", expectedResponses = :exp"
        } else ""
        val joined = try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                    .key(key)
                    .updateExpression(
                        "SET ${DynamoDBConstants.MEMORY_PENDING_SHARD_KEY} = :shard, " +
                                "${DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY} = :due, turnMessageId = :turn, " +
                                "responseMessageId = :rmid, updatedAt = :now, attempts = if_not_exists(attempts, :zero)" +
                                "$expectedSet ADD responseMessageIds :ids"
                    )
                    .conditionExpression("attribute_not_exists(turnMessageId) OR turnMessageId = :turn")
                    .expressionAttributeValues(common)
                    .returnValues(software.amazon.awssdk.services.dynamodb.model.ReturnValue.ALL_NEW)
                    .build()
            ).attributes()
        } catch (e: ConditionalCheckFailedException) {
            null
        }
        val attrs = joined ?: dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(key)
                .updateExpression(
                    "SET ${DynamoDBConstants.MEMORY_PENDING_SHARD_KEY} = :shard, " +
                            "${DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY} = :due, turnMessageId = :turn, " +
                            "responseMessageId = :rmid, updatedAt = :now, attempts = :zero, " +
                            "responseMessageIds = :ids$expectedSet" +
                            (if (expectedResponses == null) " REMOVE expectedResponses" else "")
                )
                .expressionAttributeValues(common)
                .returnValues(software.amazon.awssdk.services.dynamodb.model.ReturnValue.ALL_NEW)
                .build()
        ).attributes()
        PendingExtraction(
            customerId = customerId,
            conversationId = conversationId,
            dueAt = attrs[DynamoDBConstants.MEMORY_PENDING_DUE_AT_KEY]?.s() ?: dueAt.toString(),
            attempts = attrs["attempts"]?.n()?.toIntOrNull() ?: 0,
            responseMessageId = responseMessageId,
            turnMessageId = turnMessageId,
            expectedResponses = attrs["expectedResponses"]?.n()?.toIntOrNull(),
            responseMessageIds = attrs["responseMessageIds"]?.ss().orEmpty().sorted(),
        )
    }

    /** Stores what one extraction run read, decided and cost. Overwrites nothing: run ids are unique. */
    suspend fun putRun(customerId: String, run: MemoryRun): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.putItem(
            software.amazon.awssdk.services.dynamodb.model.PutItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .item(
                    mapOf(
                        CUSTOMER_ID_KEY to s(customerId),
                        MEMORY_ID_KEY to s("${DynamoDBConstants.MEMORY_RUN_PREFIX}${run.runId}"),
                        "createdAt" to s(run.startedAt),
                        "conversationId" to s(run.conversationId ?: ""),
                        "runJson" to s(runJson.encodeToString(MemoryRun.serializer(), run)),
                    )
                )
                .build()
        )
        Unit
    }

    suspend fun getRun(customerId: String, runId: String): MemoryRun? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .key(memoryKey(customerId, "${DynamoDBConstants.MEMORY_RUN_PREFIX}$runId"))
                .build()
        ).item()
        val raw = item?.get("runJson")?.s() ?: return@withContext null
        runCatching { runJson.decodeFromString(MemoryRun.serializer(), raw) }.getOrNull()
    }

    /**
     * Stores the operations [change] makes of the run's, if they differ. A run that is gone isn't written
     * again, and what another writer changed meanwhile is read again, so neither undoes the other.
     */
    suspend fun changeRunOperations(
        customerId: String,
        runId: String,
        change: (List<MemoryRunOperation>) -> List<MemoryRunOperation>,
    ): Unit = withContext(Dispatchers.IO) {
        val key = memoryKey(customerId, "${DynamoDBConstants.MEMORY_RUN_PREFIX}$runId")
        repeat(RUN_ATTEMPTS) {
            val raw = dynamoDbClient.getItem(
                GetItemRequest.builder().tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE).key(key).consistentRead(true).build()
            ).item()?.get("runJson")?.s() ?: return@withContext
            val run = runCatching { runJson.decodeFromString(MemoryRun.serializer(), raw) }.getOrNull() ?: return@withContext
            val changed = change(run.operations)
            if (changed == run.operations) return@withContext
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                        .key(key)
                        .updateExpression("SET runJson = :run")
                        .conditionExpression("runJson = :read")
                        .expressionAttributeValues(
                            mapOf(":run" to s(runJson.encodeToString(MemoryRun.serializer(), run.copy(operations = changed))), ":read" to s(raw))
                        )
                        .build()
                )
                return@withContext
            } catch (e: ConditionalCheckFailedException) {
                logger.info { "Run $runId changed while it was read; reading it again" }
            }
        }
        error("Run $runId kept changing")
    }

    private fun memoryKey(customerId: String, memoryId: String) = mapOf(
        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
        MEMORY_ID_KEY to AttributeValue.builder().s(memoryId).build()
    )

    /** Runs the transaction; false when one of its conditions failed. */
    private fun transact(items: List<TransactWriteItem>, what: String): Boolean = try {
        dynamoDbClient.transactWriteItems(TransactWriteItemsRequest.builder().transactItems(items).build())
        true
    } catch (e: TransactionCanceledException) {
        if (e.cancellationReasons().any { it.code() == "ConditionalCheckFailed" }) {
            logger.info { "Refused to $what: changed or deleted since it was read" }
            false
        } else {
            throw e
        }
    }

    private fun queryPrefix(customerId: String, prefix: String): List<Map<String, AttributeValue>> =
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_MEMORY_TABLE)
                .keyConditionExpression("$CUSTOMER_ID_KEY = :cid AND begins_with($MEMORY_ID_KEY, :prefix)")
                .expressionAttributeValues(mapOf(":cid" to s(customerId), ":prefix" to s(prefix)))
                .build()
        ).items().toList()

    private fun itemToMemory(item: Map<String, AttributeValue>): CustomerMemory? {
        val memoryId = item[MEMORY_ID_KEY]?.s() ?: return null
        val text = item["text"]?.s() ?: return null
        val kind = item["kind"]?.s()?.let { runCatching { MemoryKind.valueOf(it) }.getOrNull() }
            ?: MemoryKind.EPISODIC
        val placements = item[PLACEMENTS]?.m()?.let { parsePlacements(it) }.orEmpty()
            .ifEmpty { listOf(MemoryPlacement(projectId = null, kind = kind)) }
        return CustomerMemory(
            memoryId = memoryId,
            text = text,
            kind = placements.first().kind,
            category = item["category"]?.s(),
            sourceType = item["sourceType"]?.s()
                ?.let { runCatching { MemorySourceType.valueOf(it) }.getOrNull() }
                ?: MemorySourceType.CONVERSATION,
            sourceId = item["sourceId"]?.s(),
            createdAt = item["createdAt"]?.s() ?: "",
            updatedAt = item["updatedAt"]?.s() ?: "",
            placements = placements,
            version = item[VERSION]?.n()?.toIntOrNull() ?: 1,
            tracked = item.containsKey(VERSION),
            versioned = item[HISTORY]?.s() == HISTORY_IN_VERSIONS,
            hitCount = item[HIT_COUNT]?.n()?.toLongOrNull() ?: 0,
            lastUsedAt = item[LAST_USED_AT]?.s(),
            rev = item[REV]?.n()?.toLongOrNull() ?: 0,
        )
    }

    private fun itemToChange(item: Map<String, AttributeValue>): MemoryChange? {
        val changeId = item[MEMORY_ID_KEY]?.s() ?: return null
        val type = item[CHANGE_TYPE]?.s()?.let { runCatching { MemoryChangeType.valueOf(it) }.getOrNull() }
            ?: return null
        return MemoryChange(
            changeId = changeId,
            type = type,
            createdAt = item["createdAt"]?.s() ?: "",
            version = item[VERSION]?.n()?.toIntOrNull(),
            text = item["text"]?.s(),
            previousText = item["previousText"]?.s(),
            sourceType = item["sourceType"]?.s()?.let { runCatching { MemorySourceType.valueOf(it) }.getOrNull() },
            conversationId = item["conversationId"]?.s(),
            messageId = item["messageId"]?.s(),
            noteKey = item["noteKey"]?.s(),
            reason = item["reason"]?.s(),
            runId = item["runId"]?.s(),
            from = item[FROM_PLACEMENTS]?.m()?.let { parsePlacements(it) },
            to = item[TO_PLACEMENTS]?.m()?.let { parsePlacements(it) },
        )
    }

    private fun itemToUsage(item: Map<String, AttributeValue>): MemoryUsage? {
        val conversationId = item["conversationId"]?.s() ?: return null
        val messageId = item["messageId"]?.s() ?: return null
        return MemoryUsage(
            conversationId = conversationId,
            messageId = messageId,
            usedAt = item[DynamoDBConstants.MEMORY_USED_AT_KEY]?.s() ?: "",
            how = item["how"]?.s() ?: "",
        )
    }

    private fun parsePlacements(map: Map<String, AttributeValue>): List<MemoryPlacement> =
        ordered(
            map.mapNotNull { (key, value) ->
                val kind = value.s()?.let { runCatching { MemoryKind.valueOf(it) }.getOrNull() }
                    ?: return@mapNotNull null
                MemoryPlacement(projectId = key.takeUnless { it == MEMORY_PROFILE_PLACEMENT }, kind = kind)
            }
        )

    private fun placementsValue(placements: List<MemoryPlacement>): AttributeValue =
        AttributeValue.builder().m(
            placements.associate { (it.projectId ?: MEMORY_PROFILE_PLACEMENT) to s(it.kind.name) }
        ).build()

    private val runJson = kotlinx.serialization.json.Json { ignoreUnknownKeys = true; encodeDefaults = true }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    private fun n(value: Number): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    private companion object {
        const val PLACEMENTS = "placements"
        const val VERSION = "version"
        const val REV = "rev"
        const val HIT_COUNT = DynamoDBConstants.MEMORY_HIT_COUNT_KEY
        const val LAST_USED_AT = DynamoDBConstants.MEMORY_LAST_USED_AT_KEY
        const val CHANGE_TYPE = "changeType"
        const val FROM_PLACEMENTS = "fromPlacements"
        const val TO_PLACEMENTS = "toPlacements"
        /** Where the memory's history is kept; set once it is in the versioning system. */
        const val HISTORY = "history"
        const val HISTORY_IN_VERSIONS = "VERSIONS"
        const val MIGRATION_ATTEMPTS = 3
        const val RUN_ATTEMPTS = 5

        fun uuidOf(memoryId: String) = memoryId.removePrefix(MEMORY_ITEM_PREFIX)

        fun ordered(placements: List<MemoryPlacement>): List<MemoryPlacement> = MemoryHistory.ordered(placements)

        fun encodeCursor(sortKey: String): String =
            Base64.getUrlEncoder().withoutPadding().encodeToString(sortKey.toByteArray())

        fun decodeCursor(cursor: String?): String? =
            cursor?.let { runCatching { String(Base64.getUrlDecoder().decode(it)) }.getOrNull() }
    }
}
