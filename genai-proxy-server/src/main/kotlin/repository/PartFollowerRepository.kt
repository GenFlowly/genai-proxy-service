package com.genflowly.repository

import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_FAILED_CODE_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_MODE_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_PENDING_GSI
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PENDING_AT_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PENDING_BY_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PENDING_FLAG_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PENDING_RENDER_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PINNED_VERSION_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_INSTRUCTION_GSI
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import com.genflowly.models.PartBlock
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/** One instruction that places a part: following its latest version, or pinned to [pinnedVersion]. */
data class PartFollower(
    val partId: String,
    val instructionId: String,
    val mode: String,
    val pinnedVersion: Int? = null,
    /** The part version a re-render of the instruction still waits for. */
    val pendingRender: Int? = null,
    /** Who committed [pendingRender]. */
    val pendingBy: String? = null,
    /** The code the last try at [pendingRender] was refused with. */
    val failedCode: String? = null,
    /** When [pendingRender] was marked, or last claimed by a sweep. */
    val pendingAt: String? = null,
    /** When the instruction first placed the part. */
    val createdAt: String? = null,
) {
    val followsLatest: Boolean get() = mode == PartFollowerRepository.MODE_LATEST
}

/**
 * The PartFollowers index: which instructions place which part, written with
 * each instruction version in its commit's transaction, and the marks of
 * re-renders still to land.
 */
class PartFollowerRepository(private val dynamoDbClient: DynamoDbClient) {

