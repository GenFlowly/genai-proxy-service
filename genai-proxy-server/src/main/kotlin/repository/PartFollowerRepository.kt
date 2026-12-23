package com.genflowly.repository

import com.genflowly.DynamoDBConstants.PART_FOLLOWERS_TABLE
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_INSTRUCTION_ID_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_MODE_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PENDING_RENDER_KEY
import com.genflowly.DynamoDBConstants.PART_FOLLOWER_PINNED_VERSION_KEY
import com.genflowly.DynamoDBConstants.PART_ID_KEY
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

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
    }
}
