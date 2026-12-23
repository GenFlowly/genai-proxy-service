package com.genflowly.repository

import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_MODE_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PENDING_RENDER_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PINNED_VERSION_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_INSTRUCTION_GSI
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/** One instruction that places a part: following its latest version, or pinned to [pinnedVersion]. */
data class PartFollower(
    val partId: String,
    val instructionId: String,
    val mode: String,
    val pinnedVersion: Int? = null,
    /** The part version a re-render of the instruction still waits for. */
    val pendingRender: Int? = null,
    val createdAt: String? = null,
)

/** The PartFollowers index: which instructions place which part. */
class PartFollowerRepository(private val dynamoDbClient: DynamoDbClient) {

    /** The instructions that place [partId], oldest placement first. */
    suspend fun followersOf(partId: String): List<PartFollower> = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext emptyList()
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(PART_FOLLOWERS_TABLE)
                .keyConditionExpression("#p = :p")
                .expressionAttributeNames(mapOf("#p" to PART_ID_KEY))
                .expressionAttributeValues(mapOf(":p" to AttributeValue.builder().s(partId).build()))
                .consistentRead(true)
                .build()
        ).items().mapNotNull(::followerOf).sortedWith(compareBy({ it.createdAt.orEmpty() }, { it.instructionId }))
    }

    /** Deletes the rows of every part [instructionId] places; returns how many. */
    suspend fun deleteForInstruction(instructionId: String): Int = withContext(Dispatchers.IO) {
        if (instructionId.isBlank()) return@withContext 0
        deleteKeys(
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(PART_FOLLOWERS_TABLE)
                    .indexName(PART_FOLLOWERS_INSTRUCTION_GSI)
                    .keyConditionExpression("#i = :i")
                    .expressionAttributeNames(mapOf("#i" to PART_FOLLOWER_INSTRUCTION_ID_KEY, "#p" to PART_ID_KEY))
                    .expressionAttributeValues(mapOf(":i" to AttributeValue.builder().s(instructionId).build()))
                    .projectionExpression("#p, #i")
                    .build()
            ).items().map(::keyOf)
        )
    }

    /** Deletes every row of [partId]; returns how many. */
    suspend fun deleteForPart(partId: String): Int = withContext(Dispatchers.IO) {
        if (partId.isBlank()) return@withContext 0
        deleteKeys(
            dynamoDbClient.queryPaginator(
                QueryRequest.builder()
                    .tableName(PART_FOLLOWERS_TABLE)
                    .keyConditionExpression("#p = :p")
                    .expressionAttributeNames(mapOf("#p" to PART_ID_KEY, "#i" to PART_FOLLOWER_INSTRUCTION_ID_KEY))
                    .expressionAttributeValues(mapOf(":p" to AttributeValue.builder().s(partId).build()))
                    .projectionExpression("#p, #i")
                    .build()
            ).items().map(::keyOf)
        )
    }

    private fun keyOf(item: Map<String, AttributeValue>) =
        mapOf(PART_ID_KEY to item.getValue(PART_ID_KEY), PART_FOLLOWER_INSTRUCTION_ID_KEY to item.getValue(PART_FOLLOWER_INSTRUCTION_ID_KEY))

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

    private fun followerOf(item: Map<String, AttributeValue>): PartFollower? {
        return PartFollower(
            partId = item[PART_ID_KEY]?.s() ?: return null,
            instructionId = item[PART_FOLLOWER_INSTRUCTION_ID_KEY]?.s() ?: return null,
            mode = item[PART_FOLLOWER_MODE_KEY]?.s() ?: MODE_LATEST,
            pinnedVersion = item[PART_FOLLOWER_PINNED_VERSION_KEY]?.n()?.toIntOrNull(),
            pendingRender = item[PART_FOLLOWER_PENDING_RENDER_KEY]?.n()?.toIntOrNull(),
            createdAt = item["createdAt"]?.s(),
        )
    }

    companion object {
        const val MODE_LATEST = "latest"
        const val MODE_PINNED = "pinned"
        private const val MAX_BATCH = 25
        private const val MAX_ATTEMPTS = 8
        private const val BACKOFF_MS = 50L
    }
}
