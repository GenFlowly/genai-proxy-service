package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_TOOLS_TABLE
import com.genflowly.models.api.CustomerTool
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.Delete
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.Put
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.ScanRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest

/** The connector a tool belongs to, among its customer's: its spec for one a spec made, else itself. */
fun CustomerTool.connector(): String = originRef.trim().takeIf { provider != "mcp" && origin == "openapi" && it.isNotEmpty() } ?: name

/**
 * Data access for the CustomerTools table: the per-customer declarative HTTP
 * tools. PK=customerId, SK=name, so a customer's tool names are unique by
 * schema and a listing is a single Query.
 *
 * Nothing here is secret — the credential *values* live KMS-encrypted in
 * CustomerToolCredentials and this table only stores the [CustomerTool.credentialRef]
 * pointing at them. Validation is the service's job; this class only stores
 * what it is given.
 */
class CustomerToolsRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger
) {

    /** [updatedAt] null stamps the row now; the Build sync passes the time the Mac changed it. */
    suspend fun saveCustomerTool(customerId: String, tool: CustomerTool, updatedAt: String? = null) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.putItem(PutItemRequest.builder().tableName(CUSTOMER_TOOLS_TABLE).item(itemOf(customerId, tool, updatedAt)).build())
            logger.info("Saved customer tool for $customerId / ${tool.name} (v${tool.version}, ${tool.status})")
        } catch (e: Exception) {
            logger.error("Failed to save customer tool for $customerId / ${tool.name}", e)
            throw e
        }
    }

    /**
     * Stores [tools], each stamped [updatedAt], and removes the ones named in [removed], together: one that can't
     * be stored leaves every row as it was. Only removals past a transaction's 100 rows go after it.
     */
    suspend fun replaceCustomerTools(customerId: String, tools: List<CustomerTool>, removed: List<String>, updatedAt: String) = withContext(Dispatchers.IO) {
        val writes = tools.map { tool ->
            TransactWriteItem.builder().put(Put.builder().tableName(CUSTOMER_TOOLS_TABLE).item(itemOf(customerId, tool, updatedAt)).build()).build()
        } + removed.map { name ->
            TransactWriteItem.builder().delete(Delete.builder().tableName(CUSTOMER_TOOLS_TABLE).key(key(customerId, name)).build()).build()
        }
        writes.chunked(EntityVersionRepository.MAX_TRANSACTION_ITEMS).forEach { chunk ->
            dynamoDbClient.transactWriteItems(TransactWriteItemsRequest.builder().transactItems(chunk).build())
        }
        logger.info("Stored ${tools.size} customer tool(s) for $customerId, removed ${removed.size}")
    }

    private fun itemOf(customerId: String, tool: CustomerTool, updatedAt: String?): Map<String, AttributeValue> {
        val now = Instant.now().toString()
        return mapOf(
            CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
            DynamoDBConstants.TOOL_NAME_KEY to AttributeValue.builder().s(tool.name).build(),
            DynamoDBConstants.TOOL_DESCRIPTION_KEY to AttributeValue.builder().s(tool.description).build(),
            DynamoDBConstants.TOOL_PARAMETERS_KEY to AttributeValue.builder().s(tool.parameters).build(),
            DynamoDBConstants.TOOL_PROVIDER_KEY to AttributeValue.builder().s(tool.provider).build(),
            DynamoDBConstants.TOOL_REQUEST_KEY to AttributeValue.builder().s(tool.request).build(),
            DynamoDBConstants.TOOL_CREDENTIAL_REF_KEY to AttributeValue.builder().s(tool.credentialRef).build(),
            DynamoDBConstants.TOOL_RESPONSE_TRANSFORM_KEY to
                AttributeValue.builder().s(tool.responseTransform).build(),
            DynamoDBConstants.TOOL_STATUS_KEY to AttributeValue.builder().s(tool.status).build(),
            DynamoDBConstants.VERSION_KEY to AttributeValue.builder().n(tool.version.toString()).build(),
            DynamoDBConstants.TOOL_ORIGIN_KEY to AttributeValue.builder().s(tool.origin).build(),
            DynamoDBConstants.TOOL_ORIGIN_REF_KEY to AttributeValue.builder().s(tool.originRef).build(),
            DynamoDBConstants.TOOL_DISCOVERED_TOOLS_KEY to
                AttributeValue.builder().s(tool.discoveredTools).build(),
            DynamoDBConstants.TOOL_LAST_DRY_RUN_AT_KEY to
                AttributeValue.builder().s(tool.lastDryRunAt).build(),
            DynamoDBConstants.TOOL_DRY_RUN_FINGERPRINT_KEY to
                AttributeValue.builder().s(tool.dryRunFingerprint).build(),
            DynamoDBConstants.TOOL_LABEL_KEY to AttributeValue.builder().s(tool.label).build(),
            // createdAt is preserved by the caller across an overwrite; only
            // updatedAt is stamped here, so an upsert keeps its birth date.
            "createdAt" to AttributeValue.builder().s(tool.createdAt ?: now).build(),
            "updatedAt" to AttributeValue.builder().s(updatedAt ?: now).build(),
        )
    }

    private fun key(customerId: String, name: String) = mapOf(
        CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
        DynamoDBConstants.TOOL_NAME_KEY to AttributeValue.builder().s(name).build(),
    )

    suspend fun getCustomerTool(customerId: String, name: String): CustomerTool? = withContext(Dispatchers.IO) {
        val response = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_TOOLS_TABLE)
                .key(key(customerId, name))
                .build()
        )
        response.item()?.takeIf { it.isNotEmpty() }?.let { itemToTool(it) }
    }

    /** Every tool of the customer: a Query on the table key (PK customerId). */
    suspend fun listCustomerTools(customerId: String): List<CustomerTool> = withContext(Dispatchers.IO) {
        dynamoDbClient.queryAll(
            QueryRequest.builder()
                .tableName(CUSTOMER_TOOLS_TABLE)
                .keyConditionExpression("#cid = :cid")
                .expressionAttributeNames(mapOf("#cid" to CUSTOMER_ID_KEY))
                .expressionAttributeValues(mapOf(":cid" to AttributeValue.builder().s(customerId).build()))
                .build()
        ).mapNotNull { itemToTool(it) }
    }

    /**
     * How many connectors and tools of all customers use a key by one of [names]; a spec's tools are
     * one connector. A Scan: only the one-time KeyAddressMigration calls it, never a request.
     */
    suspend fun countConnectorsNaming(names: Set<String>): Int = withContext(Dispatchers.IO) {
        val found = mutableSetOf<Pair<String, String>>()
        val values = names.withIndex().associate { (i, name) -> ":n$i" to AttributeValue.builder().s(name).build() }
        var startKey: Map<String, AttributeValue>? = null
        do {
            val request = ScanRequest.builder().tableName(CUSTOMER_TOOLS_TABLE)
                .filterExpression("#ref IN (${values.keys.joinToString(", ")})")
                .projectionExpression("#cid, #name, #provider, #origin, #originRef")
                .expressionAttributeNames(mapOf(
                    "#ref" to DynamoDBConstants.TOOL_CREDENTIAL_REF_KEY, "#cid" to CUSTOMER_ID_KEY, "#name" to DynamoDBConstants.TOOL_NAME_KEY,
                    "#provider" to DynamoDBConstants.TOOL_PROVIDER_KEY, "#origin" to DynamoDBConstants.TOOL_ORIGIN_KEY,
                    "#originRef" to DynamoDBConstants.TOOL_ORIGIN_REF_KEY,
                ))
                .expressionAttributeValues(values)
            if (!startKey.isNullOrEmpty()) request.exclusiveStartKey(startKey)
            val response = dynamoDbClient.scan(request.build())
            response.items().forEach { item ->
                val tool = itemToTool(item) ?: return@forEach
                found += item[CUSTOMER_ID_KEY]?.s().orEmpty() to tool.connector()
            }
            startKey = response.lastEvaluatedKey().takeIf { response.hasLastEvaluatedKey() && it.isNotEmpty() }
        } while (startKey != null)
        found.size
    }

    suspend fun deleteCustomerTool(customerId: String, name: String) = withContext(Dispatchers.IO) {
        try {
            dynamoDbClient.deleteItem(
                DeleteItemRequest.builder()
                    .tableName(CUSTOMER_TOOLS_TABLE)
                    .key(key(customerId, name))
                    .build()
            )
            logger.info("Deleted customer tool for $customerId / $name")
        } catch (e: Exception) {
            logger.error("Failed to delete customer tool for $customerId / $name", e)
            throw e
        }
    }

    private fun itemToTool(item: Map<String, AttributeValue>): CustomerTool? {
        return CustomerTool(
            name = item[DynamoDBConstants.TOOL_NAME_KEY]?.s() ?: return null,
            description = item[DynamoDBConstants.TOOL_DESCRIPTION_KEY]?.s() ?: "",
            parameters = item[DynamoDBConstants.TOOL_PARAMETERS_KEY]?.s() ?: "{}",
            provider = item[DynamoDBConstants.TOOL_PROVIDER_KEY]?.s() ?: "http",
            request = item[DynamoDBConstants.TOOL_REQUEST_KEY]?.s() ?: "{}",
            credentialRef = item[DynamoDBConstants.TOOL_CREDENTIAL_REF_KEY]?.s() ?: "",
            responseTransform = item[DynamoDBConstants.TOOL_RESPONSE_TRANSFORM_KEY]?.s() ?: "{}",
            status = item[DynamoDBConstants.TOOL_STATUS_KEY]?.s() ?: "draft",
            version = item[DynamoDBConstants.VERSION_KEY]?.n()?.toIntOrNull() ?: 1,
            origin = item[DynamoDBConstants.TOOL_ORIGIN_KEY]?.s() ?: "manual",
            originRef = item[DynamoDBConstants.TOOL_ORIGIN_REF_KEY]?.s() ?: "",
            discoveredTools = item[DynamoDBConstants.TOOL_DISCOVERED_TOOLS_KEY]?.s() ?: "",
            lastDryRunAt = item[DynamoDBConstants.TOOL_LAST_DRY_RUN_AT_KEY]?.s() ?: "",
            dryRunFingerprint = item[DynamoDBConstants.TOOL_DRY_RUN_FINGERPRINT_KEY]?.s() ?: "",
            label = item[DynamoDBConstants.TOOL_LABEL_KEY]?.s() ?: "",
            createdAt = item["createdAt"]?.s(),
            updatedAt = item["updatedAt"]?.s(),
        )
    }
}
