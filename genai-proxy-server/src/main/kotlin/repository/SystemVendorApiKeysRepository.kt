package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/** The model and priority the old System API keys page saved for one vendor. */
data class LegacyVendorConfig(val selectedModel: String?, val priority: Int?)

/** One stored key of the old table. [encryptedKey] is the KMS ciphertext. */
class LegacyVendorKey(
    val aiVendor: String,
    val encryptedKey: String,
    val isValid: Boolean,
    val createdAt: String?,
    val updatedBy: String?,
) {
    override fun toString(): String = "LegacyVendorKey(aiVendor=$aiVendor, isValid=$isValid)"
}

/**
 * SystemVendorApiKeys, the one-key-per-vendor table SystemApiKeys replaces
 * (PK aiVendor). Kept one release: the boot migration copies its keys, and
 * the old admin page keeps its model and priority fields here, which
 * nothing reads any more.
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

    /**
     * Every row that holds a key: a Scan of the whole table, projected to the
     * fields the boot migration copies. A Scan is allowed here: the table
     * holds one row per vendor and only the one-time migration reads it.
     */
    suspend fun scanKeys(): List<LegacyVendorKey> = withContext(Dispatchers.IO) {
        val keys = mutableListOf<LegacyVendorKey>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = ScanRequest.builder()
                .tableName(DynamoDBConstants.SYSTEM_VENDOR_API_KEY_TABLE)
                .projectionExpression("#v, apiKey, isAPIKeyValid, createdAt, updatedBy")
                .expressionAttributeNames(mapOf("#v" to AI_VENDOR_KEY))
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.scan(builder.build())
            response.items().forEach { item ->
                val vendor = item[AI_VENDOR_KEY]?.s()?.takeIf { it.isNotBlank() } ?: return@forEach
                val encrypted = item["apiKey"]?.s()?.takeIf { it.isNotBlank() } ?: return@forEach
                keys += LegacyVendorKey(
                    aiVendor = vendor,
                    encryptedKey = encrypted,
                    isValid = item["isAPIKeyValid"]?.bool() ?: false,
                    createdAt = item["createdAt"]?.s(),
                    updatedBy = item["updatedBy"]?.s(),
                )
            }
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        keys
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
