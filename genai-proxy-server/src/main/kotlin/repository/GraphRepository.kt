package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_GSI_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.GRAPH_LAST_USED_AT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_USAGE_COUNT_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_GSI_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_EDGES_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ENTRY_POINT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_LAYOUT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_INPUT_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_MAX_ITERATIONS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_TEMPLATE_KEY
import com.genflowly.DynamoDBConstants.LATEST_VERSION_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_NAME_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.VERSION_KEY
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.notFound
import com.genflowly.messages.refusal
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.Update
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for the CustomerGraphNodes and CustomerGraphs tables.
 * Versioning scheme (see constants.kt): version=0 is the live record;
 * version=1,2,... are immutable history snapshots.
 *
 * The version bookkeeping (next-version computation, rollback fallback-merge)
 * stays here deliberately: it is inseparable from how the rows are laid out,
 * and lifting it into GraphService would drag AttributeValue construction up
 * into the domain layer. Domain policy (ownership checks, validation,
 * response mapping) lives in GraphService.
 */
class GraphRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger
) {

    // ─── Graph Nodes ──────────────────────────────────────────────────────────

    suspend fun createCustomerGraphNode(
        customerId: String,
        nodeId: String,
        nodeType: String,
        name: String,
        config: String
    ) = withContext(Dispatchers.IO) {
        try {
            val now = Instant.now().toString()
            val baseFields = mapOf(
                NODE_TYPE_KEY to AttributeValue.builder().s(nodeType).build(),
                NODE_NAME_KEY to AttributeValue.builder().s(name).build(),
                NODE_CONFIG_KEY to AttributeValue.builder().s(config).build(),
            )
            // v=1: history snapshot (no customerId → excluded from GSI)
            val historyItem = baseFields + mapOf(
                NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                VERSION_KEY to AttributeValue.builder().n("1").build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
            )
            // v=0: current/live item with customerId for GSI
            val currentItem = baseFields + mapOf(
                NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                VERSION_KEY to AttributeValue.builder().n("0").build(),
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                LATEST_VERSION_KEY to AttributeValue.builder().n("1").build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
                "updatedAt" to AttributeValue.builder().s(now).build(),
            )
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(historyItem).build())
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(currentItem).build())
            logger.info("Created graph node $nodeId ($nodeType) v1 for customer $customerId")
        } catch (e: Exception) {
            logger.error("Failed to create graph node $nodeId for customer $customerId", e)
            throw e
        }
    }

    suspend fun updateCustomerGraphNode(
        nodeId: String,
        nodeType: String,
        name: String,
        config: String
    ): Map<String, AttributeValue> = withContext(Dispatchers.IO) {
        val current = getCustomerGraphNode(nodeId) ?: notFound(AgentMessage.AGENT_GRAPH_NODE_GONE, "nodeId" to nodeId)
        val latestVersion = current[LATEST_VERSION_KEY]?.n()?.toInt() ?: 1
        val nextVersion = latestVersion + 1
        val customerId = current[CUSTOMER_ID_KEY]?.s() ?: error("Missing customerId on node $nodeId")
        val createdAt = current["createdAt"]?.s() ?: Instant.now().toString()
        val now = Instant.now().toString()

        val baseFields = mapOf(
            NODE_TYPE_KEY to AttributeValue.builder().s(nodeType).build(),
            NODE_NAME_KEY to AttributeValue.builder().s(name).build(),
            NODE_CONFIG_KEY to AttributeValue.builder().s(config).build(),
        )
        val historyItem = baseFields + mapOf(
            NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
            VERSION_KEY to AttributeValue.builder().n(nextVersion.toString()).build(),
            "createdAt" to AttributeValue.builder().s(now).build(),
        )
        val updatedCurrent = baseFields + mapOf(
            NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
            VERSION_KEY to AttributeValue.builder().n("0").build(),
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
            LATEST_VERSION_KEY to AttributeValue.builder().n(nextVersion.toString()).build(),
            "createdAt" to AttributeValue.builder().s(createdAt).build(),
            "updatedAt" to AttributeValue.builder().s(now).build(),
        )
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(historyItem).build())
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(updatedCurrent).build())
        logger.info("Updated graph node $nodeId to v$nextVersion")
        updatedCurrent
    }

    /**
     * The live rows of [nodeIds], read by key and consistently, so a read
     * right after a commit sees its steps (the customer index can lag).
     */
    suspend fun getCustomerGraphNodes(nodeIds: Collection<String>): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            dynamoDbClient.batchGetWithRetry(
                CUSTOMER_GRAPH_NODES_TABLE,
                nodeIds.distinct().map { id ->
                    mapOf(
                        NODE_ID_KEY to AttributeValue.builder().s(id).build(),
                        VERSION_KEY to AttributeValue.builder().n("0").build(),
                    )
                },
                consistentRead = true,
            ).filterNot { it.containsKey(DELETED_AT_KEY) }
        }

    suspend fun getCustomerGraphNode(nodeId: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            try {
                val request = GetItemRequest.builder()
                    .tableName(CUSTOMER_GRAPH_NODES_TABLE)
                    .key(mapOf(
                        NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                        VERSION_KEY to AttributeValue.builder().n("0").build(),
                    ))
                    .build()
                val item = dynamoDbClient.getItem(request).item()
                if (item.isNullOrEmpty() || item.containsKey(DELETED_AT_KEY)) null else item
            } catch (e: Exception) {
                e.refusal()?.let { throw it }
                logger.error("Failed to get graph node $nodeId", e)
                null
            }
        }

    suspend fun deleteCustomerGraphNode(nodeId: String) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_GRAPH_NODES_TABLE)
                    .key(mapOf(
                        NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                        VERSION_KEY to AttributeValue.builder().n("0").build(),
                    ))
                    .updateExpression("SET #da = :now")
                    .expressionAttributeNames(mapOf("#da" to DELETED_AT_KEY))
                    .expressionAttributeValues(mapOf(":now" to AttributeValue.builder().s(Instant.now().toString()).build()))
                    .build()
            )
            logger.info("Soft-deleted graph node $nodeId")
        } catch (e: Exception) {
            logger.error("Failed to delete graph node $nodeId", e)
            throw e
        }
    }

    /** The customer's live nodes that aren't deleted, as [graphPages] reads their graphs. */
    fun nodePages(customerId: String, vararg only: String): Flow<List<Map<String, AttributeValue>>> =
        livePages(CUSTOMER_GRAPH_NODES_TABLE, CUSTOMER_GRAPH_NODES_GSI_KEY, customerId, only.toList())

    /**
     * The live rows of [nodeIds] with only their id, their owner and their type, read by key and
     * consistently as [getCustomerGraphNodes] reads them whole. An id no node can have is left out.
     */
    suspend fun nodeTypes(nodeIds: Collection<String>): List<Map<String, AttributeValue>> =
        liveRows(CUSTOMER_GRAPH_NODES_TABLE, NODE_ID_KEY, nodeIds, listOf(CUSTOMER_ID_KEY, NODE_TYPE_KEY)).filterNot { it.containsKey(DELETED_AT_KEY) }

    /** Every saved version of a node, newest first: a Query on the table key (PK nodeId, SK version); empty when the read fails. */
    suspend fun getCustomerGraphNodeVersions(nodeId: String): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.queryAll(
                    QueryRequest.builder()
                        .tableName(CUSTOMER_GRAPH_NODES_TABLE)
                        .keyConditionExpression("#nid = :nid AND #v > :zero")
                        .expressionAttributeNames(mapOf("#nid" to NODE_ID_KEY, "#v" to VERSION_KEY))
                        .expressionAttributeValues(mapOf(
                            ":nid" to AttributeValue.builder().s(nodeId).build(),
                            ":zero" to AttributeValue.builder().n("0").build(),
                        ))
                        .scanIndexForward(false)
                        .build()
                )
            } catch (e: Exception) {
                logger.error("Failed to get versions for graph node $nodeId", e)
                emptyList()
            }
        }

    suspend fun rollbackCustomerGraphNode(nodeId: String, toVersion: Int): Map<String, AttributeValue> =
        withContext(Dispatchers.IO) {
            val target = dynamoDbClient.getItem(
                GetItemRequest.builder()
                    .tableName(CUSTOMER_GRAPH_NODES_TABLE)
                    .key(mapOf(
                        NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                        VERSION_KEY to AttributeValue.builder().n(toVersion.toString()).build(),
                    ))
                    .build()
            ).item()
            require(!target.isNullOrEmpty()) { "Version $toVersion not found for node $nodeId" }

            val current = getCustomerGraphNode(nodeId) ?: error("Graph node $nodeId not found")
            val latestVersion = (current[LATEST_VERSION_KEY]?.n()?.toInt() ?: 0) + 1
            val customerId = current[CUSTOMER_ID_KEY]?.s() ?: error("Missing customerId on node $nodeId")
            val now = Instant.now().toString()

            val restoredFields = mapOf(
                NODE_TYPE_KEY to (target[NODE_TYPE_KEY] ?: current[NODE_TYPE_KEY]!!),
                NODE_NAME_KEY to (target[NODE_NAME_KEY] ?: current[NODE_NAME_KEY]!!),
                NODE_CONFIG_KEY to (target[NODE_CONFIG_KEY] ?: current[NODE_CONFIG_KEY]!!),
            )
            val historyItem = restoredFields + mapOf(
                NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                VERSION_KEY to AttributeValue.builder().n(latestVersion.toString()).build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
            )
            val updatedCurrent = restoredFields + mapOf(
                NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                VERSION_KEY to AttributeValue.builder().n("0").build(),
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                LATEST_VERSION_KEY to AttributeValue.builder().n(latestVersion.toString()).build(),
                "createdAt" to AttributeValue.builder().s(current["createdAt"]?.s() ?: now).build(),
                "updatedAt" to AttributeValue.builder().s(now).build(),
            )
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(historyItem).build())
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(updatedCurrent).build())
            logger.info("Rolled back graph node $nodeId to v$toVersion (new snapshot v$latestVersion)")
            updatedCurrent
        }

    // ─── Graphs ───────────────────────────────────────────────────────────────

    suspend fun createCustomerGraph(
        customerId: String,
        graphId: String,
        name: String,
        isDefault: Boolean,
        nodeIds: List<String>,
        edges: String,
        entryPoint: String,
        maxIterations: Int = 10,
        layout: String? = null,
        category: String? = null,
        inputName: String? = null,
    ) = withContext(Dispatchers.IO) {
        try {
            val now = Instant.now().toString()
            val baseFields = graphBaseFields(name, isDefault, nodeIds, edges, entryPoint, maxIterations, layout, category, inputName)
            val historyItem = baseFields + mapOf(
                GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                VERSION_KEY to AttributeValue.builder().n("1").build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
            )
            val currentItem = baseFields + mapOf(
                GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                VERSION_KEY to AttributeValue.builder().n("0").build(),
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                LATEST_VERSION_KEY to AttributeValue.builder().n("1").build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
                "updatedAt" to AttributeValue.builder().s(now).build(),
            )
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(historyItem).build())
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(currentItem).build())
            logger.info("Created graph $graphId ($name) v1 for customer $customerId")
        } catch (e: Exception) {
            logger.error("Failed to create graph $graphId for customer $customerId", e)
            throw e
        }
    }

    /**
     * Seeder variant of [createCustomerGraph]: the LIVE (v=0) row is written
     * with a conditional create, so concurrent instances seeding the same
     * deterministic graphId race harmlessly — exactly one writes, the rest
     * return false and create nothing. The v=1 snapshot is written only by the
     * winner, after the live row succeeded.
     */
    suspend fun createCustomerGraphIfAbsent(
        customerId: String,
        graphId: String,
        name: String,
        isDefault: Boolean,
        nodeIds: List<String>,
        edges: String,
        entryPoint: String,
        maxIterations: Int = 10,
        layout: String? = null,
        category: String? = null,
        inputName: String? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val now = Instant.now().toString()
        val baseFields = graphBaseFields(name, isDefault, nodeIds, edges, entryPoint, maxIterations, layout, category, inputName)
        val currentItem = baseFields + mapOf(
            GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
            VERSION_KEY to AttributeValue.builder().n("0").build(),
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
            LATEST_VERSION_KEY to AttributeValue.builder().n("1").build(),
            "createdAt" to AttributeValue.builder().s(now).build(),
            "updatedAt" to AttributeValue.builder().s(now).build(),
        )
        try {
            dynamoDbClient.putItem(
                PutItemRequest.builder()
                    .tableName(CUSTOMER_GRAPHS_TABLE)
                    .item(currentItem)
                    .conditionExpression("attribute_not_exists(#gid)")
                    .expressionAttributeNames(mapOf("#gid" to GRAPH_ID_KEY))
                    .build()
            )
        } catch (e: software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException) {
            return@withContext false
        }
        val historyItem = baseFields + mapOf(
            GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
            VERSION_KEY to AttributeValue.builder().n("1").build(),
            "createdAt" to AttributeValue.builder().s(now).build(),
        )
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(historyItem).build())
        logger.info("Created graph $graphId ($name) v1 for customer $customerId (conditional)")
        true
    }

    private fun graphBaseFields(
        name: String,
        isDefault: Boolean,
        nodeIds: List<String>,
        edges: String,
        entryPoint: String,
        maxIterations: Int,
        layout: String?,
        category: String?,
        inputName: String?,
    ): Map<String, AttributeValue> {
        val nodeIdAttrList = nodeIds.map { AttributeValue.builder().s(it).build() }
        return mapOf(
            GRAPH_NAME_KEY to AttributeValue.builder().s(name).build(),
            GRAPH_IS_DEFAULT_KEY to AttributeValue.builder().bool(isDefault).build(),
            GRAPH_NODE_IDS_KEY to AttributeValue.builder().l(nodeIdAttrList).build(),
            GRAPH_EDGES_KEY to AttributeValue.builder().s(edges).build(),
            GRAPH_ENTRY_POINT_KEY to AttributeValue.builder().s(entryPoint).build(),
            GRAPH_MAX_ITERATIONS_KEY to AttributeValue.builder().n(maxIterations.toString()).build(),
        ) +
            (layout?.let { mapOf(GRAPH_LAYOUT_KEY to AttributeValue.builder().s(it).build()) } ?: emptyMap()) +
            (category?.let { mapOf(GRAPH_CATEGORY_KEY to AttributeValue.builder().s(it).build()) } ?: emptyMap()) +
            (inputName?.let { mapOf(GRAPH_INPUT_NAME_KEY to AttributeValue.builder().s(it).build()) } ?: emptyMap())
    }

    /** One customer's use of one agent. */
    data class AgentUsage(val count: Long, val lastUsedAt: String?)

    /**
     * One more chat turn ran this agent for this customer: an atomic ADD on the
     * customer's own row, so concurrent turns never lose a count and a System
     * agent's use is never shared between customers.
     */
    suspend fun recordAgentUse(customerId: String, graphId: String, at: Instant = Instant.now()) {
        withContext(Dispatchers.IO) {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_AGENT_USAGE_TABLE)
                    .key(mapOf(
                        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                        GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                    ))
                    .updateExpression("ADD #count :one SET #last = :at")
                    .expressionAttributeNames(mapOf("#count" to GRAPH_USAGE_COUNT_KEY, "#last" to GRAPH_LAST_USED_AT_KEY))
                    .expressionAttributeValues(mapOf(
                        ":one" to AttributeValue.builder().n("1").build(),
                        ":at" to AttributeValue.builder().s(at.toString()).build(),
                    ))
                    .build()
            )
        }
    }

    /** The customer's use of every agent they have run, by graphId. */
    suspend fun agentUsage(customerId: String): Map<String, AgentUsage> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryPaginator(
            QueryRequest.builder()
                .tableName(CUSTOMER_AGENT_USAGE_TABLE)
                .keyConditionExpression("#cid = :cid")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .build()
        ).items().associate { (it[GRAPH_ID_KEY]?.s() ?: "") to usageFrom(it) }
    }

    /** The customer's use of one agent; null when they never ran it. */
    suspend fun agentUsage(customerId: String, graphId: String): AgentUsage? = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_AGENT_USAGE_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                ))
                .build()
        ).item()?.takeIf { it.isNotEmpty() }?.let(::usageFrom)
    }

    private fun usageFrom(item: Map<String, AttributeValue>) =
        AgentUsage(item[GRAPH_USAGE_COUNT_KEY]?.n()?.toLongOrNull() ?: 0, item[GRAPH_LAST_USED_AT_KEY]?.s())

    /** A template's mark, kept on the live record when it is rewritten (an admin edit, a rollback). */
    private fun templateOf(current: Map<String, AttributeValue>): Map<String, AttributeValue> =
        current[GRAPH_TEMPLATE_KEY]?.let { mapOf(GRAPH_TEMPLATE_KEY to it) }.orEmpty()

    suspend fun updateCustomerGraph(
        graphId: String,
        name: String,
        isDefault: Boolean,
        nodeIds: List<String>,
        edges: String,
        entryPoint: String,
        maxIterations: Int,
        layout: String? = null,
        category: String? = null,
        inputName: String? = null,
    ): Map<String, AttributeValue> = withContext(Dispatchers.IO) {
        val current = getCustomerGraph(graphId) ?: notFound(AgentMessage.AGENT_GRAPH_GONE, "graphId" to graphId)
        val latestVersion = current[LATEST_VERSION_KEY]?.n()?.toInt() ?: 1
        val nextVersion = latestVersion + 1
        val customerId = current[CUSTOMER_ID_KEY]?.s() ?: error("Missing customerId on graph $graphId")
        val createdAt = current["createdAt"]?.s() ?: Instant.now().toString()
        val now = Instant.now().toString()

        // layout/category/inputName=null keeps the stored value (callers pass them only when changed); inputName "" clears it
        val mergedLayout = layout ?: current[GRAPH_LAYOUT_KEY]?.s()
        val mergedCategory = category ?: current[GRAPH_CATEGORY_KEY]?.s()
        val mergedInputName = if (inputName == null) current[GRAPH_INPUT_NAME_KEY]?.s() else inputName.ifEmpty { null }
        val baseFields = graphBaseFields(name, isDefault, nodeIds, edges, entryPoint, maxIterations, mergedLayout, mergedCategory, mergedInputName)
        val historyItem = baseFields + mapOf(
            GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
            VERSION_KEY to AttributeValue.builder().n(nextVersion.toString()).build(),
            "createdAt" to AttributeValue.builder().s(now).build(),
        )
        val updatedCurrent = baseFields + templateOf(current) + mapOf(
            GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
            VERSION_KEY to AttributeValue.builder().n("0").build(),
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
            LATEST_VERSION_KEY to AttributeValue.builder().n(nextVersion.toString()).build(),
            "createdAt" to AttributeValue.builder().s(createdAt).build(),
            "updatedAt" to AttributeValue.builder().s(now).build(),
        )
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(historyItem).build())
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(updatedCurrent).build())
        logger.info("Updated graph $graphId to v$nextVersion")
        updatedCurrent
    }

    suspend fun getCustomerGraph(graphId: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            try {
                val request = GetItemRequest.builder()
                    .tableName(CUSTOMER_GRAPHS_TABLE)
                    .key(mapOf(
                        GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                        VERSION_KEY to AttributeValue.builder().n("0").build(),
                    ))
                    .build()
                val item = dynamoDbClient.getItem(request).item()
                if (item.isNullOrEmpty() || item.containsKey(DELETED_AT_KEY)) null else item
            } catch (e: Exception) {
                e.refusal()?.let { throw it }
                logger.error("Failed to get graph $graphId", e)
                null
            }
        }

    suspend fun deleteCustomerGraph(graphId: String) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_GRAPHS_TABLE)
                    .key(mapOf(
                        GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                        VERSION_KEY to AttributeValue.builder().n("0").build(),
                    ))
                    .updateExpression("SET #da = :now")
                    .expressionAttributeNames(mapOf("#da" to DELETED_AT_KEY))
                    .expressionAttributeValues(mapOf(":now" to AttributeValue.builder().s(Instant.now().toString()).build()))
                    .build()
            )
            logger.info("Soft-deleted graph $graphId")
        } catch (e: Exception) {
            logger.error("Failed to delete graph $graphId", e)
            throw e
        }
    }

    /**
     * The customer's live (v=0) graphs that aren't deleted, a page of [CUSTOMER_GRAPHS_GSI_KEY] (at
     * most 1 MB of whole rows) at a time, oldest first, with [only] these attributes or, without any
     * named, whole. A failed read throws, so nobody takes some of them for all.
     */
    fun graphPages(customerId: String, vararg only: String): Flow<List<Map<String, AttributeValue>>> =
        livePages(CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPHS_GSI_KEY, customerId, only.toList())

    /** Every graph of the customer, deleted ones too, as the sync finds them: its id, its number, when it was deleted and the Mac's own id of it. */
    fun syncedGraphPages(customerId: String): Flow<List<Map<String, AttributeValue>>> = livePages(
        CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPHS_GSI_KEY, customerId,
        listOf(GRAPH_ID_KEY, DynamoDBConstants.SYNC_SEQ_KEY, DELETED_AT_KEY, DynamoDBConstants.GRAPH_SYNC_CLIENT_ID_KEY), deletedToo = true,
    )

    /** The rows of those of [graphIds] that are [customerId]'s, deleted ones too, without their edges and layout, read consistently. */
    suspend fun graphHeads(customerId: String, graphIds: Collection<String>): List<Map<String, AttributeValue>> = liveRows(
        CUSTOMER_GRAPHS_TABLE, GRAPH_ID_KEY, graphIds,
        listOf(CUSTOMER_ID_KEY, GRAPH_CATEGORY_KEY, GRAPH_NODE_IDS_KEY, DynamoDBConstants.GRAPH_SYNC_CLIENT_ID_KEY, "createdAt", "updatedAt"),
    ).filter { it[CUSTOMER_ID_KEY]?.s() == customerId }

    private fun livePages(
        table: String, index: String, customerId: String, only: List<String>, deletedToo: Boolean = false,
    ): Flow<List<Map<String, AttributeValue>>> {
        val aliases = only.withIndex().associate { (i, name) -> "#p$i" to name }
        val request = QueryRequest.builder().tableName(table).indexName(index)
            .keyConditionExpression("#cid = :cid")
            .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY) + (if (deletedToo) emptyMap() else mapOf("#da" to DELETED_AT_KEY)) + aliases)
            .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
        if (!deletedToo) request.filterExpression("attribute_not_exists(#da)")
        if (aliases.isNotEmpty()) request.projectionExpression(aliases.keys.joinToString())
        return dynamoDbClient.queryPages(request.build()).map { it.items() }
    }

    /** The live (v=0) rows of [ids], deleted ones included, with [only] these attributes, their key and when they were deleted. */
    private suspend fun liveRows(table: String, idKey: String, ids: Collection<String>, only: List<String>): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            val aliases = (listOf(idKey, DELETED_AT_KEY) + only).withIndex().associate { (i, name) -> "#p$i" to name }
            dynamoDbClient.batchGetWithRetry(
                table,
                ids.filter { it.isNotBlank() && it.length <= MAX_ID_CHARS }.distinct().map { id ->
                    mapOf(idKey to AttributeValue.builder().s(id).build(), VERSION_KEY to AttributeValue.builder().n("0").build())
                },
                projectionExpression = aliases.keys.joinToString(),
                expressionAttributeNames = aliases,
                consistentRead = true,
            )
        }

    /**
     * The customer's default graph that is not deleted, the oldest when several
     * say they are: a Query on [CUSTOMER_GRAPHS_GSI_KEY] (PK customerId, SK
     * createdAt), which holds live (v=0) rows only. Null when there is none, or
     * when the read fails.
     */
    suspend fun getDefaultCustomerGraph(customerId: String): Map<String, AttributeValue>? =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.queryFirst(
                    QueryRequest.builder()
                        .tableName(CUSTOMER_GRAPHS_TABLE)
                        .indexName(CUSTOMER_GRAPHS_GSI_KEY)
                        .keyConditionExpression("#cid = :cid")
                        .filterExpression("#isDefault = :true AND attribute_not_exists(#da)")
                        .expressionAttributeNames(mapOf(
                            "#cid" to CUSTOMER_ID_KEY,
                            "#isDefault" to GRAPH_IS_DEFAULT_KEY,
                            "#da" to DELETED_AT_KEY,
                        ))
                        .expressionAttributeValues(mapOf(
                            ":cid" to AttributeValue.builder().s(customerId).build(),
                            ":true" to AttributeValue.builder().bool(true).build(),
                        ))
                        .build(),
                    count = 1
                ).firstOrNull()
            } catch (e: Exception) {
                e.refusal()?.let { throw it }
                logger.error("Failed to get default graph for customer $customerId", e)
                null
            }
        }

    /**
     * Stamps the category on a live (v=0) graph row. Used when an admin maps a
     * graph to a request type — the mapping is authoritative about what the
     * agent powers, so its category follows.
     */
    suspend fun setGraphCategory(graphId: String, category: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf(
                    GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #cat = :cat")
                .expressionAttributeNames(mapOf("#cat" to GRAPH_CATEGORY_KEY))
                .expressionAttributeValues(mapOf(":cat" to AttributeValue.builder().s(category).build()))
                .build()
        )
        logger.info("Set graph $graphId category to $category")
    }

    /** Keeps the Mac app's own id of a live (v=0) graph it created offline, so a later push finds it. */
    suspend fun setGraphSyncClientId(graphId: String, clientId: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf(
                    GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #sc = :sc")
                .conditionExpression("attribute_exists(#id)")
                .expressionAttributeNames(mapOf("#sc" to DynamoDBConstants.GRAPH_SYNC_CLIENT_ID_KEY, "#id" to GRAPH_ID_KEY))
                .expressionAttributeValues(mapOf(":sc" to AttributeValue.builder().s(clientId).build()))
                .build()
        )
        Unit
    }

    /** The write that numbers a live (v=0) graph row for the Mac app's sync, for BuildSyncSequenceRepository.allocate. */
    fun syncStamp(graphId: String, seq: Long): TransactWriteItem =
        TransactWriteItem.builder().update(
            Update.builder()
                .tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf(
                    GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #ss = :seq")
                .conditionExpression("attribute_exists(#id)")
                .expressionAttributeNames(mapOf("#ss" to DynamoDBConstants.SYNC_SEQ_KEY, "#id" to GRAPH_ID_KEY))
                .expressionAttributeValues(mapOf(":seq" to AttributeValue.builder().n(seq.toString()).build()))
                .build()
        ).build()

    /** Marks a live (v=0) System graph as imported from the bundled template [file]. */
    suspend fun setGraphTemplate(graphId: String, file: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf(
                    GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #t = :t")
                .expressionAttributeNames(mapOf("#t" to GRAPH_TEMPLATE_KEY))
                .expressionAttributeValues(mapOf(":t" to AttributeValue.builder().s(file).build()))
                .build()
        )
        logger.info("Marked graph $graphId as the template from $file")
    }

    /**
     * Re-owns a live (v=0) graph row. Used when an admin maps a graph into the
     * global request-agent map: the graph becomes System infrastructure. The
     * sparse customerIdIndex GSI follows the attribute automatically.
     */
    suspend fun transferGraphOwnership(graphId: String, newOwner: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_GRAPHS_TABLE)
                .key(mapOf(
                    GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #cid = :owner")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":owner" to AttributeValue.builder().s(newOwner).build()))
                .build()
        )
        logger.info("Transferred graph $graphId ownership to $newOwner")
    }

    /** Node counterpart of [transferGraphOwnership]. */
    suspend fun transferNodeOwnership(nodeId: String, newOwner: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_GRAPH_NODES_TABLE)
                .key(mapOf(
                    NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #cid = :owner")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":owner" to AttributeValue.builder().s(newOwner).build()))
                .build()
        )
        logger.info("Transferred node $nodeId ownership to $newOwner")
    }

    /** Every saved version of a graph, newest first: a Query on the table key (PK graphId, SK version); empty when the read fails. */
    suspend fun getCustomerGraphVersions(graphId: String): List<Map<String, AttributeValue>> =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.queryAll(
                    QueryRequest.builder()
                        .tableName(CUSTOMER_GRAPHS_TABLE)
                        .keyConditionExpression("#gid = :gid AND #v > :zero")
                        .expressionAttributeNames(mapOf("#gid" to GRAPH_ID_KEY, "#v" to VERSION_KEY))
                        .expressionAttributeValues(mapOf(
                            ":gid" to AttributeValue.builder().s(graphId).build(),
                            ":zero" to AttributeValue.builder().n("0").build(),
                        ))
                        .scanIndexForward(false)
                        .build()
                )
            } catch (e: Exception) {
                logger.error("Failed to get versions for graph $graphId", e)
                emptyList()
            }
        }

    suspend fun rollbackCustomerGraph(graphId: String, toVersion: Int): Map<String, AttributeValue> =
        withContext(Dispatchers.IO) {
            val target = dynamoDbClient.getItem(
                GetItemRequest.builder()
                    .tableName(CUSTOMER_GRAPHS_TABLE)
                    .key(mapOf(
                        GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                        VERSION_KEY to AttributeValue.builder().n(toVersion.toString()).build(),
                    ))
                    .build()
            ).item()
            require(!target.isNullOrEmpty()) { "Version $toVersion not found for graph $graphId" }

            val current = getCustomerGraph(graphId) ?: error("Graph $graphId not found")
            val latestVersion = (current[LATEST_VERSION_KEY]?.n()?.toInt() ?: 0) + 1
            val customerId = current[CUSTOMER_ID_KEY]?.s() ?: error("Missing customerId on graph $graphId")
            val now = Instant.now().toString()

            val restoredFields = listOf(
                GRAPH_NAME_KEY, GRAPH_IS_DEFAULT_KEY, GRAPH_NODE_IDS_KEY,
                GRAPH_EDGES_KEY, GRAPH_ENTRY_POINT_KEY, GRAPH_MAX_ITERATIONS_KEY,
                GRAPH_LAYOUT_KEY, GRAPH_INPUT_NAME_KEY
            ).mapNotNull { key -> target[key]?.let { key to it } }.toMap() +
                // Category survives rollback to a pre-category snapshot: fall back
                // to the live row's value rather than silently dropping it.
                listOfNotNull(
                    (target[GRAPH_CATEGORY_KEY] ?: current[GRAPH_CATEGORY_KEY])
                        ?.let { GRAPH_CATEGORY_KEY to it }
                ).toMap()

            val historyItem = restoredFields + mapOf(
                GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                VERSION_KEY to AttributeValue.builder().n(latestVersion.toString()).build(),
                "createdAt" to AttributeValue.builder().s(now).build(),
            )
            val updatedCurrent = restoredFields + templateOf(current) + mapOf(
                GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
                VERSION_KEY to AttributeValue.builder().n("0").build(),
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                LATEST_VERSION_KEY to AttributeValue.builder().n(latestVersion.toString()).build(),
                "createdAt" to AttributeValue.builder().s(current["createdAt"]?.s() ?: now).build(),
                "updatedAt" to AttributeValue.builder().s(now).build(),
            )
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(historyItem).build())
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(updatedCurrent).build())
            logger.info("Rolled back graph $graphId to v$toVersion (new snapshot v$latestVersion)")
            updatedCurrent
        }

    private companion object {
        /** Longer than any id made here; a caller's own text can stand where an id is expected. */
        const val MAX_ID_CHARS = 128
    }
}
