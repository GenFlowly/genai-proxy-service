package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_API_KEY_USAGE_TABLE
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.SystemApiKeyUsageTotals
import com.genflowly.repository.KeyUsageDelta
import com.genflowly.repository.SystemApiKeyUsageRepository
import com.genflowly.repository.UsageRollupRepository
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * [SystemApiKeyUsageRepository] on DynamoDB Local: ADDs into one item per
 * key per UTC day with a split by model, and the two window reads; plus the
 * message usage writer adding a platform-key turn to its key.
 */
@Tag("contract")
class SystemApiKeyUsageContractTest {

    private val ddb = DynamoDbLocal.client
    private val usage = SystemApiKeyUsageRepository(ddb)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(SYSTEM_API_KEY_USAGE_TABLE, CUSTOMER_USAGE_TABLE)
    }

    private fun delta(model: String, input: Long = 100, output: Long = 20, cost: Double = 0.5, cacheRead: Long? = null) =
        KeyUsageDelta(model = model, inputTokens = input, outputTokens = output, cacheReadTokens = cacheRead, costUsd = cost)

    @Test
    fun `adds to a day sum per key and per model, whatever the model is called`() = runTest {
        usage.add("SAK1", "2026-12-16", delta("gpt-5-mini", cacheRead = 40))
        usage.add("SAK1", "2026-12-16", delta("gpt-5-mini"))
        usage.add("SAK1", "2026-12-16", delta("claude-3.5#haiku", input = 10, output = 1, cost = 0.25))
        usage.add("SAK2", "2026-12-16", delta("gpt-5"))

        val day = usage.queryDays("SAK1", "2026-12-16", "2026-12-16").single()

        assertEquals("2026-12-16", day.day)
        assertEquals(SystemApiKeyUsageTotals(210, 41, 40, 0, 3, 1.25), day.totals)
        assertEquals(SystemApiKeyUsageTotals(200, 40, 40, 0, 2, 1.0), day.byModel["gpt-5-mini"])
        assertEquals(SystemApiKeyUsageTotals(10, 1, 0, 0, 1, 0.25), day.byModel["claude-3.5#haiku"])
        assertEquals(2, day.byModel.size)
    }

    @Test
    fun `a window is one query across a month boundary, both ends included`() = runTest {
        listOf("2026-11-30", "2026-12-01", "2026-12-15", "2026-12-16", "2026-12-17").forEach { usage.add("SAK1", it, delta("gpt-5")) }

        val totals = usage.queryTotals("SAK1", "2026-11-30", "2026-12-16")

        assertEquals(listOf("2026-11-30", "2026-12-01", "2026-12-15", "2026-12-16"), totals.map { it.first })
        assertEquals(SystemApiKeyUsageTotals(100, 20, 0, 0, 1, 0.5), totals.first().second)
        assertEquals(emptyList(), usage.queryTotals("SAK-none", "2026-11-30", "2026-12-16"))
    }

    @Test
    fun `a turn on a platform key is added to its key, a turn on the customer's own key is not`() = runTest {
        val rollup = UsageRollupRepository(ddb, KotlinLogging.logger("SystemApiKeyUsageContractTest"), keyUsage = usage)
        fun turn(platformKeyId: String?) = Message(
            conversationId = "conv-1", text = "hi", client = "REACT_APP", role = "assistant", customerId = "CU-1",
            systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = null,
            inputTokens = 300, outputTokens = 30, totalTokens = 330, tokensReadFromCache = 100, costUsd = 0.004,
            platformKeyId = platformKeyId, createdAt = "2026-12-16T08:00:00Z",
        )

        rollup.incrementLlmUsage(turn("SAK1"))
        rollup.incrementLlmUsage(turn(null))

        val day = usage.queryDays("SAK1", "2026-12-16", "2026-12-16").single()
        assertEquals(SystemApiKeyUsageTotals(300, 30, 100, 0, 1, 0.004), day.totals)
        assertEquals(setOf("gpt-5.4-nano"), day.byModel.keys)
        assertEquals(2.0, rollup.queryRange("CU-1", "2026-12-16", "2026-12-16").single().metrics["requestCount"])
    }
}
