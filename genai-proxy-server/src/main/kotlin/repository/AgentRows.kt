package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.DELETED_AT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_EDGES_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ENTRY_POINT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_INPUT_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_LAYOUT_KEY
import com.genflowly.DynamoDBConstants.GRAPH_MAX_ITERATIONS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NAME_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.GRAPH_SYNC_CLIENT_ID_KEY
import com.genflowly.DynamoDBConstants.LATEST_VERSION_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_NAME_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.SYNC_UPDATED_AT_KEY
import com.genflowly.DynamoDBConstants.VERSION_KEY
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.Update

/**
 * A committed agent's live rows in CustomerGraphs and CustomerGraphNodes,
 * as writes for the transaction that commits its version
 * ([EntityVersionRepository.commitVersion]).
 */
object AgentRows {

    /**
     * A step's live row as committed in agent [version]: a new step (refused
     * when the id is taken) or an [ownerId]'s existing one.
     */
    fun nodeRowPut(
        ownerId: String,
        nodeId: String,
        nodeType: String,
        name: String,
        config: String,
        version: Int,
        createdAt: String?,
        now: String,
    ): TransactWriteItem {
        val item = mapOf(
            NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
            VERSION_KEY to AttributeValue.builder().n("0").build(),
            CUSTOMER_ID_KEY to AttributeValue.builder().s(ownerId).build(),
            NODE_TYPE_KEY to AttributeValue.builder().s(nodeType).build(),
            NODE_NAME_KEY to AttributeValue.builder().s(name).build(),
            NODE_CONFIG_KEY to AttributeValue.builder().s(config).build(),
            LATEST_VERSION_KEY to AttributeValue.builder().n(version.toString()).build(),
            "createdAt" to AttributeValue.builder().s(createdAt ?: now).build(),
            "updatedAt" to AttributeValue.builder().s(now).build(),
        )
        val put = Put.builder().tableName(CUSTOMER_GRAPH_NODES_TABLE).item(item)
        if (createdAt == null) {
            put.conditionExpression("attribute_not_exists(#id)").expressionAttributeNames(mapOf("#id" to NODE_ID_KEY))
        } else {
            put.conditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":c" to AttributeValue.builder().s(ownerId).build()))
        }
        return TransactWriteItem.builder().put(put.build()).build()
    }

    /** Soft-deletes an [ownerId]'s step that a committed version no longer has. */
    fun nodeRowRemove(ownerId: String, nodeId: String, now: String): TransactWriteItem =
        TransactWriteItem.builder().update(
            Update.builder()
                .tableName(CUSTOMER_GRAPH_NODES_TABLE)
                .key(mapOf(
                    NODE_ID_KEY to AttributeValue.builder().s(nodeId).build(),
                    VERSION_KEY to AttributeValue.builder().n("0").build(),
                ))
                .updateExpression("SET #da = :now")
                .conditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#da" to DELETED_AT_KEY, "#c" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(
                    ":now" to AttributeValue.builder().s(now).build(),
                    ":c" to AttributeValue.builder().s(ownerId).build(),
                ))
                .build()
        ).build()

    /**
     * The agent's live row as committed in [version], keeping the attributes
     * of [current] it doesn't set (a template's mark). Refused when the agent
     * moved past [current]'s version, or, for a new agent, when the id is taken.
     * [syncClientId] is the Mac's own id of an agent it made, by which a later push finds it.
     */
    fun graphRowPut(
        current: Map<String, AttributeValue>?,
        graphId: String,
        ownerId: String,
        name: String,
        isDefault: Boolean,
        nodeIds: List<String>,
        edges: String,
        entryPoint: String,
        maxIterations: Int,
        layout: String?,
        category: String?,
        inputName: String?,
        version: Int,
        now: String,
        syncClientId: String? = null,
        syncUpdatedAt: String? = null,
    ): TransactWriteItem {
        val kept = current.orEmpty() - setOf(GRAPH_LAYOUT_KEY, GRAPH_CATEGORY_KEY, GRAPH_INPUT_NAME_KEY, DELETED_AT_KEY, SYNC_UPDATED_AT_KEY)
        val item = kept + baseFields(name, isDefault, nodeIds, edges, entryPoint, maxIterations, layout, category, inputName) + mapOf(
            GRAPH_ID_KEY to AttributeValue.builder().s(graphId).build(),
            VERSION_KEY to AttributeValue.builder().n("0").build(),
            CUSTOMER_ID_KEY to AttributeValue.builder().s(ownerId).build(),
            LATEST_VERSION_KEY to AttributeValue.builder().n(version.toString()).build(),
            "createdAt" to (current?.get("createdAt") ?: AttributeValue.builder().s(now).build()),
            "updatedAt" to AttributeValue.builder().s(now).build(),
        ) + listOfNotNull(
            syncClientId?.let { GRAPH_SYNC_CLIENT_ID_KEY to AttributeValue.builder().s(it).build() },
            syncUpdatedAt?.let { SYNC_UPDATED_AT_KEY to AttributeValue.builder().s(it).build() },
        )
        val put = Put.builder().tableName(CUSTOMER_GRAPHS_TABLE).item(item)
        val latest = current?.get(LATEST_VERSION_KEY)
        when {
            current == null ->
                put.conditionExpression("attribute_not_exists(#id)").expressionAttributeNames(mapOf("#id" to GRAPH_ID_KEY))
            latest == null ->
                put.conditionExpression("attribute_exists(#id) AND attribute_not_exists(#lv) AND attribute_not_exists(#da)")
                    .expressionAttributeNames(mapOf("#id" to GRAPH_ID_KEY, "#lv" to LATEST_VERSION_KEY, "#da" to DELETED_AT_KEY))
            else ->
                put.conditionExpression("#lv = :lv AND attribute_not_exists(#da)")
                    .expressionAttributeNames(mapOf("#lv" to LATEST_VERSION_KEY, "#da" to DELETED_AT_KEY))
                    .expressionAttributeValues(mapOf(":lv" to latest))
        }
        return TransactWriteItem.builder().put(put.build()).build()
    }

    private fun baseFields(
        name: String,
        isDefault: Boolean,
        nodeIds: List<String>,
        edges: String,
        entryPoint: String,
        maxIterations: Int,
        layout: String?,
        category: String?,
        inputName: String?,
    ): Map<String, AttributeValue> = mapOf(
        GRAPH_NAME_KEY to AttributeValue.builder().s(name).build(),
        GRAPH_IS_DEFAULT_KEY to AttributeValue.builder().bool(isDefault).build(),
        GRAPH_NODE_IDS_KEY to AttributeValue.builder().l(nodeIds.map { AttributeValue.builder().s(it).build() }).build(),
        GRAPH_EDGES_KEY to AttributeValue.builder().s(edges).build(),
        GRAPH_ENTRY_POINT_KEY to AttributeValue.builder().s(entryPoint).build(),
        GRAPH_MAX_ITERATIONS_KEY to AttributeValue.builder().n(maxIterations.toString()).build(),
    ) +
        (layout?.let { mapOf(GRAPH_LAYOUT_KEY to AttributeValue.builder().s(it).build()) } ?: emptyMap()) +
        (category?.let { mapOf(GRAPH_CATEGORY_KEY to AttributeValue.builder().s(it).build()) } ?: emptyMap()) +
        (inputName?.let { mapOf(GRAPH_INPUT_NAME_KEY to AttributeValue.builder().s(it).build()) } ?: emptyMap())
}
