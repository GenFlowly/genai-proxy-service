package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.LOCAL_MCP_SERVERS_TABLE
import com.genflowly.DynamoDBConstants.LOCAL_MCP_SERVER_ID_KEY
import com.genflowly.models.api.LocalMcpServer
import com.genflowly.models.api.LocalMcpTool
import com.genflowly.models.api.MacRef
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for the CustomerLocalMcpServers table: PK customerId, SK serverId. Every read
 * carries the account, so a server is only ever found under its owner. An item's `devices` map,
 * {runnerId: {name, at}}, names the Macs that hold all its secrets; only [setDevice] and
 * [removeDevice] write it, so saving a server keeps it.
 */
class LocalMcpServerRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {
    private val toolsSerializer = ListSerializer(LocalMcpTool.serializer())

    suspend fun list(customerId: String): List<LocalMcpServer> = withContext(Dispatchers.IO) {
        val items = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(LOCAL_MCP_SERVERS_TABLE)
                .keyConditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":c" to s(customerId)))
                .consistentRead(true)
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(builder.build())
            items.addAll(response.items())
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        items.mapNotNull { itemToServer(it) }
    }

    suspend fun get(customerId: String, serverId: String): LocalMcpServer? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder().tableName(LOCAL_MCP_SERVERS_TABLE).key(key(customerId, serverId)).consistentRead(true).build()
        ).item()
        if (item.isNullOrEmpty()) null else itemToServer(item)
    }

    /** Creates or replaces the server; its `devices` stay as they are. */
    suspend fun put(customerId: String, server: LocalMcpServer) = withContext(Dispatchers.IO) {
        val values = buildMap {
            put("name", s(server.name))
            put("command", s(server.command))
            put("args", list(server.args))
            put("secretNames", list(server.secretNames))
            put("tools", s(Json.encodeToString(toolsSerializer, server.tools)))
            server.toolsReportedAt?.let { put("toolsReportedAt", s(it)) }
            put("createdAt", s(server.createdAt))
            put("updatedAt", s(server.updatedAt))
        }
        val names = values.keys.associateBy { "#$it" }
        val set = "SET " + values.keys.joinToString(", ") { "#$it = :$it" }
        val update = UpdateItemRequest.builder()
            .tableName(LOCAL_MCP_SERVERS_TABLE)
            .key(key(customerId, server.id))
            .updateExpression(if (server.toolsReportedAt == null) "$set REMOVE #toolsReportedAt" else set)
            .expressionAttributeNames(names + ("#toolsReportedAt" to "toolsReportedAt"))
            .expressionAttributeValues(values.mapKeys { ":${it.key}" })
        dynamoDbClient.updateItem(update.build())
        logger.info("Saved local MCP server ${server.id} for $customerId")
    }

    /**
     * Records that the Mac [deviceId], named [name], holds all of the server's secrets, as of
     * [at]. False when there's no such server.
     */
    suspend fun setDevice(customerId: String, serverId: String, deviceId: String, name: String, at: String): Boolean =
        withContext(Dispatchers.IO) {
            val device = AttributeValue.builder().m(mapOf("name" to s(name), "at" to s(at))).build()
            fun update(expression: String, condition: String, names: Map<String, String>, value: AttributeValue): Boolean = try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(LOCAL_MCP_SERVERS_TABLE)
                        .key(key(customerId, serverId))
                        .updateExpression(expression)
                        .conditionExpression(condition)
                        .expressionAttributeNames(names + mapOf("#s" to LOCAL_MCP_SERVER_ID_KEY, "#devices" to DEVICES))
                        .expressionAttributeValues(mapOf(":v" to value))
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
            val addTo = { update("SET #devices.#d = :v", "attribute_exists(#s) AND attribute_exists(#devices)", mapOf("#d" to deviceId), device) }
            // The first Mac makes the map; a Mac that loses that race adds itself to the winner's.
            addTo() ||
                update("SET #devices = :v", "attribute_exists(#s) AND attribute_not_exists(#devices)", emptyMap(), AttributeValue.builder().m(mapOf(deviceId to device)).build()) ||
                addTo()
        }

    /** Records that the Mac [deviceId] no longer holds all of the server's secrets. False when it wasn't recorded. */
    suspend fun removeDevice(customerId: String, serverId: String, deviceId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.updateItem(
                UpdateItemRequest.builder()
                    .tableName(LOCAL_MCP_SERVERS_TABLE)
                    .key(key(customerId, serverId))
                    .updateExpression("REMOVE #devices.#d")
                    .conditionExpression("attribute_exists(#devices.#d)")
                    .expressionAttributeNames(mapOf("#devices" to DEVICES, "#d" to deviceId))
                    .build()
            )
            true
        } catch (e: ConditionalCheckFailedException) {
            false
        }
    }

    /** Saves the tools the Mac app found on the server. False when there's no such server. */
    suspend fun setTools(customerId: String, serverId: String, tools: List<LocalMcpTool>, at: String): Boolean =
        withContext(Dispatchers.IO) {
            try {
                dynamoDbClient.updateItem(
                    UpdateItemRequest.builder()
                        .tableName(LOCAL_MCP_SERVERS_TABLE)
                        .key(key(customerId, serverId))
                        .updateExpression("SET tools = :t, toolsReportedAt = :at")
                        .conditionExpression("attribute_exists(#s)")
                        .expressionAttributeNames(mapOf("#s" to LOCAL_MCP_SERVER_ID_KEY))
                        .expressionAttributeValues(mapOf(":t" to s(Json.encodeToString(toolsSerializer, tools)), ":at" to s(at)))
                        .build()
                )
                true
            } catch (e: ConditionalCheckFailedException) {
                false
            }
        }

    /** True when there was a server to delete. */
    suspend fun delete(customerId: String, serverId: String): Boolean = withContext(Dispatchers.IO) {
        val old = dynamoDbClient.deleteItem(
            DeleteItemRequest.builder()
                .tableName(LOCAL_MCP_SERVERS_TABLE)
                .key(key(customerId, serverId))
                .returnValues(ReturnValue.ALL_OLD)
                .build()
        ).attributes()
        val existed = !old.isNullOrEmpty()
        if (existed) logger.info("Deleted local MCP server $serverId for $customerId")
        existed
    }

    private fun key(customerId: String, serverId: String) =
        mapOf(CUSTOMER_ID_KEY to s(customerId), LOCAL_MCP_SERVER_ID_KEY to s(serverId))

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun list(values: List<String>) = AttributeValue.builder().l(values.map { s(it) }).build()

    private fun itemToServer(item: Map<String, AttributeValue>): LocalMcpServer? {
        val id = item[LOCAL_MCP_SERVER_ID_KEY]?.s() ?: return null
        val name = item["name"]?.s() ?: return null
        val command = item["command"]?.s() ?: return null
        return LocalMcpServer(
            id = id,
            name = name,
            command = command,
            args = item["args"]?.l()?.mapNotNull { it.s() }.orEmpty(),
            secretNames = item["secretNames"]?.l()?.mapNotNull { it.s() }.orEmpty(),
            tools = item["tools"]?.s()?.let { runCatching { Json.decodeFromString(toolsSerializer, it) }.getOrNull() }.orEmpty(),
            toolsReportedAt = item["toolsReportedAt"]?.s(),
            createdAt = item["createdAt"]?.s().orEmpty(),
            updatedAt = item["updatedAt"]?.s().orEmpty(),
            macs = item[DEVICES]?.m().orEmpty()
                .mapNotNull { (id, device) -> device.m()?.get("name")?.s()?.let { MacRef(id, it) } }
                .sortedWith(compareBy({ it.name.lowercase() }, { it.id })),
        )
    }

    private companion object {
        const val DEVICES = "devices"
    }
}
