package com.genflowly.repository

import com.genflowly.DynamoDBConstants.ITEM_SYNC_CLIENT_ID_KEY
import com.genflowly.DynamoDBConstants.PART_CREATOR_GSI
import com.genflowly.DynamoDBConstants.PART_CREATOR_KEY
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import com.genflowly.DynamoDBConstants.PART_NAME_KEY
import com.genflowly.DynamoDBConstants.PART_TABLE
import com.genflowly.DynamoDBConstants.PART_TEXT_KEY
import com.genflowly.DynamoDBConstants.PART_VERSION_KEY
import com.genflowly.models.Part
import com.genflowly.utils.PARALLEL_READS
import com.genflowly.utils.mapConcurrently
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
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
) {
    private val cache = ConcurrentHashMap<String, Part>()

    suspend fun getLatestVersion(partId: String, consistent: Boolean = false): Int? = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext null
        dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(PART_TABLE)
                .keyConditionExpression("#id = :id")
                .expressionAttributeNames(mapOf("#id" to PART_ID_KEY, "#v" to PART_VERSION_KEY))
                .expressionAttributeValues(mapOf(":id" to s(partId)))
                .projectionExpression("#id, #v")
                .scanIndexForward(false)
                .limit(1)
                .consistentRead(consistent)
                .build()
        ).items().firstOrNull()?.get(PART_VERSION_KEY)?.n()?.toInt()
    }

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

    /**
     * The latest version of each of [partIds] that exists, by id: the version
     * numbers read [parallelism] at a time, then the rows not cached by key,
     * a hundred to a BatchGetItem. A row the batch leaves out is read alone.
     */
    suspend fun getLatestMany(partIds: Collection<String>, parallelism: Int = PARALLEL_READS): Map<String, Part> {
        val latest = partIds.filter { it.isNotBlank() }.distinct()
            .mapConcurrently(parallelism) { id -> getLatestVersion(id)?.let { id to it } }
            .filterNotNull()
        val found = latest.mapNotNull { (id, version) -> cache["$id#$version"] }.associateByTo(mutableMapOf()) { it.id }
        val missing = latest.filter { (id, _) -> id !in found }
        if (missing.isEmpty()) return found
        withContext(Dispatchers.IO) {
            dynamoDbClient.batchGetWithRetry(PART_TABLE, missing.map { (id, version) -> mapOf(PART_ID_KEY to s(id), PART_VERSION_KEY to n(version)) })
        }.mapNotNull(::partOf).forEach { found[it.id] = remember(it) }
        missing.filter { (id, _) -> id !in found }.forEach { (id, version) -> get(id, version)?.let { found[id] = it } }
        return found
    }

    private fun remember(part: Part): Part {
        if (cache.size >= CACHE_MAX) cache.clear()
        cache["${part.id}#${part.version}"] = part
        return part
    }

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

    /** Every version of every part [creator] made. */
    suspend fun listByCreator(creator: String): List<Part> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(PART_TABLE)
                .indexName(PART_CREATOR_GSI)
                .keyConditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#c" to PART_CREATOR_KEY))
                .expressionAttributeValues(mapOf(":c" to s(creator)))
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

    /** Deletes every version of [partId]; returns how many rows it deleted. */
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
                    BatchWriteItemRequest.builder().requestItems(mapOf(PART_TABLE to pending)).build()
                ).unprocessedItems()[PART_TABLE].orEmpty()
                check(pending.isEmpty() || ++attempts <= 8) { "DynamoDB left ${pending.size} part row(s) undeleted" }
                if (pending.isNotEmpty()) kotlinx.coroutines.delay(50L shl attempts)
            }
        }
        cache.keys.removeIf { it.startsWith("$partId#") }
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
        ) + listOfNotNull(part.syncClientId?.let { ITEM_SYNC_CLIENT_ID_KEY to s(it) })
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
        )
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()

    private companion object {
        const val CACHE_MAX = 10_000
        const val SYNCED_KEY = "is_synced_with_milvus"
    }
}
