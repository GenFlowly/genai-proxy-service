package com.genflowly.repository

import com.genflowly.DynamoDBConstants.AGENT_PROVIDER_STATS_TABLE
import com.genflowly.DynamoDBConstants.PROVIDER_STATS_AGENT_KEY
import com.genflowly.DynamoDBConstants.PROVIDER_STATS_RECORD_KEY
import com.genflowly.models.api.ProviderClaimCounts
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutRequest
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.WriteRequest

/** One comparison run's counts for one vendor + model. */
data class ProviderStatsRow(
    val runId: String,
    /** ISO-8601 UTC. */
    val recordedAt: String,
    val counts: ProviderClaimCounts,
)

/**
 * Data access for the AgentProviderStats table: PK "customerId#graphId", SK
 * "recordedAt#runId#vendor#model", one row per vendor + model per comparison
 * run. Every read carries the account, and the sort key orders rows by time,
 * so a date range is one key condition.
 */
class ProviderStatsRepository(
    private val dynamoDbClient: DynamoDbClient,
    private val logger: KLogger,
) {

    suspend fun putRun(customerId: String, graphId: String, rows: List<ProviderStatsRow>) = withContext(Dispatchers.IO) {
        rows.chunked(MAX_BATCH).forEach { chunk ->
            var pending: List<WriteRequest> = chunk.map { row ->
                WriteRequest.builder().putRequest(PutRequest.builder().item(itemOf(customerId, graphId, row)).build()).build()
            }
            var attempt = 0
            while (pending.isNotEmpty() && attempt++ < MAX_ATTEMPTS) {
                val response = dynamoDbClient.batchWriteItem(
                    BatchWriteItemRequest.builder().requestItems(mapOf(AGENT_PROVIDER_STATS_TABLE to pending)).build()
                )
                pending = response.unprocessedItems()[AGENT_PROVIDER_STATS_TABLE].orEmpty()
            }
            check(pending.isEmpty()) { "${pending.size} provider stats rows weren't written." }
        }
        logger.info("Recorded provider stats of run ${rows.firstOrNull()?.runId} for $customerId on $graphId (${rows.size} rows)")
    }

    /** The rows recorded between [fromKey] and [toKey] (sort-key bounds, inclusive), oldest first. */
    suspend fun rows(customerId: String, graphId: String, fromKey: String?, toKey: String?): List<ProviderStatsRow> =
        withContext(Dispatchers.IO) {
            val names = mapOf("#a" to PROVIDER_STATS_AGENT_KEY, "#r" to PROVIDER_STATS_RECORD_KEY)
            val values = mutableMapOf(":a" to s(agentKey(customerId, graphId)))
            val condition = when {
                fromKey != null && toKey != null -> "#a = :a AND #r BETWEEN :from AND :to"
                fromKey != null -> "#a = :a AND #r >= :from"
                toKey != null -> "#a = :a AND #r <= :to"
                else -> "#a = :a"
            }
            fromKey?.let { values[":from"] = s(it) }
            toKey?.let { values[":to"] = s(it) }
            val usedNames = if (condition.contains("#r")) names else names - "#r"
            val items = mutableListOf<Map<String, AttributeValue>>()
            var startKey: Map<String, AttributeValue>? = null
            do {
                val builder = QueryRequest.builder()
                    .tableName(AGENT_PROVIDER_STATS_TABLE)
                    .keyConditionExpression(condition)
                    .expressionAttributeNames(usedNames)
                    .expressionAttributeValues(values)
                if (!startKey.isNullOrEmpty()) builder.exclusiveStartKey(startKey)
                val response = dynamoDbClient.query(builder.build())
                items.addAll(response.items())
                startKey = if (response.hasLastEvaluatedKey()) response.lastEvaluatedKey() else null
            } while (!startKey.isNullOrEmpty())
            items.map(::rowOf)
        }

    private fun itemOf(customerId: String, graphId: String, row: ProviderStatsRow): Map<String, AttributeValue> {
        val c = row.counts
        return mapOf(
            PROVIDER_STATS_AGENT_KEY to s(agentKey(customerId, graphId)),
            PROVIDER_STATS_RECORD_KEY to s(listOf(row.recordedAt, row.runId, c.vendor, c.model).joinToString("#")),
            "customerId" to s(customerId),
            "graphId" to s(graphId),
            "runId" to s(row.runId),
            "recordedAt" to s(row.recordedAt),
            "vendor" to s(c.vendor),
            "model" to s(c.model),
            "claims" to n(c.claims),
            "agreed" to n(c.agreed),
            "disputed" to n(c.disputed),
            "omitted" to n(c.omitted),
            "supported" to n(c.supported),
            "contradicted" to n(c.contradicted),
            "noEvidence" to n(c.noEvidence),
        )
    }

    private fun rowOf(item: Map<String, AttributeValue>): ProviderStatsRow {
        fun int(key: String) = item[key]?.n()?.toIntOrNull() ?: 0
        return ProviderStatsRow(
            runId = item["runId"]?.s().orEmpty(),
            recordedAt = item["recordedAt"]?.s().orEmpty(),
            counts = ProviderClaimCounts(
                vendor = item["vendor"]?.s().orEmpty(),
                model = item["model"]?.s().orEmpty(),
                claims = int("claims"),
                agreed = int("agreed"),
                disputed = int("disputed"),
                omitted = int("omitted"),
                supported = int("supported"),
                contradicted = int("contradicted"),
                noEvidence = int("noEvidence"),
            ),
        )
    }

    private fun agentKey(customerId: String, graphId: String) = "$customerId#$graphId"
    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Int) = AttributeValue.builder().n(value.toString()).build()

    private companion object {
        const val MAX_BATCH = 25
        const val MAX_ATTEMPTS = 5
    }
}
