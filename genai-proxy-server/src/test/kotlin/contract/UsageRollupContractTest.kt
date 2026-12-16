package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.USAGE_DATE_SORT_KEY
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.UsageRollupRow
import com.genflowly.repository.UsageRateCardRepository
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.UsageSummaryService
import io.mockk.coEvery
import io.mockk.mockk
import com.genflowly.repository.batchGetWithRetry
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * CustomerAIUsage on DynamoDB Local: the existing writer and range reader
 * across month and year boundaries, and the documented item conventions
 * (cap counters, audio and extra.* buckets) written the way the usage
 * writers will write them.
 */
@Tag("contract")
class UsageRollupContractTest {

    private val ddb = DynamoDbLocal.client
    private val repo = UsageRollupRepository(ddb, KotlinLogging.logger("UsageRollupContractTest"))

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_USAGE_TABLE)
    }

    private fun turn(createdAt: String, costUsd: Double = 0.01, inputTokens: Int = 100, developerKeyId: String? = null) = Message(
        conversationId = "conv-1",
        text = "hello",
        client = "REACT_APP",
        role = "assistant",
        customerId = CUSTOMER,
        systemPrompt = "",
        aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano")),
        previousMessageId = null,
        inputTokens = inputTokens,
        outputTokens = 20,
        totalTokens = inputTokens + 20,
        costUsd = costUsd,
        developerKeyId = developerKeyId,
        createdAt = createdAt
    )

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Number) = AttributeValue.builder().n(value.toString()).build()
    private fun key(sortKey: String) = mapOf(CUSTOMER_ID_KEY to s(CUSTOMER), USAGE_DATE_SORT_KEY to s(sortKey))

    private fun List<UsageRollupRow>.dates() = map { it.date }

    @Test
    fun `a range across a month boundary returns exactly the days inside it`() = runTest {
        listOf("2026-01-30", "2026-01-31", "2026-02-01", "2026-02-02", "2026-02-28", "2026-03-01").forEach {
            repo.incrementLlmUsage(turn("${it}T12:00:00Z"))
        }

        assertEquals(listOf("2026-01-31", "2026-02-01"), repo.queryRange(CUSTOMER, "2026-01-31", "2026-02-01").dates())
        assertEquals(
            listOf("2026-02-01", "2026-02-02", "2026-02-28"),
            repo.queryRange(CUSTOMER, "2026-02-01", "2026-02-28").dates()
        )
        assertEquals(emptyList(), repo.queryRange("CU-other", "2026-01-01", "2026-12-31"))
    }

    @Test
    fun `a range across a year boundary includes both end days`() = runTest {
        listOf("2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02").forEach {
            repo.incrementLlmUsage(turn("${it}T23:59:59Z"))
        }

        assertEquals(listOf("2025-12-31", "2026-01-01"), repo.queryRange(CUSTOMER, "2025-12-31", "2026-01-01").dates())
    }

    @Test
    fun `turns on the same day and model add into one row`() = runTest {
        repo.incrementLlmUsage(turn("2026-02-10T08:00:00Z", costUsd = 0.25, inputTokens = 100))
        repo.incrementLlmUsage(turn("2026-02-10T20:00:00Z", costUsd = 0.5, inputTokens = 300))

        val row = repo.queryRange(CUSTOMER, "2026-02-10", "2026-02-10").single()
        assertEquals("OPENAI", row.vendor)
        assertEquals("gpt-5.4-nano", row.dim3)
        assertEquals(2.0, row.metrics["requestCount"])
        assertEquals(0.75, row.metrics["costUsd"])
        assertEquals(400.0, row.metrics["inputTokens"])
    }

    @Test
    fun `cap counters are created by their first ADD and read back with one BatchGetItem`() = runTest {
        repeat(3) {
            listOf("cap#2026-02", "cap#2026-02-28").forEach { sortKey -> addCap(sortKey, costUsd = 0.125) }
        }

        val items = ddb.batchGetWithRetry(
            CUSTOMER_USAGE_TABLE,
            listOf(key("cap#2026-02"), key("cap#2026-02-28")),
            projectionExpression = "#ud, costUsd, requestCount",
            expressionAttributeNames = mapOf("#ud" to USAGE_DATE_SORT_KEY)
        ).associateBy { it.getValue(USAGE_DATE_SORT_KEY).s() }

        listOf("cap#2026-02", "cap#2026-02-28").forEach { sortKey ->
            assertEquals("0.375", items.getValue(sortKey).getValue("costUsd").n())
            assertEquals("3", items.getValue(sortKey).getValue("requestCount").n())
        }
    }

    @Test
    fun `cap counters and all-time rows never appear in a date range`() = runTest {
        repo.incrementLlmUsage(turn("2026-02-28T12:00:00Z", developerKeyId = "KEY-1"))
        addCap("cap#2026-02", costUsd = 1.0)
        addCap("cap#2026-02-28", costUsd = 1.0)

        val rows = repo.queryRange(CUSTOMER, "2026-01-01", "2026-12-31")

        assertEquals(listOf("developer", "llm"), rows.map { it.category.storageKey })
        assertEquals(listOf("2026-02-28", "2026-02-28"), rows.dates())
    }

    @Test
    fun `audio and extra buckets added with attribute names come back as row metrics`() = runTest {
        repo.incrementLlmUsage(turn("2026-02-14T12:00:00Z"))
        repeat(2) {
            ddb.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_USAGE_TABLE)
                    .key(key("2026-02-14#llm#OPENAI#gpt-5.4-nano"))
                    .updateExpression("ADD audioInputTokens :ai, audioOutputTokens :ao, #x0 :x0")
                    .expressionAttributeNames(mapOf("#x0" to "extra.accepted_prediction_tokens"))
                    .expressionAttributeValues(mapOf(":ai" to n(40), ":ao" to n(15), ":x0" to n(7)))
                    .build()
            )
        }

        val metrics = repo.queryRange(CUSTOMER, "2026-02-14", "2026-02-14").single().metrics

        assertEquals(80.0, metrics["audioInputTokens"])
        assertEquals(30.0, metrics["audioOutputTokens"])
        assertEquals(14.0, metrics["extra.accepted_prediction_tokens"])
        assertEquals(1.0, metrics["requestCount"])
    }

    @Test
    fun `the writer adds a turn's audio and vendor-named buckets to its row`() = runTest {
        val audioTurn = turn("2026-03-31T12:00:00Z").copy(
            audioInputTokens = 320,
            audioOutputTokens = 200,
            extraTokens = mapOf("cache_1h" to 500L, "accepted_prediction_tokens" to 40L, "bad.name" to 9L),
        )
        repo.incrementLlmUsage(audioTurn)
        repo.incrementLlmUsage(audioTurn.copy(extraTokens = mapOf("cache_1h" to 25L)))
        repo.incrementLlmUsage(turn("2026-04-01T00:00:00Z"))

        val (march, april) = repo.queryRange(CUSTOMER, "2026-03-31", "2026-04-01")
        assertEquals(640.0, march.metrics["audioInputTokens"])
        assertEquals(400.0, march.metrics["audioOutputTokens"])
        assertEquals(mapOf("accepted_prediction_tokens" to 40L, "cache_1h" to 525L), march.extraBuckets())
        assertEquals(null, march.metrics["extra.bad.name"])
        assertEquals(emptyMap(), april.extraBuckets())
        assertEquals(null, april.metrics["audioInputTokens"])
    }

    @Test
    fun `the admin report reads every category of a window across a month end with one query`() = runTest {
        repo.incrementLlmUsage(turn("2026-03-31T23:00:00Z").copy(extraTokens = mapOf("cache_5m" to 10L)))
        repo.incrementLlmUsage(turn("2026-04-01T01:00:00Z"))
        repo.incrementLlmUsage(turn("2026-04-02T01:00:00Z"))
        libraryRow("2026-03-31#vector_db#milvus#describe_collection", "vector_db", "milvus", "describe_collection", "opCount" to 3)
        libraryRow("2026-04-01#embedding#VOYAGE#voyage-3.5", "embedding", "VOYAGE", "voyage-3.5",
            "requestCount" to 2, "totalTokens" to 300, "costUsd" to 0.000018)
        libraryRow("2026-04-01#web_search#tavily#basic", "web_search", "tavily", "basic", "requestCount" to 1, "creditCount" to 1)
        val rates = mockk<UsageRateCardRepository> { coEvery { getRates("web_search") } returns mapOf("basic" to 0.008) }

        val report = UsageSummaryService(repo, rates).getCustomerUsageReport(CUSTOMER, "2026-03-31", "2026-04-01").toResponse()

        assertEquals(2L, report.totals.llmRequests)
        assertEquals(0.02, report.totals.llmCostUsd)
        assertEquals(mapOf("cache_5m" to 10L), report.llm.single().extra)
        assertEquals(listOf("describe_collection" to 3L), report.vectorDb.map { it.operation to it.count })
        assertEquals(2L to 300L, report.embeddings.single().let { it.calls to it.tokens })
        assertEquals(0.008, report.totals.webSearchCostUsd)
        assertEquals(listOf("2026-03-31", "2026-04-01"), report.byDay.map { it.date }.distinct())
    }

    @Test
    fun `an extra bucket written without an attribute name is a map path and fails`() {
        assertFailsWith<DynamoDbException> {
            ddb.updateItem(
                UpdateItemRequest.builder()
                    .tableName(CUSTOMER_USAGE_TABLE)
                    .key(key("2026-02-14#llm#OPENAI#gpt-5.4-nano"))
                    .updateExpression("ADD extra.accepted_prediction_tokens :x0")
                    .expressionAttributeValues(mapOf(":x0" to n(7)))
                    .build()
            )
        }
    }

    /** A row as the encoding library's writers leave it. */
    private fun libraryRow(sortKey: String, category: String, vendor: String, dim3: String, vararg counts: Pair<String, Number>) {
        ddb.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_USAGE_TABLE)
                .key(key(sortKey))
                .updateExpression(
                    "SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD " +
                        counts.indices.joinToString(", ") { "#c$it :c$it" }
                )
                .expressionAttributeNames(
                    mapOf("#cat" to "category", "#ven" to "vendor", "#d3" to "dim3") +
                        counts.withIndex().associate { (i, c) -> "#c$i" to c.first }
                )
                .expressionAttributeValues(
                    mapOf(":cat" to s(category), ":ven" to s(vendor), ":d3" to s(dim3)) +
                        counts.withIndex().associate { (i, c) -> ":c$i" to n(c.second) }
                )
                .build()
        )
    }

    private fun addCap(sortKey: String, costUsd: Double) {
        ddb.updateItem(
            UpdateItemRequest.builder()
                .tableName(CUSTOMER_USAGE_TABLE)
                .key(key(sortKey))
                .updateExpression("ADD costUsd :cost, requestCount :one")
                .expressionAttributeValues(mapOf(":cost" to n(costUsd), ":one" to n(1)))
                .build()
        )
    }

    private companion object {
        const val CUSTOMER = "CU-contract"
    }
}
