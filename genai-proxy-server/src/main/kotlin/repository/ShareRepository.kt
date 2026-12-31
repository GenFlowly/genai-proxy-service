package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CONVERSATION_ID_KEY
import com.genflowly.DynamoDBConstants.INSTRUCTION_ID_KEY
import com.genflowly.models.ShareRole
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue

data class ReceivedShare(val entityId: String, val sharedBy: String?)

/** One share of an item: who it is shared with, as what, and who added it (null on rows from before that was recorded). */
data class ShareRow(val sharedWith: String, val role: ShareRole, val sharedBy: String?)

/** An item shared with someone: as what, by whom (null on rows from before that was recorded) and when. */
data class SharedItem(val id: String, val role: ShareRole, val sharedBy: String?, val sharedAt: String)

/**
 * Data access for the SharedInstructions (generic entity shares) and
 * SharedConversations tables. Returns raw (customerId, role) share pairs —
 * PUBLIC synthesis and profile joins live in SharedUsersResolver.
 */
class ShareRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger
) {

    suspend fun shareEntityWithCustomer(entityId: String, sharedWithCustomerId: String, sharedByCustomerId: String, role: ShareRole) = withContext(Dispatchers.IO) {
        try {
            val item = withTimestamps(mapOf(
                DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(sharedWithCustomerId).build(),
                INSTRUCTION_ID_KEY to AttributeValue.builder().s(entityId).build(),
                DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY to AttributeValue.builder().s(sharedByCustomerId).build(),
                DynamoDBConstants.ENTITY_ROLE_KEY to AttributeValue.builder().s(role.name).build()
            ))

            val putReq = PutItemRequest.builder()
                .tableName(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
                .item(item)
                .build()

            dynamoDbClient.putItem(putReq)
            logger.info("Shared entity $entityId with $sharedWithCustomerId (by $sharedByCustomerId, role=$role)")
        } catch (e: Exception) {
            logger.error("Failed to share entity", e)
            throw e
        }
    }

    /** Ends [sharedWithCustomerId]'s share of [entityId]; false when they had none. */
    suspend fun unshareEntityWithCustomer(entityId: String, sharedWithCustomerId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val deleteReq = DeleteItemRequest.builder()
                .tableName(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
                .key(
                    mapOf(
                        DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(sharedWithCustomerId).build(),
                        INSTRUCTION_ID_KEY to AttributeValue.builder().s(entityId).build()
                    )
                )
                .returnValues(ReturnValue.ALL_OLD)
                .build()

            val ended = dynamoDbClient.deleteItem(deleteReq).attributes().isNotEmpty()
            if (ended) logger.info("Unshared entity $entityId with $sharedWithCustomerId")
            ended
        } catch (e: Exception) {
            logger.error("Failed to unshare entity", e)
            throw e
        }
    }

    /**
     * Every entity shared with [customerId] (PUBLIC is one here) whose id starts with [prefix], a page
     * of them read at a time: a Query on the table key.
     */
    fun itemsSharedWith(customerId: String, prefix: String): Flow<SharedItem> = flow {
        val request = QueryRequest.builder()
            .tableName(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
            .keyConditionExpression("#c = :c AND begins_with(#id, :p)")
            .projectionExpression("#id, #r, #b, #at")
            .expressionAttributeNames(
                mapOf(
                    "#c" to DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY, "#id" to INSTRUCTION_ID_KEY, "#r" to DynamoDBConstants.ENTITY_ROLE_KEY,
                    "#b" to DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY, "#at" to "createdAt",
                )
            )
            .expressionAttributeValues(
                mapOf(":c" to AttributeValue.builder().s(customerId).build(), ":p" to AttributeValue.builder().s(prefix).build())
            )
            .build()
        dynamoDbClient.queryPages(request).collect { page ->
            page.items().forEach { item ->
                emit(
                    SharedItem(
                        id = item[INSTRUCTION_ID_KEY]?.s() ?: return@forEach,
                        role = ShareRole.fromDb(item[DynamoDBConstants.ENTITY_ROLE_KEY]?.s()),
                        sharedBy = item[DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY]?.s(),
                        sharedAt = item["createdAt"]?.s().orEmpty(),
                    )
                )
            }
        }
    }

    /** Every entity share [customerId] has received, with who shared it. */
    suspend fun entitySharesWith(customerId: String): List<ReceivedShare> =
        sharesWith(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE, INSTRUCTION_ID_KEY, customerId)

    /** Every conversation share [customerId] has received, with who shared it. */
    suspend fun conversationSharesWith(customerId: String): List<ReceivedShare> =
        sharesWith(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE, CONVERSATION_ID_KEY, customerId)

    private suspend fun sharesWith(table: String, idKey: String, customerId: String): List<ReceivedShare> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(table)
                .keyConditionExpression("${DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY} = :cid")
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .build()
        ).items().mapNotNull { item ->
            item[idKey]?.s()?.let { ReceivedShare(it, item[DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY]?.s()) }
        }.toList()
    }

    /** [customerId]'s own share of an entity, or null; PUBLIC is a customer id here like any other. Read consistently: a share that ended is gone at once. */
    suspend fun getEntityShare(entityId: String, customerId: String): ShareRole? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
                .key(mapOf(
                    DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    INSTRUCTION_ID_KEY to AttributeValue.builder().s(entityId).build()
                ))
                .consistentRead(true)
                .build()
        ).item()
        if (item.isNullOrEmpty()) null else ShareRole.fromDb(item[DynamoDBConstants.ENTITY_ROLE_KEY]?.s())
    }

    /** [getEntityShare] of each of [entityIds] for each of [customerIds], in one batched read: the roles by entity, then by customer. */
    suspend fun entityShares(entityIds: Collection<String>, customerIds: Collection<String>): Map<String, Map<String, ShareRole>> = withContext(Dispatchers.IO) {
        val keys = entityIds.distinct().flatMap { entityId ->
            customerIds.distinct().map { customerId ->
                mapOf(
                    DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    INSTRUCTION_ID_KEY to AttributeValue.builder().s(entityId).build(),
                )
            }
        }
        dynamoDbClient.batchGetWithRetry(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE, keys, consistentRead = true)
            .groupBy({ it.getValue(INSTRUCTION_ID_KEY).s() }) { item ->
                item.getValue(DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY).s() to ShareRole.fromDb(item[DynamoDBConstants.ENTITY_ROLE_KEY]?.s())
            }.mapValues { (_, roles) -> roles.toMap() }
    }

    /** Raw (sharedWithCustomerId, role) pairs for an entity, role defaulting to VIEW. */
    suspend fun getSharesForEntity(entityId: String): List<Pair<String, ShareRole>> = withContext(Dispatchers.IO) {
        val request = QueryRequest.builder()
            .tableName(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
            .indexName(DynamoDBConstants.SHARED_INSTRUCTIONS_GSI_KEY)
            .keyConditionExpression("$INSTRUCTION_ID_KEY = :id")
            .expressionAttributeValues(
                mapOf(":id" to AttributeValue.builder().s(entityId).build())
            )
            .build()

        dynamoDbClient.queryAll(request).mapNotNull { item ->
            val customerId = item[DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null
            customerId to ShareRole.fromDb(item[DynamoDBConstants.ENTITY_ROLE_KEY]?.s())
        }
    }

    /** Every share of an entity, with who added each, role defaulting to VIEW. */
    suspend fun getShareRowsForEntity(entityId: String): List<ShareRow> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(DynamoDBConstants.SHARED_INSTRUCTIONS_TABLE)
                .indexName(DynamoDBConstants.SHARED_INSTRUCTIONS_GSI_KEY)
                .keyConditionExpression("$INSTRUCTION_ID_KEY = :id")
                .expressionAttributeValues(mapOf(":id" to AttributeValue.builder().s(entityId).build()))
                .build()
        ).items().mapNotNull { item -> shareRowOf(item, ShareRole.fromDb(item[DynamoDBConstants.ENTITY_ROLE_KEY]?.s())) }.toList()
    }

    suspend fun shareConversationWithCustomer(
        conversationId: String,
        sharedWithCustomerId: String,
        sharedByCustomerId: String,
        role: ShareRole
    ) = withContext(Dispatchers.IO) {
        try {
            val item = withTimestamps(mapOf(
                DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(sharedWithCustomerId).build(),
                CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build(),
                DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY to AttributeValue.builder().s(sharedByCustomerId).build(),
                DynamoDBConstants.ENTITY_ROLE_KEY to AttributeValue.builder().s(role.name).build()
            ))

            val putReq = PutItemRequest.builder()
                .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
                .item(item)
                .build()

            dynamoDbClient.putItem(putReq)
            logger.info("Shared conversation $conversationId with $sharedWithCustomerId (by $sharedByCustomerId, role=$role)")
        } catch (e: Exception) {
            logger.error("Failed to share conversation", e)
            throw e
        }
    }

    suspend fun unshareConversationWithCustomer(
        conversationId: String,
        sharedWithCustomerId: String
    ) = withContext(Dispatchers.IO) {
        try {
            val deleteReq = DeleteItemRequest.builder()
                .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
                .key(
                    mapOf(
                        DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(sharedWithCustomerId).build(),
                        CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                    )
                )
                .build()

            dynamoDbClient.deleteItem(deleteReq)
            logger.info("Unshared conversation $conversationId with $sharedWithCustomerId")
        } catch (e: Exception) {
            logger.error("Failed to unshare conversation", e)
            throw e
        }
    }

    /** Deletes every share of the conversation, read by a Query on the conversation GSI before the first delete. */
    suspend fun unshareAllConversationWithCustomer(
        conversationId: String
    ) = withContext(Dispatchers.IO) {
        try {
            val request = QueryRequest.builder()
                .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
                .indexName(DynamoDBConstants.SHARED_CONVERSATIONS_GSI_KEY)
                .keyConditionExpression("$CONVERSATION_ID_KEY = :id")
                .expressionAttributeValues(
                    mapOf(":id" to AttributeValue.builder().s(conversationId).build())
                )
                .build()

            dynamoDbClient.queryAll(request).forEach { item ->
                val sharedWithCustomerId = item[DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY]?.s()
                if (sharedWithCustomerId != null) {
                    unshareConversationWithCustomer(conversationId, sharedWithCustomerId)
                }
            }
            logger.info("Unshared all for conversation $conversationId")
        } catch (e: Exception) {
            logger.error("Failed to unshare all for conversation $conversationId", e)
            throw e
        }
    }

    /**
     * Returns (conversationId, role) pairs for every conversation shared with [customerId],
     * including any PUBLIC entries the customer inherits.
     */
    suspend fun getSharedConversationIdsForCustomer(customerId: String): List<Pair<String, ShareRole>> = withContext(Dispatchers.IO) {
        val request = QueryRequest.builder()
            .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
            .keyConditionExpression("${DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY} = :cid")
            .expressionAttributeValues(
                mapOf(":cid" to AttributeValue.builder().s(customerId).build())
            )
            .build()

        dynamoDbClient.queryAll(request).mapNotNull { item ->
            val id = item[CONVERSATION_ID_KEY]?.s()
            if (id != null) id to conversationRoleOf(item) else null
        }
    }

    /**
     * Returns the effective share role for [customerId] on [conversationId] via a direct
     * SharedConversations lookup, or null if no share exists. Does NOT consider PUBLIC —
     * callers should check PUBLIC separately.
     */
    suspend fun getConversationShare(conversationId: String, customerId: String): ShareRole? = withContext(Dispatchers.IO) {
        val request = GetItemRequest.builder()
            .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
            .key(mapOf(
                DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
            ))
            .build()
        val item = dynamoDbClient.getItem(request).item()
        if (item.isNullOrEmpty()) null
        else conversationRoleOf(item)
    }

    /** [customerId]'s direct share of [conversationId] with who added it, or null; PUBLIC is a customer id here like any other. */
    suspend fun getConversationShareRow(conversationId: String, customerId: String): ShareRow? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
                .key(mapOf(
                    DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    CONVERSATION_ID_KEY to AttributeValue.builder().s(conversationId).build()
                ))
                .build()
        ).item()
        if (item.isNullOrEmpty()) null else shareRowOf(item, conversationRoleOf(item))
    }

    /** Every share of a conversation, with who added each. */
    suspend fun getShareRowsForConversation(conversationId: String): List<ShareRow> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
                .indexName(DynamoDBConstants.SHARED_CONVERSATIONS_GSI_KEY)
                .keyConditionExpression("$CONVERSATION_ID_KEY = :id")
                .expressionAttributeValues(mapOf(":id" to AttributeValue.builder().s(conversationId).build()))
                .build()
        ).items().mapNotNull { item -> shareRowOf(item, conversationRoleOf(item)) }.toList()
    }

    /** Raw (sharedWithCustomerId, role) pairs for a conversation, role defaulting to VIEW. */
    suspend fun getSharesForConversation(conversationId: String): List<Pair<String, ShareRole>> = withContext(Dispatchers.IO) {
        val request = QueryRequest.builder()
            .tableName(DynamoDBConstants.SHARED_CONVERSATIONS_TABLE)
            .indexName(DynamoDBConstants.SHARED_CONVERSATIONS_GSI_KEY)
            .keyConditionExpression("$CONVERSATION_ID_KEY = :id")
            .expressionAttributeValues(
                mapOf(":id" to AttributeValue.builder().s(conversationId).build())
            )
            .build()

        dynamoDbClient.queryAll(request).mapNotNull { item ->
            val customerId = item[DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY]?.s() ?: return@mapNotNull null
            customerId to conversationRoleOf(item)
        }
    }

    private fun shareRowOf(item: Map<String, AttributeValue>, role: ShareRole): ShareRow? {
        val sharedWith = item[DynamoDBConstants.SHARED_WITH_CUSTOMER_ID_KEY]?.s() ?: return null
        return ShareRow(sharedWith, role, item[DynamoDBConstants.SHARED_BY_CUSTOMER_ID_KEY]?.s())
    }

    /** A conversation share's role. Ownership comes from the conversation's own row only: a share row that says OWNER reads as EDIT. */
    private fun conversationRoleOf(item: Map<String, AttributeValue>): ShareRole =
        ShareRole.fromDb(item[DynamoDBConstants.ENTITY_ROLE_KEY]?.s()).let { if (it == ShareRole.OWNER) ShareRole.EDIT else it }
}
