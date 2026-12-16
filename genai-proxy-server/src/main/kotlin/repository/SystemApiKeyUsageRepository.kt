package com.genflowly.repository

import com.genflowly.DynamoDBConstants.SYSTEM_API_KEY_USAGE_TABLE
import com.genflowly.models.SystemApiKeyUsageTotals
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/** What one call on a platform key used; null counts are left out of the write. */
data class KeyUsageDelta(
    val model: String,
    val inputTokens: Long? = null,
    val outputTokens: Long? = null,
    val cacheReadTokens: Long? = null,
    val cacheWriteTokens: Long? = null,
    val costUsd: Double? = null,
)

/** One UTC day of a key's usage: the day's totals and the same split by model. */
data class KeyUsageDayRow(
    val day: String,
    val totals: SystemApiKeyUsageTotals,
    val byModel: Map<String, SystemApiKeyUsageTotals>,
)

/**
 * Data access for SystemApiKeyUsage: per platform key, per UTC day. PK
 * keyId, SK usageDate "YYYY-MM-DD". Each item holds the day's totals
 * (requestCount, inputTokens, outputTokens, cacheReadTokens,
 * cacheWriteTokens, costUsd) and the same counters per model as top-level
 * attributes named "model#<model>#<counter>", always written through
 * placeholders. Every writer ADDs, so the first write of a day creates the
 * item and concurrent writers (this proxy, the retrieval server, the
 * encoding lambdas) never lose a count.
 */
class SystemApiKeyUsageRepository(private val dynamoDbClient: DynamoDbClient) {

