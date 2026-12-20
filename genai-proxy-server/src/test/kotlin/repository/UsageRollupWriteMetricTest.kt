package com.genflowly.repository

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.observability.Metrics
import io.micrometer.prometheusmetrics.PrometheusConfig
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/**
 * Every usage write after a reply is counted in `usage_rollup_write_total{category, result}`,
 * so a write that starts failing shows on the dashboard and alerts, though the reply never waits
 * on it.
 */
class UsageRollupWriteMetricTest {

    private val ddb = mockk<DynamoDbClient>()
    private val repo = UsageRollupRepository(ddb, KotlinLogging.logger("UsageRollupWriteMetricTest"), paygoEnabled = true)

    private fun message(developerKeyId: String? = null) = Message(
        conversationId = "conv-1",
        text = "hello",
        client = "API",
        role = "assistant",
        customerId = "CU-1",
        systemPrompt = "",
        aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano")),
        previousMessageId = null,
        inputTokens = 10,
        outputTokens = 5,
        totalTokens = 15,
        costUsd = 0.0021,
        developerKeyId = developerKeyId,
        createdAt = "2026-11-17T19:00:00Z"
    )

    private fun registry() = PrometheusMeterRegistry(PrometheusConfig.DEFAULT).also { Metrics.init(it, service = "test-svc") }

    private fun PrometheusMeterRegistry.writes(category: String, result: String): Double =
        find("usage_rollup_write_total").tags("category", category, "result", result).counter()?.count() ?: 0.0

    @Test
    fun `each write is counted ok by its category`() = runTest {
        val registry = registry()
        every { ddb.updateItem(any<UpdateItemRequest>()) } returns UpdateItemResponse.builder().build()

        repo.incrementLlmUsage(message(developerKeyId = "KEY-1"))

        assertEquals(1.0, registry.writes("llm", "ok"))
        assertEquals(2.0, registry.writes("cap", "ok"))
        assertEquals(2.0, registry.writes("developer", "ok"))
        assertEquals(0.0, registry.writes("llm", "error"))
    }

    @Test
    fun `with PAYGO off a turn writes no FREE cap counter`() = runTest {
        val registry = registry()
        every { ddb.updateItem(any<UpdateItemRequest>()) } returns UpdateItemResponse.builder().build()

        UsageRollupRepository(ddb, KotlinLogging.logger("UsageRollupWriteMetricTest")).incrementLlmUsage(message())

        assertEquals(1.0, registry.writes("llm", "ok"))
        assertEquals(0.0, registry.writes("cap", "ok"))
        verify(exactly = 0) { ddb.updateItem(match<UpdateItemRequest> { it.key().getValue("usageDate").s().startsWith("cap#") }) }
    }

    @Test
    fun `a failed write is counted as an error and still reaches the caller`() = runTest {
        val registry = registry()
        every { ddb.updateItem(any<UpdateItemRequest>()) } throws DynamoDbException.builder().message("throttled").build()

        assertFailsWith<DynamoDbException> { repo.incrementLlmUsage(message()) }

        assertEquals(1.0, registry.writes("llm", "error"))
        assertEquals(0.0, registry.writes("llm", "ok"))
    }
}
