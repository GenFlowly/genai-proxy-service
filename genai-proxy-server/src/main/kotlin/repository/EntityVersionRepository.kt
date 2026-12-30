package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.ENTITY_KEY
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_TABLE
import com.genflowly.DynamoDBConstants.ENTITY_VERSIONS_GSI
import com.genflowly.DynamoDBConstants.ENTITY_VERSION_KEY
import com.genflowly.messages.VersionMessage
import com.genflowly.messages.requireInput
import com.genflowly.models.VersionReason
import com.genflowly.models.VersionedType
import com.genflowly.models.api.DraftInfo
import java.time.Instant
import kotlin.random.Random
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteRequest
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/**
 * The versioning system's rows in EntityVersions: every versioned item's
 * frozen versions ("V#<10-digit version>") and each person's draft
 * ("DRAFT#<customerId>"), under the item's key "<TYPE>#<id>". An item's
 * published copy lives in its own table; [com.genflowly.service.VersioningService]
 * writes it in the same transaction as the version.
 */
class EntityVersionRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {

    /** One frozen version. [snapshot] is null when it was listed without it. */
    data class VersionRow(
        val version: Int,
        val ownerId: String,
        val authorId: String,
        val createdAt: String,
        val reason: String,
        val message: String? = null,
        val details: Map<String, String> = emptyMap(),
        val snapshot: String? = null,
        /** When the edit was made, if it was pushed later than that; else it was made at [createdAt]. */
        val editedAt: String? = null,
    )

    /** One person's draft: what they have edited since [baseVersion]. */
    data class DraftRow(
        val authorId: String,
        val baseVersion: Int,
        /** Names this save of the draft: a new one each time ([newRev]), not a count. */
        val rev: Long,
        val updatedAt: String,
        val snapshot: String,
        /** The version Restore put into this draft, if it came from one. */
        val restoredFrom: Int? = null,
    )