    /** The instructions that place [partId], oldest placement first. */
    suspend fun followersOf(partId: String): List<PartFollower> = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext emptyList()
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(PART_FOLLOWERS_TABLE)
                .keyConditionExpression("#p = :p")
                .expressionAttributeNames(mapOf("#p" to PART_ID_KEY))
                .expressionAttributeValues(mapOf(":p" to s(partId)))
                .consistentRead(true)
                .build()
        ).items().mapNotNull(::followerOf).sortedWith(compareBy({ it.createdAt.orEmpty() }, { it.instructionId }))
    }

    /** The parts [instructionId] places, as the index has them. */
    suspend fun partsOf(instructionId: String): List<PartFollower> = withContext(Dispatchers.IO) {
        if (instructionId.isBlank()) return@withContext emptyList()
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(PART_FOLLOWERS_TABLE)
                .indexName(PART_FOLLOWERS_INSTRUCTION_GSI)
                .keyConditionExpression("#i = :i")
                .expressionAttributeNames(mapOf("#i" to PART_FOLLOWER_INSTRUCTION_ID_KEY))
                .expressionAttributeValues(mapOf(":i" to s(instructionId)))
                .build()
        ).items().mapNotNull(::followerOf).toList()
    }

    /**
     * The writes that make the index say what [instructionId]'s new blocks
     * place ([after]) where it placed [before]: each placement kept with when
     * it was first made, each one gone removed. Marks are left as they are.
     */
    fun changes(instructionId: String, before: List<PartBlock>, after: List<PartBlock>, now: String): List<TransactWriteItem> {
        val kept = after.map { it.partId }.toSet()
        return after.map { placement(instructionId, it, now) } +
            before.map { it.partId }.distinct().filter { it !in kept }.map { removal(it, instructionId) }
    }

    private fun placement(instructionId: String, block: PartBlock, now: String): TransactWriteItem {
        val names = mutableMapOf("#m" to PART_FOLLOWER_MODE_KEY, "#c" to CREATED_AT, "#u" to UPDATED_AT, "#v" to PART_FOLLOWER_PINNED_VERSION_KEY)
        val values = mutableMapOf(":m" to s(if (block.version == null) MODE_LATEST else MODE_PINNED), ":now" to s(now))
        val expression = if (block.version == null) {
            "SET #m = :m, #u = :now, #c = if_not_exists(#c, :now) REMOVE #v"
        } else {
            values[":v"] = n(block.version)
            "SET #m = :m, #v = :v, #u = :now, #c = if_not_exists(#c, :now)"
        }
        return TransactWriteItem.builder().update(
            Update.builder()
                .tableName(PART_FOLLOWERS_TABLE)
                .key(key(block.partId, instructionId))
                .updateExpression(expression)
                .expressionAttributeNames(names)
                .expressionAttributeValues(values)
                .build()
        ).build()
    }

    private fun removal(partId: String, instructionId: String): TransactWriteItem =
        TransactWriteItem.builder().delete(
            Delete.builder().tableName(PART_FOLLOWERS_TABLE).key(key(partId, instructionId)).build()
        ).build()

    /** Marks [instructionId] as waiting for [partId] v[version], committed by [by], at [now]; a mark for a later version stays. */
    suspend fun markPending(partId: String, instructionId: String, version: Int, by: String, now: String = Instant.now().toString()) = update(
        partId, instructionId,
        "SET #p = :v, #b = :by, #g = :one, #t = :now REMOVE #f",
        mapOf(
            "#p" to PART_FOLLOWER_PENDING_RENDER_KEY, "#b" to PART_FOLLOWER_PENDING_BY_KEY, "#f" to PART_FOLLOWER_FAILED_CODE_KEY,
            "#g" to PART_FOLLOWER_PENDING_FLAG_KEY, "#t" to PART_FOLLOWER_PENDING_AT_KEY,
        ),
        mapOf(":v" to n(version), ":by" to s(by), ":one" to s(PENDING), ":now" to s(now)),
        "attribute_exists(#pk) AND (attribute_not_exists(#p) OR #p <= :v)",
    )

    /** Clears the mark once [instructionId] rendered [partId] v[rendered] or later; a mark for a later version stays. */
    suspend fun clearPending(partId: String, instructionId: String, rendered: Int) = update(
        partId, instructionId,
        "REMOVE #p, #b, #f, #g, #t",
        mapOf(
            "#p" to PART_FOLLOWER_PENDING_RENDER_KEY, "#b" to PART_FOLLOWER_PENDING_BY_KEY, "#f" to PART_FOLLOWER_FAILED_CODE_KEY,
            "#g" to PART_FOLLOWER_PENDING_FLAG_KEY, "#t" to PART_FOLLOWER_PENDING_AT_KEY,
        ),
        mapOf(":v" to n(rendered)),
        "attribute_exists(#pk) AND #p <= :v",
    )

    /** Records that the re-render [instructionId] waits for was refused with [code]; the mark stays, out of the sweep's reach. */
    suspend fun markFailed(partId: String, instructionId: String, code: String) = update(
        partId, instructionId,
        "SET #f = :c REMOVE #g",
        mapOf("#f" to PART_FOLLOWER_FAILED_CODE_KEY, "#g" to PART_FOLLOWER_PENDING_FLAG_KEY),
        mapOf(":c" to s(code)),
        "attribute_exists(#pk)",
    )

    /** Up to [limit] marks the sweep may finish, marked or last claimed before [cutoff], oldest first. */
    suspend fun pendingBefore(cutoff: String, limit: Int): List<PartFollower> = withContext(Dispatchers.IO) {
        dynamoDbClient.query(
            QueryRequest.builder()
                .tableName(PART_FOLLOWERS_TABLE)
                .indexName(PART_FOLLOWERS_PENDING_GSI)
                .keyConditionExpression("#g = :one AND #t < :cutoff")
                .expressionAttributeNames(mapOf("#g" to PART_FOLLOWER_PENDING_FLAG_KEY, "#t" to PART_FOLLOWER_PENDING_AT_KEY))
                .expressionAttributeValues(mapOf(":one" to s(PENDING), ":cutoff" to s(cutoff)))
                .limit(limit)
                .build()
        ).items().mapNotNull(::followerOf)
    }

    /**
     * Claims a mark a sweep read as marked at [seenAt]: moves it to [now], so
     * another instance's sweep that read the same mark claims nothing.
     */
    suspend fun claimPending(partId: String, instructionId: String, seenAt: String, now: String) = update(
        partId, instructionId,
        "SET #t = :now",
        mapOf("#t" to PART_FOLLOWER_PENDING_AT_KEY, "#g" to PART_FOLLOWER_PENDING_FLAG_KEY),
        mapOf(":now" to s(now), ":seen" to s(seenAt)),
        "attribute_exists(#pk) AND attribute_exists(#g) AND #t = :seen",
    )

    /** Deletes one placement: [instructionId] is gone. */
    suspend fun remove(partId: String, instructionId: String) = withContext(Dispatchers.IO) {
        deleteKeys(listOf(key(partId, instructionId)))
    }

    /** Deletes the rows of every part [instructionId] places; returns how many. */
    suspend fun deleteForInstruction(instructionId: String): Int = withContext(Dispatchers.IO) {
        if (instructionId.isBlank()) return@withContext 0
        deleteKeys(partsOf(instructionId).map { key(it.partId, it.instructionId) })
    }

    /** Deletes every row of [partId]; returns how many. */
    suspend fun deleteForPart(partId: String): Int = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext 0
        deleteKeys(followersOf(partId).map { key(it.partId, it.instructionId) })
    }

    /** Applies [expression] to one row when [condition] holds; false when it didn't. */
    private suspend fun update(
        partId: String,
        instructionId: String,
        expression: String,
        names: Map<String, String>,
        values: Map<String, AttributeValue>,
        condition: String,
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(PART_FOLLOWERS_TABLE)
                    .key(key(partId, instructionId))
                    .updateExpression(expression)
                    .conditionExpression(condition)
                    .expressionAttributeNames(names + ("#pk" to PART_ID_KEY))
                    .expressionAttributeValues(values)
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    private suspend fun deleteKeys(keys: List<Map<String, AttributeValue>>): Int {
        keys.chunked(MAX_BATCH).forEach { batch ->
            var pending = batch.map { WriteRequest.builder().deleteRequest(DeleteRequest.builder().key(it).build()).build() }
            var attempts = 0
            while (pending.isNotEmpty()) {
                pending = dynamoDbClient.batchWriteItem(
                    BatchWriteItemRequest.builder().requestItems(mapOf(PART_FOLLOWERS_TABLE to pending)).build()
                ).unprocessedItems()[PART_FOLLOWERS_TABLE].orEmpty()
                check(pending.isEmpty() || ++attempts <= MAX_ATTEMPTS) { "DynamoDB left ${pending.size} follower row(s) undeleted" }
                if (pending.isNotEmpty()) delay(BACKOFF_MS shl attempts)
            }
        }
        return keys.size
    }

    private fun key(partId: String, instructionId: String) =
        mapOf(PART_ID_KEY to s(partId), PART_FOLLOWER_INSTRUCTION_ID_KEY to s(instructionId))

    private fun followerOf(item: Map<String, AttributeValue>): PartFollower? {
        return PartFollower(
            partId = item[PART_ID_KEY]?.s() ?: return null,
            instructionId = item[PART_FOLLOWER_INSTRUCTION_ID_KEY]?.s() ?: return null,
            mode = item[PART_FOLLOWER_MODE_KEY]?.s() ?: MODE_LATEST,
            pinnedVersion = item[PART_FOLLOWER_PINNED_VERSION_KEY]?.n()?.toIntOrNull(),
            pendingRender = item[PART_FOLLOWER_PENDING_RENDER_KEY]?.n()?.toIntOrNull(),
            pendingBy = item[PART_FOLLOWER_PENDING_BY_KEY]?.s(),
            failedCode = item[PART_FOLLOWER_FAILED_CODE_KEY]?.s(),
            pendingAt = item[PART_FOLLOWER_PENDING_AT_KEY]?.s(),
            createdAt = item[CREATED_AT]?.s(),
        )
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        const val MODE_LATEST = "latest"
        const val MODE_PINNED = "pinned"
        private const val PENDING = "1"
        private const val CREATED_AT = "createdAt"
        private const val UPDATED_AT = "updatedAt"
        private const val MAX_BATCH = 25
        private const val MAX_ATTEMPTS = 8
        private const val BACKOFF_MS = 50L
    }
}
