package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.AI_VENDOR_KEY
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ScanRequest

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
 * (PK aiVendor). Read only by the boot migration, which copies its keys.
 */
class SystemVendorApiKeysRepository(private val dynamoDbClient: DynamoDbClient) {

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
}
