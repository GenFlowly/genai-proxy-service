package com.genflowly.repository

import com.genflowly.config.IndexWrite
import com.genflowly.config.indexed
import com.genflowly.DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY
import com.genflowly.DynamoDBConstants.PART_CREATOR_GSI
import com.genflowly.DynamoDBConstants.PART_CREATOR_KEY
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import com.genflowly.DynamoDBConstants.PART_NAME_KEY
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.PART_TEXT_KEY
import com.genflowly.DynamoDBConstants.PART_VERSION_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.config.ItemLimits
import com.genflowly.models.Part
import com.genflowly.utils.HeapWeight
import com.genflowly.utils.TextCache
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/**
 * The Parts table: one immutable row per (partId, version), as Instructions,
 * so a version read once is cached for good.
 */
class PartRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    cacheBytes: Long = ItemLimits.DEFAULT_TEXT_CACHE_BYTES,
) {
    private val cache = TextCache<Part>(cacheBytes, HeapWeight::held)
    private val versions = VersionedRows(
        dynamoDbClient, PART_TABLE, PART_ID_KEY, PART_VERSION_KEY, PART_CREATOR_KEY, PART_CREATOR_GSI, PART_NAME_KEY,
    )

    suspend fun getLatestVersion(partId: String, consistent: Boolean = false): Int? = versions.head(partId, consistent)?.version

    /** The newest version of [partId], without its text. */
    suspend fun getLatestHead(partId: String): ItemHead? = versions.head(partId)

    /** The newest version of each of [partIds] that exists, without its text, in their order. */
    suspend fun heads(partIds: Collection<String>, consistent: Boolean = false): List<ItemHead> = versions.heads(partIds, consistent)

    /** The newest version of every part [creator] made, without its text; [found] as [VersionedRows.headsBy] calls it. */
    suspend fun headsBy(creator: String, found: (Int) -> Unit = {}): List<ItemHead> = versions.headsBy(creator, found)

    /** The whole version of each of [heads], in their order, about 1 MB of them read at a time. */
    fun rowsOf(heads: List<ItemHead>): Flow<Part> = versions.rowsOf(heads, { cache["${it.id}#${it.version}"] }, ::partOf).onEach { remember(it) }

    /** The part [creator] made from the Mac's [clientId]. */
    suspend fun findBySyncClientId(creator: String, clientId: String): String? =
        versions.findBy(creator, mapOf(ITEM_SYNC_CLIENT_ID_KEY to clientId))?.id

    /** The Mac's own id of [partId], kept on its first version. */
    suspend fun syncClientIdOf(partId: String): String? = versions.syncClientIdOf(partId)

    suspend fun get(partId: String, version: Int, consistent: Boolean = false): Part? = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext null
        val cacheKey = "$partId#$version"
        cache[cacheKey]?.let { return@withContext it }
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(PART_TABLE)
                .key(mapOf(PART_ID_KEY to s(partId), PART_VERSION_KEY to n(version)))
                .consistentRead(consistent)
                .build()
        ).item()?.takeIf { it.isNotEmpty() }?.let(::partOf)?.let(::remember)
    }

    suspend fun getLatest(partId: String, consistent: Boolean = false): Part? =
        getLatestVersion(partId, consistent)?.let { get(partId, it, consistent) }

    private fun remember(part: Part): Part = part.also { cache["${it.id}#${it.version}"] = it }

    /** Every version of [partId], oldest first, read consistently. */
    suspend fun listVersions(partId: String): List<Part> = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext emptyList()
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(PART_TABLE)
                .keyConditionExpression("#id = :id")
                .expressionAttributeNames(mapOf("#id" to PART_ID_KEY))
                .expressionAttributeValues(mapOf(":id" to s(partId)))
                .consistentRead(true)
                .build()
        ).items().mapNotNull(::partOf)
    }

    /** The write that adds [part] as a new version; refused when that version exists. */
    fun versionPut(part: Part): TransactWriteItem =
        TransactWriteItem.builder().put(
            Put.builder()
                .tableName(PART_TABLE)
                .item(itemOf(part))
                .conditionExpression("attribute_not_exists(#id)")
                .expressionAttributeNames(mapOf("#id" to PART_ID_KEY))
                .build()
        ).build()

    /** Deletes every version of [partId], for a caller whose job tells the index; returns how many rows it deleted. */
    suspend fun delete(partId: String): Int = withContext(Dispatchers.IO) {
        val keys = dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(PART_TABLE)
                .keyConditionExpression("#id = :id")
                .expressionAttributeNames(mapOf("#id" to PART_ID_KEY, "#v" to PART_VERSION_KEY))
                .expressionAttributeValues(mapOf(":id" to s(partId)))
                .projectionExpression("#id, #v")
                .build()
        ).items().map { mapOf(PART_ID_KEY to it.getValue(PART_ID_KEY), PART_VERSION_KEY to it.getValue(PART_VERSION_KEY)) }
        keys.chunked(25).forEach { batch ->
            var pending = batch.map { WriteRequest.builder().deleteRequest(DeleteRequest.builder().key(it).build()).build() }
            var attempts = 0
            while (pending.isNotEmpty()) {
                pending = dynamoDbClient.batchWriteItem(
                    BatchWriteItemRequest.builder().requestItems(mapOf(PART_TABLE to pending)).overrideConfiguration { it.indexed(IndexWrite.DeletedByJob) }.build()
                ).unprocessedItems()[PART_TABLE].orEmpty()
                check(pending.isEmpty() || ++attempts <= 8) { "DynamoDB left ${pending.size} part row(s) undeleted" }
                if (pending.isNotEmpty()) kotlinx.coroutines.delay(50L shl attempts)
            }
        }
        cache.removeAll("$partId#")
        logger.info { "Deleted ${keys.size} version(s) of part $partId" }
        keys.size
    }

    private fun itemOf(part: Part): Map<String, AttributeValue> = withTimestamps(
        mapOf(
            PART_ID_KEY to s(part.id),
            PART_VERSION_KEY to n(part.version),
            PART_CREATOR_KEY to s(part.creator),
            PART_NAME_KEY to s(part.name),
            PART_TEXT_KEY to s(part.text),
        ) + listOfNotNull(part.syncClientId?.let { ITEM_SYNC_CLIENT_ID_KEY to s(it) }, part.syncUpdatedAt?.let { SYNC_UPDATED_AT_KEY to s(it) })
    )

    private fun partOf(item: Map<String, AttributeValue>): Part? {
        return Part(
            id = item[PART_ID_KEY]?.s() ?: return null,
            creator = item[PART_CREATOR_KEY]?.s() ?: return null,
            name = item[PART_NAME_KEY]?.s().orEmpty(),
            text = item[PART_TEXT_KEY]?.s().orEmpty(),
            version = item[PART_VERSION_KEY]?.n()?.toInt() ?: return null,
            createdAt = item["createdAt"]?.s(),
            updatedAt = item["updatedAt"]?.s(),
            syncedWithVectorDb = item[SYNCED_KEY]?.bool() == true,
            syncClientId = item[ITEM_SYNC_CLIENT_ID_KEY]?.s(),
            syncUpdatedAt = item[SYNC_UPDATED_AT_KEY]?.s(),
        )
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()

    private companion object {
        const val SYNCED_KEY = "is_synced_with_milvus"
    }
}
