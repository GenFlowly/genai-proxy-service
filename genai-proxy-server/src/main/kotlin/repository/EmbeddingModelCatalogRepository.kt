package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_EMBEDDING_MODELS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.VENDOR_KEY
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest

/** One vendor's probed model list for a customer. */
data class ProbedModels(
    val models: List<String>,
    val lastProbedAt: Instant?,
    /** sha256 prefix of the key the list was probed with — a rotation invalidates it. */
    val keyFingerprint: String?,
    /** True when the probe's vendor rejected the key itself (auth) — the key can't embed at all. */
    val authFailed: Boolean = false
)

/**
 * Data access for the CustomerEmbeddingModels table: per (customerId, vendor)
 * the list of embedding models the customer's key actually embeds, discovered
 * by [com.genflowly.service.EmbeddingModelCatalogService]. PK = customerId,
 * SK = vendor.
 */
class EmbeddingModelCatalogRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger
) {
    companion object {
        // Sentinel partition for the singleton weekly-sweep lease — a customerId
        // can never collide with it (real ids are "CU…").
        private const val MODELS_ATTR = "models"
        private const val LAST_PROBED_ATTR = "lastProbedAt"
        private const val KEY_FINGERPRINT_ATTR = "keyFingerprint"
        private const val AUTH_FAILED_ATTR = "authFailed"
    }

    suspend fun getProbed(customerId: String, vendor: String): ProbedModels? =
        withContext(Dispatchers.IO) {
            val response = dynamoDbClient.getItem(
                GetItemRequest.builder()
                    .tableName(CUSTOMER_EMBEDDING_MODELS_TABLE)
                    .key(
                        mapOf(
                            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                            VENDOR_KEY to AttributeValue.builder().s(vendor).build()
                        )
                    )
                    .build()
            )
            val item = response.item() ?: return@withContext null
            if (item.isEmpty()) return@withContext null
            ProbedModels(
                models = item[MODELS_ATTR]?.l()?.mapNotNull { it.s() } ?: emptyList(),
                lastProbedAt = item[LAST_PROBED_ATTR]?.s()?.let { runCatching { Instant.parse(it) }.getOrNull() },
                keyFingerprint = item[KEY_FINGERPRINT_ATTR]?.s(),
                authFailed = item[AUTH_FAILED_ATTR]?.bool() ?: false
            )
        }

    suspend fun putProbed(
        customerId: String,
        vendor: String,
        models: List<String>,
        keyFingerprint: String,
        authFailed: Boolean = false
    ) = withContext(Dispatchers.IO) {
        val item = mapOf(
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
            VENDOR_KEY to AttributeValue.builder().s(vendor).build(),
            MODELS_ATTR to AttributeValue.builder()
                .l(models.map { AttributeValue.builder().s(it).build() }).build(),
            LAST_PROBED_ATTR to AttributeValue.builder().s(Instant.now().toString()).build(),
            KEY_FINGERPRINT_ATTR to AttributeValue.builder().s(keyFingerprint).build(),
            AUTH_FAILED_ATTR to AttributeValue.builder().bool(authFailed).build()
        )
        dynamoDbClient.putItem(
            PutItemRequest.builder()
                .tableName(CUSTOMER_EMBEDDING_MODELS_TABLE)
                .item(item)
                .build()
        )
        Unit
    }
}
