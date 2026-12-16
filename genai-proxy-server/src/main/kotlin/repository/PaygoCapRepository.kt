package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.USAGE_DATE_SORT_KEY
import com.genflowly.models.api.FreeCaps
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest

/**
 * The FREE cap counter items in CustomerAIUsage: `cap#YYYY-MM-DD` and
 * `cap#YYYY-MM` (UTC), each with `costUsd` and `requestCount`, kept with
 * ADD by the usage writers and read by [PaygoCapRepository.getCounters].
 */
object CapCounterKeys {
    const val PREFIX = "cap#"
    const val COST_USD = "costUsd"
    const val REQUEST_COUNT = "requestCount"

    /** The day item of the UTC day [date] (YYYY-MM-DD). */
    fun day(date: String) = "$PREFIX$date"

    /** The month item of the UTC day [date] (YYYY-MM-DD). */
    fun month(date: String) = "$PREFIX${date.take(7)}"
}

/** One customer's cap counters for a UTC day and its month; zero where no item exists yet. */
data class CapCounters(val usdToday: Double, val usdMonth: Double, val requestsToday: Long) {
    companion object {
        val ZERO = CapCounters(0.0, 0.0, 0)
    }
}

/** The FREE caps as stored, each null where the item doesn't set it, with who saved them and when. */
data class StoredPaygoLimits(
    val usdPerDay: Double?,
    val usdPerMonth: Double?,
    val requestsPerDay: Long?,
    val updatedAt: String?,
    val updatedBy: String?,
)

/**
 * The FREE caps item `#paygo-limits` in CustomerPreferences, and the cap
 * counters in CustomerAIUsage.
 */
class PaygoCapRepository(private val dynamoDbClient: DynamoDbClient) {

    /** The stored FREE caps: one GetItem of `#paygo-limits` (PK customerId), eventually consistent. Null when none were saved. */
    suspend fun getLimits(): StoredPaygoLimits? = withContext(Dispatchers.IO) {
        val item = dynamoDbClient.getItem(
            GetItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .key(mapOf(CUSTOMER_ID_KEY to s(LIMITS_ITEM_ID)))
                .projectionExpression("#free, #at, #by")
                .expressionAttributeNames(mapOf("#free" to FREE, "#at" to UPDATED_AT, "#by" to UPDATED_BY))
                .build()
        ).item()?.takeIf { it.isNotEmpty() } ?: return@withContext null
        val free = item[FREE]?.m().orEmpty()
        StoredPaygoLimits(
            usdPerDay = free[USD_PER_DAY]?.n()?.toDoubleOrNull(),
            usdPerMonth = free[USD_PER_MONTH]?.n()?.toDoubleOrNull(),
            requestsPerDay = free[REQUESTS_PER_DAY]?.n()?.toBigDecimalOrNull()?.toLong(),
            updatedAt = item[UPDATED_AT]?.s(),
            updatedBy = item[UPDATED_BY]?.s(),
        )
    }

    /** Replaces the FREE caps: one PutItem of `#paygo-limits` (PK customerId). */
    suspend fun putLimits(free: FreeCaps, updatedBy: String, updatedAt: String): Unit = withContext(Dispatchers.IO) {
        dynamoDbClient.putItem(
            PutItemRequest.builder()
                .tableName(CUSTOMER_PREFERENCES_TABLE)
                .item(
                    mapOf(
                        CUSTOMER_ID_KEY to s(LIMITS_ITEM_ID),
                        FREE to AttributeValue.builder().m(
                            mapOf(
                                USD_PER_DAY to n(free.usdPerDay),
                                USD_PER_MONTH to n(free.usdPerMonth),
                                REQUESTS_PER_DAY to n(free.requestsPerDay),
                            )
                        ).build(),
                        UPDATED_AT to s(updatedAt),
                        UPDATED_BY to s(updatedBy),
                    )
                )
                .build()
        )
    }

    /**
     * The cap counters of each of [customerIds] for the UTC day [day]
     * (YYYY-MM-DD) and its month: one BatchGetItem on the table key (PK
     * customerId, SK `cap#YYYY-MM-DD` and `cap#YYYY-MM`), two keys per
     * customer, projected to the key and the two counters, eventually
     * consistent; split into calls of 100 keys and retried for unprocessed
     * keys. A customer with no items reads as [CapCounters.ZERO].
     */
    suspend fun getCounters(customerIds: Collection<String>, day: String): Map<String, CapCounters> {
        if (customerIds.isEmpty()) return emptyMap()
        val daySortKey = CapCounterKeys.day(day)
        val monthSortKey = CapCounterKeys.month(day)
        val keys = customerIds.distinct().flatMap { customerId ->
            listOf(daySortKey, monthSortKey).map { sortKey ->
                mapOf(CUSTOMER_ID_KEY to s(customerId), USAGE_DATE_SORT_KEY to s(sortKey))
            }
        }
        val items = withContext(Dispatchers.IO) {
            dynamoDbClient.batchGetWithRetry(
                CUSTOMER_USAGE_TABLE,
                keys,
                projectionExpression = "#cid, #ud, #cost, #count",
                expressionAttributeNames = mapOf(
                    "#cid" to CUSTOMER_ID_KEY,
                    "#ud" to USAGE_DATE_SORT_KEY,
                    "#cost" to CapCounterKeys.COST_USD,
                    "#count" to CapCounterKeys.REQUEST_COUNT,
                ),
            )
        }
        val byCustomer = items.groupBy { it[CUSTOMER_ID_KEY]?.s() }
        return customerIds.associateWith { customerId ->
            val rows = byCustomer[customerId].orEmpty().associateBy { it[USAGE_DATE_SORT_KEY]?.s() }
            val dayItem = rows[daySortKey]
            val monthItem = rows[monthSortKey]
            CapCounters(
                usdToday = dayItem.number(CapCounterKeys.COST_USD),
                usdMonth = monthItem.number(CapCounterKeys.COST_USD),
                requestsToday = dayItem.number(CapCounterKeys.REQUEST_COUNT).toLong(),
            )
        }
    }

    private fun Map<String, AttributeValue>?.number(attribute: String): Double =
        this?.get(attribute)?.n()?.toDoubleOrNull() ?: 0.0

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Double) = AttributeValue.builder().n(java.math.BigDecimal.valueOf(value).toPlainString()).build()
    private fun n(value: Long) = AttributeValue.builder().n(value.toString()).build()

    companion object {
        /** The limits item's key: the "#" keeps it apart from every real customer id. */
        const val LIMITS_ITEM_ID = "#paygo-limits"
        private const val FREE = "free"
        private const val USD_PER_DAY = "usdPerDay"
        private const val USD_PER_MONTH = "usdPerMonth"
        private const val REQUESTS_PER_DAY = "requestsPerDay"
        private const val UPDATED_AT = "updatedAt"
        private const val UPDATED_BY = "updatedBy"
    }
}
