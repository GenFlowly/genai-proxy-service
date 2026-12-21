package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.models.DeveloperKeyUsage
import com.genflowly.models.Message
import com.genflowly.models.ModelShare
import com.genflowly.models.TokenBuckets
import com.genflowly.models.UsageCategory
import com.genflowly.models.UsageRollupRow
import com.genflowly.observability.Metrics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToLong
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest

/**
 * Data access for CustomerAIUsage: the per-customer usage/cost rollup
 * backing the Cost and Usage settings pages.
 *
 * The sort key (usageDate) is a composite
 * "{YYYY-MM-DD}#{category}#{vendor}#{dim3}" string — not a bare date — so one
 * bounded [queryRange] per customer per date window returns every
 * category/vendor/dim3 bucket touched in that window, with no GSI and no
 * fan-out across conversations/collections. Writers ADD their numeric deltas
 * atomically; the composite key's descriptive fields (category/vendor/dim3)
 * are SET on every write, which is idempotent.
 */
class UsageRollupRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
    /** Where a turn that ran on a platform key is also added, per key. */
    private val keyUsage: SystemApiKeyUsageRepository? = null,
    /** PAYGO_ENABLED: the FREE cap counters are kept only while PAYGO is on. */
    private val paygoEnabled: Boolean = false,
) {

    /**
     * Every (category, vendor, dim3) row whose usageDate falls within
     * [fromDate, toDate] (both inclusive, "YYYY-MM-DD"), for one customer.
     * "~" (0x7E) sorts after any "#..." suffix a bare date could have, so the
     * upper bound catches every row stamped on [toDate] regardless of
     * category/vendor/dim3. One Query on the table key (PK customerId, SK
     * usageDate BETWEEN), every page read, eventually consistent. No
     * ProjectionExpression: a rollup row holds only its key, category,
     * vendor, dim3 and numbers, all of which callers read, and its
     * `extra.<name>` attributes are open-ended, so they couldn't be listed.
     */
    suspend fun queryRange(customerId: String, fromDate: String, toDate: String): List<UsageRollupRow> =
        withContext(Dispatchers.IO) {
            val rows = mutableListOf<UsageRollupRow>()
            var exclusiveStartKey: Map<String, AttributeValue>? = null
            do {
                val queryBuilder = QueryRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_USAGE_TABLE)
                    .keyConditionExpression("#cid = :cid AND #ud BETWEEN :from AND :to")
                    .expressionAttributeNames(mapOf(
                        "#cid" to CUSTOMER_ID_KEY,
                        "#ud" to DynamoDBConstants.USAGE_DATE_SORT_KEY
                    ))
                    .expressionAttributeValues(mapOf(
                        ":cid" to AttributeValue.builder().s(customerId).build(),
                        ":from" to AttributeValue.builder().s(fromDate).build(),
                        ":to" to AttributeValue.builder().s("$toDate~").build()
                    ))
                if (!exclusiveStartKey.isNullOrEmpty()) {
                    queryBuilder.exclusiveStartKey(exclusiveStartKey)
                }
                val response = dynamoDbClient.query(queryBuilder.build())
                response.items().forEach { item -> toRow(item)?.let { rows.add(it) } }
                exclusiveStartKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
            } while (!exclusiveStartKey.isNullOrEmpty())
            rows
        }

    /**
     * All-time totals per developer API key (keyId -> totals), from the
     * undated "total#developer#apikey#<keyId>" rows: one prefix query on the
     * customer's partition. Those sort keys start with a letter, so they sort
     * after every date and never show up in [queryRange].
     */
    suspend fun queryDeveloperKeyTotals(customerId: String): Map<String, DeveloperKeyUsage> =
        withContext(Dispatchers.IO) {
            val totals = mutableMapOf<String, DeveloperKeyUsage>()
            var exclusiveStartKey: Map<String, AttributeValue>? = null
            do {
                val queryBuilder = QueryRequest.builder()
                    .tableName(DynamoDBConstants.CUSTOMER_USAGE_TABLE)
                    .keyConditionExpression("#cid = :cid AND begins_with(#ud, :prefix)")
                    .expressionAttributeNames(mapOf(
                        "#cid" to CUSTOMER_ID_KEY,
                        "#ud" to DynamoDBConstants.USAGE_DATE_SORT_KEY
                    ))
                    .expressionAttributeValues(mapOf(
                        ":cid" to AttributeValue.builder().s(customerId).build(),
                        ":prefix" to AttributeValue.builder().s(DEVELOPER_TOTAL_PREFIX).build()
                    ))
                if (!exclusiveStartKey.isNullOrEmpty()) {
                    queryBuilder.exclusiveStartKey(exclusiveStartKey)
                }
                val response = dynamoDbClient.query(queryBuilder.build())
                response.items().forEach { item ->
                    val keyId = item[DynamoDBConstants.USAGE_DATE_SORT_KEY]?.s()?.removePrefix(DEVELOPER_TOTAL_PREFIX)
                    if (!keyId.isNullOrBlank()) {
                        totals[keyId] = DeveloperKeyUsage(
                            requestCount = item["requestCount"]?.n()?.toDoubleOrNull()?.toLong() ?: 0L,
                            costUsd = item["costUsd"]?.n()?.toDoubleOrNull() ?: 0.0
                        )
                    }
                }
                exclusiveStartKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
            } while (!exclusiveStartKey.isNullOrEmpty())
            totals
        }

    /**
     * Fans a message's token/cost usage into the LLM rollup bucket for the
     * day it was created. Best-effort: callers must catch and swallow —
     * never let a rollup failure fail the message save. Call only for
     * freshly-generated messages (never for [Message.createdAt]-preserving
     * copies, e.g. conversation forks, which would double-count history).
     * A turn that also ran on other models ([Message.usageByModel]) files
     * each one's share under that vendor and model, written side by side; the
     * turn's own row keeps the rest and counts the request.
     * A turn requested with a developer API key is also added to that key's
     * dated DEVELOPER row and its undated all-time row; a turn that ran on a
     * platform key, to that key's SystemApiKeyUsage day, less the part that
     * ran on other platform keys ([Message.usageOnOtherKeys]).
     */
    suspend fun incrementLlmUsage(message: Message) = withContext(Dispatchers.IO) {
        val config = message.aiConfig.firstOrNull() ?: return@withContext
        if ((message.inputTokens ?: 0) == 0 && (message.outputTokens ?: 0) == 0) return@withContext

        val date = (message.createdAt ?: java.time.Instant.now().toString()).substring(0, 10)
        val model = config.model
        fun isOwn(share: ModelShare) = share.vendor == config.aiVendor && share.model == model
        val others = message.usageByModel.filterNot(::isOwn)
        val own = message.usageByModel.firstOrNull(::isOwn)
        fun rest(total: Int?, share: (ModelShare) -> Int): Int? = total?.let { (it - others.sumOf(share)).coerceAtLeast(0) }
        val ownNumbers = listOf(
            "costUsd" to if (message.usageByModel.isEmpty()) message.costUsd else own?.costUsd,
            "reasoningCostUsd" to if (message.usageByModel.isEmpty()) message.reasoningCostUsd else own?.reasoningCostUsd,
            "inputTokens" to rest(message.inputTokens) { it.inputTokens },
            "outputTokens" to rest(message.outputTokens) { it.outputTokens },
            "totalTokens" to rest(message.totalTokens) { it.inputTokens + it.outputTokens },
            "cacheReadTokens" to rest(message.tokensReadFromCache) { it.cacheReadTokens },
            "cacheWriteTokens" to rest(message.tokensWrittenToCache) { it.cacheWriteTokens },
            "reasoningTokens" to rest(message.reasoningTokens) { it.reasoningTokens },
        )

        if (paygoEnabled) launch { addCapUsage(message.customerId, date, message.costUsd) }
        others.forEach { share ->
            launch {
                try {
                    counted(UsageCategory.LLM.storageKey) {
                        dynamoDbClient.updateItem(llmRowUpdate(message.customerId, date, share.vendor.name, share.model, listOf(
                            "costUsd" to share.costUsd,
                            "reasoningCostUsd" to share.reasoningCostUsd,
                            "inputTokens" to share.inputTokens,
                            "outputTokens" to share.outputTokens,
                            "totalTokens" to share.inputTokens + share.outputTokens,
                            "cacheReadTokens" to share.cacheReadTokens,
                            "cacheWriteTokens" to share.cacheWriteTokens,
                            "reasoningTokens" to share.reasoningTokens,
                        )))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    logger.warn { "Usage of ${share.vendor.name}/${share.model} not recorded for message ${message.messageId} (${e.javaClass.simpleName})" }
                }
            }
        }
        counted(UsageCategory.LLM.storageKey) {
            dynamoDbClient.updateItem(llmRowUpdate(message.customerId, date, config.aiVendor.name, model, ownNumbers, turn = message))
        }

        message.platformKeyId?.takeIf { it.isNotBlank() }?.let { platformKeyId ->
            try {
                keyUsage?.let { counted(WRITE_PLATFORM_KEY) { it.add(platformKeyId, date, platformKeyShare(message, model)) } }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                logger.warn { "Usage of platform key $platformKeyId not recorded for message ${message.messageId} (${e.javaClass.simpleName})" }
            }
        }

        val keyId = message.developerKeyId?.takeIf { it.isNotBlank() } ?: return@withContext
        val developerCategory = UsageCategory.DEVELOPER.storageKey
        listOf(
            "$date#$developerCategory#$DEVELOPER_VENDOR#$keyId",
            "$DEVELOPER_TOTAL_PREFIX$keyId"
        ).forEach { sortKey ->
            counted(UsageCategory.DEVELOPER.storageKey) {
                addDeveloperKeyUsage(message.customerId, sortKey, keyId, message.costUsd, message.totalTokens)
            }
        }
    }

    /**
     * The UpdateItem that adds [numbers] (null ones left out) to the LLM row
     * of [vendor] and [model] on [date]. The row of the [turn]'s own model also
     * counts the request and takes its audio and vendor-named buckets.
     */
    private fun llmRowUpdate(
        customerId: String,
        date: String,
        vendor: String,
        model: String,
        numbers: List<Pair<String, Number?>>,
        turn: Message? = null,
    ): UpdateItemRequest {
        val addParts = mutableListOf<String>()
        val names = mutableMapOf(
            "#cat" to DynamoDBConstants.USAGE_CATEGORY_KEY,
            "#ven" to DynamoDBConstants.USAGE_VENDOR_KEY,
            "#d3" to DynamoDBConstants.USAGE_DIM3_KEY
        )
        val values = mutableMapOf(
            ":cat" to AttributeValue.builder().s(UsageCategory.LLM.storageKey).build(),
            ":ven" to AttributeValue.builder().s(vendor).build(),
            ":d3" to AttributeValue.builder().s(model).build(),
        )
        if (turn != null) {
            addParts.add("requestCount :one")
            values[":one"] = AttributeValue.builder().n("1").build()
        }
        numbers.forEach { (attr, value) ->
            if (value == null) return@forEach
            addParts.add("$attr :$attr")
            values[":$attr"] = AttributeValue.builder().n(value.toString()).build()
        }
        if (turn != null) addTokenBuckets(turn, addParts, names, values)
        return UpdateItemRequest.builder()
            .tableName(DynamoDBConstants.CUSTOMER_USAGE_TABLE)
            .key(mapOf(
                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                DynamoDBConstants.USAGE_DATE_SORT_KEY to AttributeValue.builder()
                    .s("$date#${UsageCategory.LLM.storageKey}#$vendor#$model").build()
            ))
            .updateExpression("SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD ${addParts.joinToString(", ")}")
            .expressionAttributeNames(names)
            .expressionAttributeValues(values)
            .build()
    }

    /**
     * Runs one usage write and counts it in `usage_rollup_write_total{category, result}`:
     * `llm` (the rollup row), `cap` (a cap counter), `developer` (a developer key's row),
     * `platform_key` (the key's SystemApiKeyUsage day); `result` is `ok` or `error`. A failure
     * is rethrown to the caller's own handling; a cancellation isn't counted.
     */
    private inline fun <T> counted(category: String, write: () -> T): T {
        val result = try {
            write()
        } catch (e: Exception) {
            if (e !is CancellationException) Metrics.count(WRITE_METRIC, 1.0, "category" to category, "result" to "error")
            throw e
        }
        Metrics.count(WRITE_METRIC, 1.0, "category" to category, "result" to "ok")
        return result
    }

    /**
     * What [message]'s own platform key served: the turn less the calls that ran on
     * other platform keys, which are on those keys already. The cost is the turn's less
     * theirs, left out when either is unpriced; no count goes below zero.
     */
    private fun platformKeyShare(message: Message, model: String): KeyUsageDelta {
        val other = message.usageOnOtherKeys
        fun share(total: Int?, elsewhere: Long?): Long? = total?.let { (it - (elsewhere ?: 0L)).coerceAtLeast(0L) }
        return KeyUsageDelta(
            model = model,
            inputTokens = share(message.inputTokens, other?.inputTokens),
            outputTokens = share(message.outputTokens, other?.outputTokens),
            cacheReadTokens = share(message.tokensReadFromCache, other?.cacheReadTokens),
            cacheWriteTokens = share(message.tokensWrittenToCache, other?.cacheWriteTokens),
            costUsd = if (other == null) message.costUsd
            else message.costUsd?.let { cost -> other.costUsd?.let { (((cost - it) * 1e10).roundToLong() / 1e10).coerceAtLeast(0.0) } },
        )
    }

    /**
     * The audio and vendor-named buckets of [message], as more ADD clauses on
     * its LLM rollup row's one UpdateItem: `audioInputTokens`,
     * `audioOutputTokens`, and each extra bucket as a top-level number
     * attribute `extra.<name>` named through a `#xN` placeholder (an
     * unescaped dot would be a map path). Names pass [TokenBuckets.sanitize]
     * again here, the last stop before they become attribute names.
     */
    private fun addTokenBuckets(
        message: Message,
        addParts: MutableList<String>,
        names: MutableMap<String, String>,
        values: MutableMap<String, AttributeValue>,
    ) {
        fun add(attribute: String, placeholder: String, value: Long?) {
            if (value == null || value <= 0) return
            names[placeholder] = attribute
            addParts.add("$placeholder :${placeholder.removePrefix("#")}")
            values[":${placeholder.removePrefix("#")}"] = AttributeValue.builder().n(value.toString()).build()
        }
        add("audioInputTokens", "#ai", message.audioInputTokens?.toLong())
        add("audioOutputTokens", "#ao", message.audioOutputTokens?.toLong())
        TokenBuckets.sanitize(message.extraTokens).entries.forEachIndexed { i, (name, count) ->
            add("${TokenBuckets.EXTRA_PREFIX}$name", "#x$i", count)
        }
    }

    /**
     * Adds one request and [costUsd] to the customer's FREE cap counters for
     * the UTC day [date] and its month ([CapCounterKeys]): one UpdateItem
     * ADD per item, the first creating it, both at once and beside the
     * rollup write, so saving a turn takes no longer. Kept for every
     * customer, so a class or tier change counts the day already under way.
     * A failed write is logged, never thrown.
     */
    private suspend fun addCapUsage(customerId: String, date: String, costUsd: Double?) = coroutineScope {
        val values = mutableMapOf(":one" to AttributeValue.builder().n("1").build())
        val names = mutableMapOf("#count" to CapCounterKeys.REQUEST_COUNT)
        var add = "#count :one"
        if (costUsd != null) {
            add += ", #cost :cost"
            names["#cost"] = CapCounterKeys.COST_USD
            values[":cost"] = AttributeValue.builder().n(java.math.BigDecimal.valueOf(costUsd).toPlainString()).build()
        }
        listOf(CapCounterKeys.day(date), CapCounterKeys.month(date)).forEach { sortKey ->
            launch {
                runCatching {
                    counted(WRITE_CAP) { dynamoDbClient.updateItem(
                        UpdateItemRequest.builder()
                            .tableName(DynamoDBConstants.CUSTOMER_USAGE_TABLE)
                            .key(mapOf(
                                CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                                DynamoDBConstants.USAGE_DATE_SORT_KEY to AttributeValue.builder().s(sortKey).build()
                            ))
                            .updateExpression("ADD $add")
                            .expressionAttributeNames(names)
                            .expressionAttributeValues(values)
                            .build()
                    ) }
                }.onFailure { logger.warn(it) { "Failed to add FREE cap usage to $sortKey for customer $customerId" } }
            }
        }
    }

    private fun addDeveloperKeyUsage(
        customerId: String,
        sortKey: String,
        keyId: String,
        costUsd: Double?,
        totalTokens: Int?
    ) {
        val addParts = mutableListOf("requestCount :one")
        val values = mutableMapOf(
            ":cat" to AttributeValue.builder().s(UsageCategory.DEVELOPER.storageKey).build(),
            ":ven" to AttributeValue.builder().s(DEVELOPER_VENDOR).build(),
            ":d3" to AttributeValue.builder().s(keyId).build(),
            ":one" to AttributeValue.builder().n("1").build()
        )
        costUsd?.let {
            addParts.add("costUsd :cost")
            values[":cost"] = AttributeValue.builder().n(it.toString()).build()
        }
        totalTokens?.let {
            addParts.add("totalTokens :tokens")
            values[":tokens"] = AttributeValue.builder().n(it.toString()).build()
        }
        dynamoDbClient.updateItem(
            UpdateItemRequest.builder()
                .tableName(DynamoDBConstants.CUSTOMER_USAGE_TABLE)
                .key(mapOf(
                    CUSTOMER_ID_KEY to AttributeValue.builder().s(customerId).build(),
                    DynamoDBConstants.USAGE_DATE_SORT_KEY to AttributeValue.builder().s(sortKey).build()
                ))
                .updateExpression("SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD ${addParts.joinToString(", ")}")
                .expressionAttributeNames(mapOf(
                    "#cat" to DynamoDBConstants.USAGE_CATEGORY_KEY,
                    "#ven" to DynamoDBConstants.USAGE_VENDOR_KEY,
                    "#d3" to DynamoDBConstants.USAGE_DIM3_KEY
                ))
                .expressionAttributeValues(values)
                .build()
        )
    }

    private fun toRow(item: Map<String, AttributeValue>): UsageRollupRow? {
        val sortKey = item[DynamoDBConstants.USAGE_DATE_SORT_KEY]?.s() ?: return null
        val date = sortKey.substringBefore('#')
        val category = item[DynamoDBConstants.USAGE_CATEGORY_KEY]?.s()?.let { UsageCategory.fromStorageKey(it) }
            ?: run {
                logger.warn { "Skipping CustomerAIUsage row with unknown category: $sortKey" }
                return null
            }
        val vendor = item[DynamoDBConstants.USAGE_VENDOR_KEY]?.s() ?: return null
        val dim3 = item[DynamoDBConstants.USAGE_DIM3_KEY]?.s() ?: return null
        val metrics = item
            .filterKeys { it !in RESERVED_KEYS }
            .mapNotNull { (k, v) -> v.n()?.toDoubleOrNull()?.let { k to it } }
            .toMap()
        return UsageRollupRow(category = category, date = date, vendor = vendor, dim3 = dim3, metrics = metrics)
    }

    companion object {
        private const val WRITE_METRIC = "usage_rollup_write_total"
        private const val WRITE_CAP = "cap"
        private const val WRITE_PLATFORM_KEY = "platform_key"
        private const val DEVELOPER_VENDOR = "apikey"
        private const val DEVELOPER_TOTAL_PREFIX = "total#developer#$DEVELOPER_VENDOR#"
        private val RESERVED_KEYS = setOf(
            CUSTOMER_ID_KEY,
            DynamoDBConstants.USAGE_DATE_SORT_KEY,
            DynamoDBConstants.USAGE_CATEGORY_KEY,
            DynamoDBConstants.USAGE_VENDOR_KEY,
            DynamoDBConstants.USAGE_DIM3_KEY
        )
    }
}