    suspend fun getVersion(type: VersionedType, id: String, version: Int): VersionRow? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(ENTITY_VERSIONS_TABLE).key(key(type, id, versionKey(version))).build()
        ).item()?.takeIf { it.isNotEmpty() }?.let(::versionRow)
    }

    suspend fun hasVersion(type: VersionedType, id: String, version: Int): Boolean = withContext(Dispatchers.IO) {
        !dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(ENTITY_VERSIONS_TABLE)
                .key(key(type, id, versionKey(version)))
                .projectionExpression("#k")
                .expressionAttributeNames(mapOf("#k" to ENTITY_KEY))
                .build()
        ).item().isNullOrEmpty()
    }

    /**
     * Versions newest first, without their snapshots: [limit] of them, below
     * [before] when given, fewer only when the item has no more. A Query on the
     * table key (PK entityKey, SK versionKey).
     */
    suspend fun listVersions(type: VersionedType, id: String, before: Int?, limit: Int): List<VersionRow> =
        withContext(Dispatchers.IO) {
            val upper = before?.let { versionKey(it - 1) } ?: "V#9999999999"
            dynamoDbClient.queryFirst(
                QueryRequest.builder()
                    .tableName(ENTITY_VERSIONS_TABLE)
                    .keyConditionExpression("#k = :k AND #v BETWEEN :lo AND :hi")
                    .expressionAttributeNames(
                        mapOf(
                            "#k" to ENTITY_KEY, "#v" to ENTITY_VERSION_KEY, "#c" to CUSTOMER_ID_KEY,
                            "#n" to VERSION, "#a" to AUTHOR_ID, "#t" to CREATED_AT, "#r" to REASON,
                            "#m" to MESSAGE, "#d" to DETAILS,
                        )
                    )
                    .expressionAttributeValues(
                        mapOf(":k" to s(entityKey(type, id)), ":lo" to s(versionKey(0)), ":hi" to s(upper))
                    )
                    .projectionExpression("#k, #v, #c, #n, #a, #t, #r, #m, #d")
                    .scanIndexForward(false)
                    .build(),
                limit
            ).map(::versionRow)
        }

    /**
     * When the edit of the newest version of an item made for no reason in [except] was made, from [version] down, read
     * consistently, [EDIT_PAGE] versions at a time. Null when [version] isn't recorded or there is no such one.
     */
    suspend fun changedAt(type: VersionedType, id: String, version: Int, except: Set<VersionReason>): String? {
        val newestFirst = QueryRequest.builder()
            .tableName(ENTITY_VERSIONS_TABLE)
            .keyConditionExpression("#k = :k AND #v BETWEEN :lo AND :hi")
            .projectionExpression("#n, #t, #r, #e")
            .expressionAttributeNames(mapOf("#k" to ENTITY_KEY, "#v" to ENTITY_VERSION_KEY, "#n" to VERSION, "#t" to CREATED_AT, "#r" to REASON, "#e" to EDITED_AT))
            .expressionAttributeValues(mapOf(":k" to s(entityKey(type, id)), ":lo" to s(versionKey(0)), ":hi" to s(versionKey(version))))
            .scanIndexForward(false)
            .consistentRead(true)
            .limit(EDIT_PAGE)
            .build()
        val skipped = except.mapTo(HashSet()) { it.name }
        var recorded = false
        val found = dynamoDbClient.queryPages(newestFirst)
            .transform { page -> page.items().forEach { emit(versionRow(it)) } }
            .firstOrNull { row ->
                recorded = recorded || row.version == version
                !recorded || row.reason !in skipped
            }
        return found?.let { it.editedAt ?: it.createdAt }?.takeIf { recorded }
    }

    /** Every version of an item with its snapshot, oldest first, read consistently. */
    suspend fun allVersions(type: VersionedType, id: String): List<VersionRow> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(ENTITY_VERSIONS_TABLE)
                .keyConditionExpression("#k = :k AND begins_with(#v, :p)")
                .expressionAttributeNames(mapOf("#k" to ENTITY_KEY, "#v" to ENTITY_VERSION_KEY))
                .expressionAttributeValues(mapOf(":k" to s(entityKey(type, id)), ":p" to s("V#")))
                .consistentRead(true)
                .build()
        ).items().map(::versionRow)
    }

    /** The ids of the [type] items [customerId] keeps a draft of. */
    suspend fun draftIdsOf(customerId: String, type: VersionedType): List<String> = withContext(Dispatchers.IO) {
        val prefix = "${type.name}#"
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(ENTITY_VERSIONS_TABLE)
                .indexName(ENTITY_VERSIONS_GSI)
                .keyConditionExpression("#c = :c AND begins_with(#k, :p)")
                .filterExpression("#v = :d")
                .projectionExpression("#k")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY, "#k" to ENTITY_KEY, "#v" to ENTITY_VERSION_KEY))
                .expressionAttributeValues(mapOf(":c" to s(customerId), ":p" to s(prefix), ":d" to s(draftKey(customerId))))
                .build()
        ).items().mapNotNull { it[ENTITY_KEY]?.s()?.removePrefix(prefix) }.toList()
    }

    /** When and on which version each draft [customerId] keeps of a [type] item stands, by item id, without what it holds. */
    suspend fun draftInfos(type: VersionedType, customerId: String): Map<String, DraftInfo> {
        val ids = draftIdsOf(customerId, type).distinct()
        val prefix = "${type.name}#"
        return withContext(Dispatchers.IO) {
            dynamoDbClient.batchGetWithRetry(
                ENTITY_VERSIONS_TABLE, ids.map { key(type, it, draftKey(customerId)) }, consistentRead = true,
                projectionExpression = "#k, #b, #u", expressionAttributeNames = mapOf("#k" to ENTITY_KEY, "#b" to BASE_VERSION, "#u" to UPDATED_AT),
            )
        }.mapNotNull { item -> item[ENTITY_KEY]?.s()?.removePrefix(prefix)?.let { id -> id to draftRow(item).let { DraftInfo(it.baseVersion, it.updatedAt) } } }.toMap()
    }

    suspend fun getDraft(type: VersionedType, id: String, customerId: String, consistent: Boolean = false): DraftRow? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(ENTITY_VERSIONS_TABLE).key(key(type, id, draftKey(customerId))).consistentRead(consistent).build()
        ).item()?.takeIf { it.isNotEmpty() }?.let(::draftRow)
    }

    /**
     * Saves [customerId]'s draft over the one at [expectedRev] (none when
     * null). Returns the saved draft, or null when another tab saved since.
     */
    suspend fun saveDraft(
        type: VersionedType,
        id: String,
        customerId: String,
        baseVersion: Int,
        snapshot: String,
        expectedRev: Long?,
        restoredFrom: Int? = null,
    ): DraftRow? = withContext(Dispatchers.IO) {
        val draft = DraftRow(customerId, baseVersion, newRev(), Instant.now().toString(), snapshot, restoredFrom)
        val item = key(type, id, draftKey(customerId)) + buildMap {
            put(CUSTOMER_ID_KEY, s(customerId))
            put(BASE_VERSION, n(draft.baseVersion))
            put(REV, n(draft.rev))
            put(UPDATED_AT, s(draft.updatedAt))
            put(SNAPSHOT, s(snapshot))
            restoredFrom?.let { put(RESTORED_FROM, n(it)) }
        }
        val request = PutItemRequest.builder().tableName(ENTITY_VERSIONS_TABLE).item(item)
        if (expectedRev == null) {
            request.conditionExpression("attribute_not_exists(#k)").expressionAttributeNames(mapOf("#k" to ENTITY_KEY))
        } else {
            request.conditionExpression("#r = :r")
                .expressionAttributeNames(mapOf("#r" to REV))
                .expressionAttributeValues(mapOf(":r" to n(expectedRev)))
        }
        try {
            dynamoDbClient.putItem(request.build())
            draft
        } catch (e: ConditionalCheckFailedException) {
            logger.info { "Draft of ${entityKey(type, id)} by $customerId changed since rev $expectedRev" }
            null
        }
    }

    /**
     * Deletes [customerId]'s draft; false when it changed since [expectedRev]. Null names no draft: false when there is one, which the
     * caller doesn't know of (another device's).
     */
    suspend fun deleteDraft(type: VersionedType, id: String, customerId: String, expectedRev: Long?): Boolean =
        withContext(Dispatchers.IO) {
            val request = DeleteItemRequest.builder().tableName(ENTITY_VERSIONS_TABLE).key(key(type, id, draftKey(customerId)))
            if (expectedRev == null) {
                request.conditionExpression("attribute_not_exists(#k)").expressionAttributeNames(mapOf("#k" to ENTITY_KEY))
            } else {
                request.conditionExpression("#r = :r")
                    .expressionAttributeNames(mapOf("#r" to REV))
                    .expressionAttributeValues(mapOf(":r" to n(expectedRev)))
            }
            try {
                dynamoDbClient.deleteItem(request.build())
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /** A new version, refused when that number exists. */
    fun versionPut(type: VersionedType, id: String, row: VersionRow): TransactWriteItem =
        TransactWriteItem.builder().put(
            Put.builder()
                .tableName(ENTITY_VERSIONS_TABLE)
                .item(versionItem(type, id, row))
                .conditionExpression("attribute_not_exists(#k)")
                .expressionAttributeNames(mapOf("#k" to ENTITY_KEY))
                .build()
        ).build()

    /** Removes the draft a commit came from, refused when it changed since [rev]. */
    fun draftDelete(type: VersionedType, id: String, customerId: String, rev: Long): TransactWriteItem =
        TransactWriteItem.builder().delete(
            Delete.builder()
                .tableName(ENTITY_VERSIONS_TABLE)
                .key(key(type, id, draftKey(customerId)))
                .conditionExpression("#r = :r")
                .expressionAttributeNames(mapOf("#r" to REV))
                .expressionAttributeValues(mapOf(":r" to n(rev)))
                .build()
        ).build()

    /** Writes [row] unless that version exists; true when it wrote it. */
    suspend fun putVersionIfAbsent(type: VersionedType, id: String, row: VersionRow): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(ENTITY_VERSIONS_TABLE)
                    .item(versionItem(type, id, row))
                    .conditionExpression("attribute_not_exists(#k)")
                    .expressionAttributeNames(mapOf("#k" to ENTITY_KEY))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /**
     * Commits [row]: the [publish] writes that make it the item's published
     * copy, the version and [extra] writes (a draft's removal), in one
     * transaction, after recording [baseline], the version the item had
     * before the versioning system kept it, if it isn't recorded yet. False
     * when a condition failed: the item changed since it was read.
     */
    suspend fun commitVersion(
        type: VersionedType,
        id: String,
        row: VersionRow,
        publish: List<TransactWriteItem>,
        extra: List<TransactWriteItem> = emptyList(),
        baseline: VersionRow? = null,
    ): Boolean {
        val items = publish + versionPut(type, id, row) + extra
        requireFits(items)
        if (baseline != null && baseline.version != row.version && !hasVersion(type, id, baseline.version)) {
            putVersionIfAbsent(type, id, baseline)
        }
        return transact(items, "commit ${entityKey(type, id)} v${row.version}")
    }

    /** Deletes every version and draft of one item, one just stored too. Returns how many rows it deleted. */
    suspend fun deleteItem(type: VersionedType, id: String): Int {
        val keys = withContext(Dispatchers.IO) {
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(ENTITY_VERSIONS_TABLE)
                    .keyConditionExpression("#k = :k")
                    .expressionAttributeNames(mapOf("#k" to ENTITY_KEY, "#v" to ENTITY_VERSION_KEY))
                    .expressionAttributeValues(mapOf(":k" to s(entityKey(type, id))))
                    .projectionExpression("#k, #v")
                    .consistentRead(true)
                    .build()
            ).items().toList()
        }
        return deleteKeys(keys)
    }

    /**
     * Deletes every row [customerId] owns or authored (versions of their
     * items, their drafts), except those of the items in [keep]
     * ("<TYPE>#<id>"). Returns how many rows it deleted.
     */
    suspend fun deleteAllOf(customerId: String, keep: Set<String> = emptySet()): Int {
        val keys = withContext(Dispatchers.IO) {
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(ENTITY_VERSIONS_TABLE)
                    .indexName(ENTITY_VERSIONS_GSI)
                    .keyConditionExpression("#c = :c")
                    .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY))
                    .expressionAttributeValues(mapOf(":c" to s(customerId)))
                    .build()
            ).items().toList()
        }.filter { it[ENTITY_KEY]?.s() !in keep }
            .map { mapOf(ENTITY_KEY to it.getValue(ENTITY_KEY), ENTITY_VERSION_KEY to it.getValue(ENTITY_VERSION_KEY)) }
        return deleteKeys(keys)
    }

    private suspend fun deleteKeys(keys: List<Map<String, AttributeValue>>): Int = withContext(Dispatchers.IO) {
        keys.distinct().chunked(25).forEach { batch ->
            var pending = batch.map { WriteRequest.builder().deleteRequest(DeleteRequest.builder().key(it).build()).build() }
            var attempts = 0
            while (pending.isNotEmpty()) {
                pending = dynamoDbClient.batchWriteItem(
                    BatchWriteItemRequest.builder().requestItems(mapOf(ENTITY_VERSIONS_TABLE to pending)).build()
                ).unprocessedItems()[ENTITY_VERSIONS_TABLE].orEmpty()
                check(pending.isEmpty() || ++attempts <= 8) { "DynamoDB left ${pending.size} version row(s) undeleted" }
                if (pending.isNotEmpty()) kotlinx.coroutines.delay(50L shl attempts)
            }
        }
        keys.distinct().size
    }

    private fun requireFits(items: List<TransactWriteItem>) = requireInput(
        items.size <= MAX_TRANSACTION_ITEMS, VersionMessage.VERSION_TOO_LARGE, "count" to items.size, "max" to MAX_TRANSACTION_ITEMS,
    )

    /**
     * Writes [items] together; false when one's condition failed (something changed since it was read).
     * More than one transaction holds are refused with VERSION_TOO_LARGE.
     */
    suspend fun transact(items: List<TransactWriteItem>, what: String): Boolean = withContext(Dispatchers.IO) {
        requireFits(items)
        try {
            dynamoDbClient.transactWriteItems(TransactWriteItemsRequest.builder().transactItems(items).build())
            true
        } catch (e: TransactionCanceledException) {
            if (e.cancellationReasons().any { it.code() == "ConditionalCheckFailed" }) {
                logger.info { "Refused to $what: changed since it was read" }
                false
            } else {
                throw e
            }
        }
    }

    private fun versionItem(type: VersionedType, id: String, row: VersionRow): Map<String, AttributeValue> =
        key(type, id, versionKey(row.version)) + buildMap {
            put(CUSTOMER_ID_KEY, s(row.ownerId))
            put(VERSION, n(row.version))
            put(AUTHOR_ID, s(row.authorId))
            put(CREATED_AT, s(row.createdAt))
            put(REASON, s(row.reason))
            row.message?.takeIf { it.isNotBlank() }?.let { put(MESSAGE, s(it)) }
            if (row.details.isNotEmpty()) put(DETAILS, AttributeValue.builder().m(row.details.mapValues { s(it.value) }).build())
            row.snapshot?.let { put(SNAPSHOT, s(it)) }
            row.editedAt?.let { put(EDITED_AT, s(it)) }
        }

    private fun versionRow(item: Map<String, AttributeValue>) = VersionRow(
        version = item[VERSION]?.n()?.toInt() ?: 0,
        ownerId = item[CUSTOMER_ID_KEY]?.s() ?: "",
        authorId = item[AUTHOR_ID]?.s() ?: "",
        createdAt = item[CREATED_AT]?.s() ?: "",
        reason = item[REASON]?.s() ?: "",
        message = item[MESSAGE]?.s(),
        details = item[DETAILS]?.m()?.mapValues { it.value.s() ?: "" }.orEmpty(),
        snapshot = item[SNAPSHOT]?.s(),
        editedAt = item[EDITED_AT]?.s(),
    )

    private fun draftRow(item: Map<String, AttributeValue>) = DraftRow(
        authorId = item[CUSTOMER_ID_KEY]?.s() ?: "",
        baseVersion = item[BASE_VERSION]?.n()?.toInt() ?: 0,
        rev = item[REV]?.n()?.toLong() ?: 0,
        updatedAt = item[UPDATED_AT]?.s() ?: "",
        snapshot = item[SNAPSHOT]?.s() ?: "",
        restoredFrom = item[RESTORED_FROM]?.n()?.toInt(),
    )

    private fun key(type: VersionedType, id: String, versionKey: String) =
        mapOf(ENTITY_KEY to s(entityKey(type, id)), ENTITY_VERSION_KEY to s(versionKey))

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Number) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        const val VERSION = "version"
        const val AUTHOR_ID = "authorId"
        const val CREATED_AT = "createdAt"
        const val EDITED_AT = "editedAt"
        const val REASON = "reason"
        const val MESSAGE = "message"
        const val DETAILS = "details"
        const val SNAPSHOT = "snapshot"
        const val BASE_VERSION = "baseVersion"
        const val REV = "rev"
        const val UPDATED_AT = "updatedAt"
        const val RESTORED_FROM = "restoredFrom"
        private const val EDIT_PAGE = 25
        /** DynamoDB's limit on one transaction. */
        const val MAX_TRANSACTION_ITEMS = 100

        /**
         * Drawn, not counted: a page can hold the number of a draft that was published or discarded elsewhere since, and no later
         * draft of the item may get that number again. Above the numbers that drafts used to count from 1, and below 2^53,
         * which the web and admin apps read exactly.
         */
        private fun newRev() = Random.nextLong(1L shl 32, 1L shl 53)

        fun entityKey(type: VersionedType, id: String) = "${type.name}#$id"
        fun versionKey(version: Int) = "V#%010d".format(version)
        fun draftKey(customerId: String) = "DRAFT#$customerId"
    }
}
