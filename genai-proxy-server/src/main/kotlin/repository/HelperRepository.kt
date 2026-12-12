package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_HELPERS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.HELPER_ID_KEY
import com.genflowly.models.api.Helper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest

/**
 * Data access for the CustomerHelpers table: PK customerId ("System" for the
 * built-ins), SK helperId. Every read carries the account, so a helper is
 * only ever found under its owner.
 */
class HelperRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {

    suspend fun listHelpers(ownerId: String): List<Helper> = withContext(Dispatchers.IO) {
        val items = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(CUSTOMER_HELPERS_TABLE)
                .keyConditionExpression("#c = :c")
                .expressionAttributeNames(mapOf("#c" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":c" to s(ownerId)))
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(builder.build())
            items.addAll(response.items())
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        items.mapNotNull { itemToHelper(it) }
    }

    suspend fun getHelper(ownerId: String, helperId: String): Helper? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_HELPERS_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(ownerId), HELPER_ID_KEY to s(helperId)))
                .build()
        ).item()
        if (item.isNullOrEmpty()) null else itemToHelper(item)
    }

    suspend fun putHelper(ownerId: String, helper: Helper) = withContext(Dispatchers.IO) {
        val item = buildMap {
            put(CUSTOMER_ID_KEY, s(ownerId))
            put(HELPER_ID_KEY, s(helper.id))
            put("name", s(helper.name))
            put("description", s(helper.description))
            helper.prompt?.let { put("prompt", s(it)) }
            helper.instructionId?.let { put("instructionId", s(it)) }
            helper.instructionVersion?.let { put("instructionVersion", n(it)) }
            helper.vendor?.let { put("vendor", s(it)) }
            helper.model?.let { put("model", s(it)) }
            put("tools", AttributeValue.builder().l(helper.tools.map { s(it) }).build())
            helper.maxRounds?.let { put("maxRounds", n(it)) }
            helper.maxTurnTokens?.let { put("maxTurnTokens", n(it)) }
            helper.createdAt?.let { put("createdAt", s(it)) }
            helper.updatedAt?.let { put("updatedAt", s(it)) }
        }
        dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_HELPERS_TABLE).item(item).build())
        logger.info("Saved helper ${helper.id} ('${helper.name}') for $ownerId")
    }

    suspend fun deleteHelper(ownerId: String, helperId: String) = withContext(Dispatchers.IO) {
        dynamoDbClient.deleteItem(
            DeleteItemRequest.builder()
                .tableName(CUSTOMER_HELPERS_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(ownerId), HELPER_ID_KEY to s(helperId)))
                .build()
        )
        logger.info("Deleted helper $helperId for $ownerId")
    }

    private fun s(v: String) = AttributeValue.builder().s(v).build()
    private fun n(v: Int) = AttributeValue.builder().n(v.toString()).build()

    private fun itemToHelper(item: Map<String, AttributeValue>): Helper? {
        val id = item[HELPER_ID_KEY]?.s() ?: return null
        val name = item["name"]?.s() ?: return null
        return Helper(
            id = id,
            name = name,
            description = item["description"]?.s() ?: "",
            prompt = item["prompt"]?.s(),
            instructionId = item["instructionId"]?.s(),
            instructionVersion = item["instructionVersion"]?.n()?.toIntOrNull(),
            vendor = item["vendor"]?.s(),
            model = item["model"]?.s(),
            tools = item["tools"]?.l()?.mapNotNull { it.s() } ?: emptyList(),
            maxRounds = item["maxRounds"]?.n()?.toIntOrNull(),
            maxTurnTokens = item["maxTurnTokens"]?.n()?.toIntOrNull(),
            createdAt = item["createdAt"]?.s(),
            updatedAt = item["updatedAt"]?.s(),
        )
    }
}
