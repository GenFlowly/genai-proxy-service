package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.USAGE_SYNC_SEQ_PREFIX
import java.math.BigDecimal
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.Update

/**
 * The Macs' usage rows added to CustomerAIUsage, each exactly once: a Mac numbers the rows it
 * pushes, and the number of the last one added is kept per Mac as `usageSeq#<deviceId>` on
 * the account's CustomerPreferences item, advanced in the transaction that adds the row. A
 * row at or below that number is one the cloud already has, whatever happened to the push's
 * reply, so a repeated push never counts twice and never overwrites a rollup.
 */
class UsageSyncRepository(private val dynamoDbClient: DynamoDbClient) {

    /** The number of the last row of [deviceId] added for [customerId]; 0 before the first. */
    suspend fun lastSeq(customerId: String, deviceId: String): Long = withContext(Dispatchers.IO) {
        dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(preferencesKey(customerId))
                .projectionExpression("#s")
                .expressionAttributeNames(mapOf("#s" to attribute(deviceId)))
                .consistentRead(true)
                .build()
        ).item()?.get(attribute(deviceId))?.n()?.toLongOrNull() ?: 0L
    }

    /**
     * Adds [counters] to the rollup row [usageDate] (`<date>#<category>#<vendor>#<dim3>`, its
     * parts set on the row as the readers expect) and advances the Mac's number to [seq], in
     * one transaction that is refused unless [seq] is past the number stored. False when it
     * was refused: the row was added before.
     */
    suspend fun add(customerId: String, deviceId: String, seq: Long, usageDate: String, counters: Map<String, BigDecimal>): Boolean =
        withContext(Dispatchers.IO) {
            val (_, category, vendor, dim3) = usageDate.split('#', limit = 4)
            val names = mutableMapOf(
                "#cat" to DynamoDBConstants.USAGE_CATEGORY_KEY,
                "#ven" to DynamoDBConstants.USAGE_VENDOR_KEY,
                "#d3" to DynamoDBConstants.USAGE_DIM3_KEY,
            )
            val values = mutableMapOf(":cat" to s(category), ":ven" to s(vendor), ":d3" to s(dim3))
            val added = counters.entries.mapIndexed { i, (name, value) ->
                names["#c$i"] = name
                values[":c$i"] = AttributeValue.builder().n(value.toPlainString()).build()
                "#c$i :c$i"
            }
            val row = Update.builder()
                .tableName(CUSTOMER_USAGE_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(customerId), DynamoDBConstants.USAGE_DATE_SORT_KEY to s(usageDate)))
                .updateExpression("SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD ${added.joinToString(", ")}")
                .expressionAttributeNames(names)
                .expressionAttributeValues(values)
                .build()
            val mark = Update.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(preferencesKey(customerId))
                .updateExpression("SET #s = :seq")
                .conditionExpression("attribute_not_exists(#s) OR #s < :seq")
                .expressionAttributeNames(mapOf("#s" to attribute(deviceId)))
                .expressionAttributeValues(mapOf(":seq" to AttributeValue.builder().n(seq.toString()).build()))
                .build()
            try {
                dynamoDbClient.transactWriteItems(
                    TransactWriteItemsRequest.builder()
                        .transactItems(TransactWriteItem.builder().update(row).build(), TransactWriteItem.builder().update(mark).build())
                        .build()
                )
                true
            } catch (e: TransactionCanceledException) {
                if (e.cancellationReasons().any { it.code() == CONDITIONAL_CHECK_FAILED }) false else throw e
            }
        }

    private fun attribute(deviceId: String) = "$USAGE_SYNC_SEQ_PREFIX$deviceId"
    private fun preferencesKey(customerId: String) = mapOf(CUSTOMER_ID_KEY to s(customerId))
    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private companion object {
        const val CONDITIONAL_CHECK_FAILED = "ConditionalCheckFailed"
    }
}
