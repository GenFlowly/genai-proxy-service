package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_VECTOR_DB_CONFIG_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_TABLE
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

private val logger = KotlinLogging.logger {}

/**
 * The platform vector DB cluster a PAYGO customer's vectors live on: the
 * `platformClusterId` (with `platformTier`, `platformAssignedAt`) on their
 * CustomerVectorDBConfig row, and the cluster's `assignedCustomers` count on
 * its SystemApiKeys row. The encoding library makes assignments, on a
 * customer's first vector operation, with one TransactWriteItems
 * (`encoding_library.utils.platform_vector_db`); this class reads them and
 * gives them back when an account goes.
 *
 * A row holding only an assignment has no endpoint and no token: it is not
 * the customer's own vector DB, and [CustomerCredentialsRepository] reads it
 * as "none".
 */
class PlatformVectorDbAssignmentRepository(private val dynamoDbClient: DynamoDbClient) {

    /**
     * The cluster [customerId] is assigned to: one GetItem on
     * CustomerVectorDBConfig (PK customerId), projected to the assignment.
     * [consistent] when a conditional write on the row follows.
     */
    suspend fun clusterOf(customerId: String, consistent: Boolean = false): String? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(customerId)))
                .projectionExpression("#cluster")
                .expressionAttributeNames(mapOf("#cluster" to PLATFORM_CLUSTER_ID))
                .consistentRead(consistent)
                .build()
        ).item()?.get(PLATFORM_CLUSTER_ID)?.s()?.takeIf { it.isNotEmpty() }
    }

    /**
     * Removes [customerId]'s assignment and gives its cluster the customer
     * back, for account deletion once their vectors are gone: one
     * TransactWriteItems of an UpdateItem on CustomerVectorDBConfig (PK
     * customerId) removing the assignment, conditional on it naming the
     * cluster read, and an UpdateItem on SystemApiKeys (PK keyId) ADDing -1
     * to assignedCustomers, conditional on it being above 0. A count already
     * at 0 (or a cluster row gone) only removes the assignment. Returns the
     * cluster released, or null when there was no assignment. Idempotent.
     */
    suspend fun release(customerId: String): String? = withContext(Dispatchers.IO) {
        repeat(RELEASE_ATTEMPTS) {
            val clusterId = clusterOf(customerId, consistent = true) ?: return@withContext null
            try {
                dynamoDbClient.transactWriteItems(
                    TransactWriteItemsRequest.builder().transactItems(
                        TransactWriteItem.builder().update(removeAssignment(customerId, clusterId)).build(),
                        TransactWriteItem.builder().update(
                            Update.builder()
                                .tableName(SYSTEM_API_KEYS_TABLE)
                                .key(mapOf(KEY_ID to s(clusterId)))
                                .updateExpression("ADD #assigned :minusOne")
                                .conditionExpression("attribute_exists(#keyId) AND #assigned > :zero")
                                .expressionAttributeNames(mapOf("#assigned" to ASSIGNED_CUSTOMERS, "#keyId" to KEY_ID))
                                .expressionAttributeValues(mapOf(":minusOne" to n(-1), ":zero" to n(0)))
                                .build()
                        ).build(),
                    ).build()
                )
                return@withContext clusterId
            } catch (e: TransactionCanceledException) {
                val reasons = e.cancellationReasons().orEmpty().map { it.code() }
                when {
                    reasons.getOrNull(0) == CONDITIONAL_FAILURE -> Unit
                    reasons.getOrNull(1) == CONDITIONAL_FAILURE -> {
                        logger.warn { "Platform vector DB cluster $clusterId had no assigned customer to give back" }
                        try {
                            dynamoDbClient.updateItem(removeAssignment(customerId, clusterId).toUpdateItemRequest())
                            return@withContext clusterId
                        } catch (changed: ConditionalCheckFailedException) {
                            Unit
                        }
                    }
                    else -> throw e
                }
            }
        }
        error("The vector DB assignment of $customerId kept changing")
    }

    private fun removeAssignment(customerId: String, clusterId: String): Update =
        Update.builder()
            .tableName(CUSTOMER_VECTOR_DB_CONFIG_TABLE)
            .key(mapOf(CUSTOMER_ID_KEY to s(customerId)))
            .updateExpression("REMOVE #cluster, #tier, #at")
            .conditionExpression("#cluster = :cluster")
            .expressionAttributeNames(
                mapOf("#cluster" to PLATFORM_CLUSTER_ID, "#tier" to PLATFORM_TIER, "#at" to PLATFORM_ASSIGNED_AT)
            )
            .expressionAttributeValues(mapOf(":cluster" to s(clusterId)))
            .build()

    private fun Update.toUpdateItemRequest(): UpdateItemRequest =
        UpdateItemRequest.builder()
            .tableName(tableName())
            .key(key())
            .updateExpression(updateExpression())
            .conditionExpression(conditionExpression())
            .expressionAttributeNames(expressionAttributeNames())
            .expressionAttributeValues(expressionAttributeValues())
            .build()

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    private fun n(value: Long): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    companion object {
        const val PLATFORM_CLUSTER_ID = "platformClusterId"
        const val PLATFORM_TIER = "platformTier"
        const val PLATFORM_ASSIGNED_AT = "platformAssignedAt"
        private const val KEY_ID = SystemApiKeysRepository.KEY_ID
        private const val ASSIGNED_CUSTOMERS = SystemApiKeysRepository.ASSIGNED_CUSTOMERS
        private const val CONDITIONAL_FAILURE = "ConditionalCheckFailed"
        private const val RELEASE_ATTEMPTS = 3
    }
}
