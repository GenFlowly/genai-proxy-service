package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/** The model and priority the old System API keys page saved for one vendor. */
data class LegacyVendorConfig(val selectedModel: String?, val priority: Int?)

/**
 * SystemVendorApiKeys, the one-key-per-vendor table SystemApiKeys replaces
 * (PK aiVendor). Kept one release for the old admin page's model and
 * priority fields, which nothing reads any more.
 */
class SystemVendorApiKeysRepository(private val dynamoDbClient: DynamoDbClient) {

    /**
     * Saved model and priority per vendor: one BatchGetItem on the table key
     * (aiVendor), projected to those fields. Vendors without a row are absent.
     */
    suspend fun getConfigs(aiVendors: List<String>): Map<String, LegacyVendorConfig> =
        withContext(Dispatchers.IO) {
            if (aiVendors.isEmpty()) return@withContext emptyMap()
            dynamoDbClient.batchGetWithRetry(
                tableName = DynamoDBConstants.SYSTEM_VENDOR_API_KEY_TABLE,
                keys = aiVendors.distinct().map { mapOf(AI_VENDOR_KEY to AttributeValue.builder().s(it).build()) },
                projectionExpression = "#v, selectedModel, #p",
                expressionAttributeNames = mapOf("#v" to AI_VENDOR_KEY, "#p" to "priority"),
            ).mapNotNull { item ->
                val vendor = item[AI_VENDOR_KEY]?.s() ?: return@mapNotNull null
                vendor to LegacyVendorConfig(item["selectedModel"]?.s(), item["priority"]?.n()?.toIntOrNull())
            }.toMap()
        }

    /** UpdateItem on the table key (aiVendor) setting selectedModel and priority, creating the row if needed. */
    suspend fun updateConfig(aiVendor: String, selectedModel: String, priority: Int): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(DynamoDBConstants.SYSTEM_VENDOR_API_KEY_TABLE)
                .key(mapOf(AI_VENDOR_KEY to AttributeValue.builder().s(aiVendor).build()))
                .updateExpression("SET selectedModel = :m, #p = :p, updatedAt = :now")
                .expressionAttributeNames(mapOf("#p" to "priority"))
                .expressionAttributeValues(mapOf(
                    ":m" to AttributeValue.builder().s(selectedModel).build(),
                    ":p" to AttributeValue.builder().n(priority.toString()).build(),
                    ":now" to AttributeValue.builder().s(Instant.now().toString()).build()
                ))
                .build()
        )
    }
}