    /** One UpdateItem on the table key (keyId, [day]) ADDing [delta] to the totals and to its model's counters. */
    suspend fun add(keyId: String, day: String, delta: KeyUsageDelta): Unit = withContext(Dispatchers.IO) {
        val names = mutableMapOf<String, String>()
        val values = mutableMapOf(":one" to n(1))
        val adds = mutableListOf<String>()
        val model = delta.model.take(MAX_MODEL_LENGTH)
        fun add(counter: String, value: Number?) {
            if (value == null) return
            val i = adds.size
            names["#t$i"] = counter
            names["#m$i"] = modelAttribute(model, counter)
            values[":v$i"] = n(value)
            adds += "#t$i :v$i"
            adds += "#m$i :v$i"
        }
        names["#req"] = REQUEST_COUNT
        names["#mreq"] = modelAttribute(model, REQUEST_COUNT)
        adds += "#req :one"
        adds += "#mreq :one"
        add(INPUT_TOKENS, delta.inputTokens)
        add(OUTPUT_TOKENS, delta.outputTokens)
        add(CACHE_READ_TOKENS, delta.cacheReadTokens)
        add(CACHE_WRITE_TOKENS, delta.cacheWriteTokens)
        add(COST_USD, delta.costUsd)
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(SYSTEM_API_KEY_USAGE_TABLE)
                .key(mapOf(KEY_ID to s(keyId), USAGE_DATE to s(day)))
                .updateExpression("ADD " + adds.joinToString(", "))
                .expressionAttributeNames(names)
                .expressionAttributeValues(values)
                .build()
        )
    }

    /**
     * Daily totals of [keyId] from [fromDay] to [toDay] (inclusive, UTC
     * "YYYY-MM-DD"): one Query on the table key (PK keyId, SK usageDate
     * between the two), projected to the totals. For the admin list.
     */
    suspend fun queryTotals(keyId: String, fromDay: String, toDay: String): List<Pair<String, SystemApiKeyUsageTotals>> =
        withContext(Dispatchers.IO) {
            val projection = (listOf(USAGE_DATE) + COUNTERS).mapIndexed { i, attribute -> "#p$i" to attribute }.toMap()
            query(keyId, fromDay, toDay, projection).mapNotNull { item ->
                val day = item[USAGE_DATE]?.s() ?: return@mapNotNull null
                day.take(10) to totalsOf { item[it] }
            }
        }

    /**
     * Every day of [keyId] from [fromDay] to [toDay] (inclusive) with its
     * split by model: one Query on the table key (PK keyId, SK usageDate
     * between the two). Not projected: the model counters are named by model.
     */
    suspend fun queryDays(keyId: String, fromDay: String, toDay: String): List<KeyUsageDayRow> =
        withContext(Dispatchers.IO) {
            query(keyId, fromDay, toDay, projection = null).mapNotNull { item ->
                val day = item[USAGE_DATE]?.s()?.take(10) ?: return@mapNotNull null
                val byModel = item.keys
                    .filter { it.startsWith(MODEL_PREFIX) && it.lastIndexOf('#') > MODEL_PREFIX.length }
                    .groupBy { it.substring(MODEL_PREFIX.length, it.lastIndexOf('#')) }
                    .mapValues { (model, _) -> totalsOf { counter -> item[modelAttribute(model, counter)] } }
                KeyUsageDayRow(day, totalsOf { item[it] }, byModel)
            }
        }

    private fun query(
        keyId: String,
        fromDay: String,
        toDay: String,
        projection: Map<String, String>?,
    ): List<Map<String, AttributeValue>> {
        val items = mutableListOf<Map<String, AttributeValue>>()
        var startKey: Map<String, AttributeValue>? = null
        do {
            val builder = QueryRequest.builder()
                .tableName(SYSTEM_API_KEY_USAGE_TABLE)
                .keyConditionExpression("#k = :k AND #d BETWEEN :from AND :to")
                .expressionAttributeNames(mapOf("#k" to KEY_ID, "#d" to USAGE_DATE) + projection.orEmpty())
                .expressionAttributeValues(mapOf(":k" to s(keyId), ":from" to s(fromDay), ":to" to s("$toDay~")))
            projection?.let { builder.projectionExpression(it.keys.joinToString(", ")) }
            if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
            val response = dynamoDbClient.query(builder.build())
            items += response.items()
            startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
        } while (!startKey.isNullOrEmpty())
        return items
    }

    private fun totalsOf(read: (String) -> AttributeValue?): SystemApiKeyUsageTotals {
        fun long(name: String) = read(name)?.n()?.toDoubleOrNull()?.toLong() ?: 0L
        return SystemApiKeyUsageTotals(
            inputTokens = long(INPUT_TOKENS),
            outputTokens = long(OUTPUT_TOKENS),
            cacheReadTokens = long(CACHE_READ_TOKENS),
            cacheWriteTokens = long(CACHE_WRITE_TOKENS),
            requestCount = long(REQUEST_COUNT),
            costUsd = read(COST_USD)?.n()?.toDoubleOrNull() ?: 0.0,
        )
    }

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()
    private fun n(value: Number): AttributeValue = AttributeValue.builder().n(value.toString()).build()

    companion object {
        const val KEY_ID = "keyId"
        const val USAGE_DATE = "usageDate"
        const val REQUEST_COUNT = "requestCount"
        const val INPUT_TOKENS = "inputTokens"
        const val OUTPUT_TOKENS = "outputTokens"
        const val CACHE_READ_TOKENS = "cacheReadTokens"
        const val CACHE_WRITE_TOKENS = "cacheWriteTokens"
        const val COST_USD = "costUsd"
        const val MODEL_PREFIX = "model#"
        private const val MAX_MODEL_LENGTH = 200

        private val COUNTERS = listOf(REQUEST_COUNT, INPUT_TOKENS, OUTPUT_TOKENS, CACHE_READ_TOKENS, CACHE_WRITE_TOKENS, COST_USD)

        /** The attribute holding [model]'s [counter]: "model#<model>#<counter>". */
        fun modelAttribute(model: String, counter: String) = "$MODEL_PREFIX$model#$counter"
    }
}
