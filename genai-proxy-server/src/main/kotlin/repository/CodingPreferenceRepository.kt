package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CODING_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CODING_PREFERENCE_SCOPE_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.models.api.CodingPreference
import com.genflowly.models.api.CodingScope
import com.genflowly.models.api.McpServerRef
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ReturnValue

/**
 * Data access for the CodingPreferences table: PK customerId, SK scope
 * ("chat#<conversationId>", "project#<projectId>" or "agent#<graphId>"). Every
 * read carries the account, so a preference is only ever found under its owner.
 */
class CodingPreferenceRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {
    private val serversSerializer = ListSerializer(McpServerRef.serializer())

    suspend fun get(customerId: String, scope: CodingScope, id: String): CodingPreference? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CODING_PREFERENCES_TABLE)
                .key(key(customerId, scope, id))
                .consistentRead(true)
                .build()
        ).item()
        if (item.isNullOrEmpty()) null else itemToPreference(item)
    }

    suspend fun list(customerId: String): List<CodingPreference> = withContext(Dispatchers.IO) {
        val items = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(CODING_PREFERENCES_TABLE)
                .keyConditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":c" to s(customerId)))
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(builder.build())
            items.addAll(response.items())
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        items.mapNotNull { itemToPreference(it) }
    }

    suspend fun put(customerId: String, preference: CodingPreference) = withContext(Dispatchers.IO) {
        val scope = CodingScope.fromCode(preference.scope) ?: error("unknown scope ${preference.scope}")
        val item = key(customerId, scope, preference.id) + mapOf(
            "level" to s(preference.level),
            "setBy" to s(preference.setBy),
            "setAt" to s(preference.setAt),
            "mcpServers" to s(Json.encodeToString(serversSerializer, preference.mcpServers)),
        ) + listOfNotNull(preference.updatedAt.takeIf { it.isNotBlank() }?.let { "updatedAt" to s(it) })
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CODING_PREFERENCES_TABLE).item(item).build())
        logger.info("Saved coding preference ${scope.key(preference.id)} = ${preference.level} for $customerId")
    }

    /** True when there was a preference to delete. */
    suspend fun delete(customerId: String, scope: CodingScope, id: String): Boolean = withContext(Dispatchers.IO) {
        val old = dynamoDbClient.deleteItem(
            DeleteItemRequest.builder()
                .tableName(CODING_PREFERENCES_TABLE)
                .key(key(customerId, scope, id))
                .returnValues(ReturnValue.ALL_OLD)
                .build()
        ).attributes()
        val existed = !old.isNullOrEmpty()
        if (existed) logger.info("Deleted coding preference ${scope.key(id)} for $customerId")
        existed
    }

    /**
     * Takes a removed connector or local server out of every preference of the account that
     * allows it. Returns how many preferences changed.
     */
    suspend fun removeServer(customerId: String, server: McpServerRef): Int {
        var changed = 0
        for (preference in list(customerId)) {
            if (server !in preference.mcpServers) continue
            put(customerId, preference.copy(mcpServers = preference.mcpServers - server, updatedAt = java.time.Instant.now().toString()))
            changed++
        }
        if (changed > 0) logger.info("Removed MCP server ${server.kind}:${server.id} from $changed coding preference(s) of $customerId")
        return changed
    }

    private fun key(customerId: String, scope: CodingScope, id: String) =
        mapOf(CUSTOMER_ID_KEY to s(customerId), CODING_PREFERENCE_SCOPE_KEY to s(scope.key(id)))

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun itemToPreference(item: Map<String, AttributeValue>): CodingPreference? {
        val (scope, id) = item[CODING_PREFERENCE_SCOPE_KEY]?.s()?.split("#", limit = 2)?.takeIf { it.size == 2 } ?: return null
        return CodingPreference(
            scope = scope,
            id = id,
            level = item["level"]?.s() ?: return null,
            setBy = item["setBy"]?.s() ?: "",
            setAt = item["setAt"]?.s() ?: "",
            mcpServers = item["mcpServers"]?.s()
                ?.let { runCatching { Json.decodeFromString(serversSerializer, it) }.getOrNull() }
                .orEmpty(),
            updatedAt = item["updatedAt"]?.s().orEmpty(),
        )
    }
}
