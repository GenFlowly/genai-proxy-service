package com.genflowly.repository

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.ModelShare
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import java.util.Collections
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A chat turn on OpenAI whose helper ran on xAI: the rollup files the
 * helper's tokens and cost under xAI and its model, the rest under the turn's
 * own vendor and model, and counts the request once, on the turn's row.
 */
class UsageRollupByModelTest {

    private val writes = Collections.synchronizedList(mutableListOf<UpdateItemRequest>())
    private val ddb = mockk<DynamoDbClient>().also {
        every { it.updateItem(any<UpdateItemRequest>()) } answers {
            writes += firstArg<UpdateItemRequest>()
            UpdateItemResponse.builder().build()
        }
    }
    private val repo = UsageRollupRepository(ddb, KotlinLogging.logger("UsageRollupByModelTest"))

    private fun turn(shares: List<ModelShare>) = Message(
        conversationId = "conv-1", text = "hi", client = "REACT_APP", role = "assistant", customerId = "CU-1",
        systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = null,
        inputTokens = 3000, outputTokens = 700, totalTokens = 3700, tokensReadFromCache = 200, tokensWrittenToCache = 50,
        reasoningTokens = 100, audioInputTokens = 40, costUsd = 0.0123, reasoningCostUsd = 0.0004,
        usageByModel = shares, createdAt = "2026-12-21T08:00:00Z",
    )

    /** Each row written, by its sort key: the numbers it ADDs, by attribute name. */
    private fun rows(): Map<String, Map<String, String>> = writes.associate { req ->
        val names = req.expressionAttributeNames()
        val adds = req.updateExpression().substringAfter("ADD ").split(", ").associate { part ->
            val (attr, value) = part.trim().split(" ")
            (names[attr] ?: attr) to req.expressionAttributeValues().getValue(value).n()
        }
        req.key().getValue("usageDate").s() to adds
    }

    @Test
    fun `a helper on another vendor is filed under that vendor and model, the rest under the turn's`() = runTest {
        repo.incrementLlmUsage(turn(listOf(
            ModelShare(AIVendor.OPENAI, "gpt-5.4-nano", 2000, 500, 200, 50, 60, costUsd = 0.0023, reasoningCostUsd = 0.0001),
            ModelShare(AIVendor.of("xai"), "grok-4.3", 1000, 200, 0, 0, 40, costUsd = 0.01, reasoningCostUsd = 0.0003),
        )))

        assertEquals(
            mapOf(
                "2026-12-21#llm#OPENAI#gpt-5.4-nano" to mapOf(
                    "requestCount" to "1", "costUsd" to "0.0023", "reasoningCostUsd" to "1.0E-4",
                    "inputTokens" to "2000", "outputTokens" to "500", "totalTokens" to "2500",
                    "cacheReadTokens" to "200", "cacheWriteTokens" to "50", "reasoningTokens" to "60",
                    "audioInputTokens" to "40",
                ),
                "2026-12-21#llm#xai#grok-4.3" to mapOf(
                    "costUsd" to "0.01", "reasoningCostUsd" to "3.0E-4",
                    "inputTokens" to "1000", "outputTokens" to "200", "totalTokens" to "1200",
                    "cacheReadTokens" to "0", "cacheWriteTokens" to "0", "reasoningTokens" to "40",
                ),
            ),
            rows(),
        )
    }

    @Test
    fun `an unpriced helper adds its tokens and no cost, and the turn's row keeps its own cost`() = runTest {
        repo.incrementLlmUsage(turn(listOf(
            ModelShare(AIVendor.OPENAI, "gpt-5.4-nano", 2000, 500, 200, 50, 100, costUsd = 0.0023),
            ModelShare(AIVendor.of("xai"), "grok-unpriced", 1000, 200),
        )).copy(costUsd = null, reasoningCostUsd = null))

        val rows = rows()
        assertEquals("0.0023", rows.getValue("2026-12-21#llm#OPENAI#gpt-5.4-nano")["costUsd"])
        assertEquals(
            mapOf("inputTokens" to "1000", "outputTokens" to "200", "totalTokens" to "1200",
                "cacheReadTokens" to "0", "cacheWriteTokens" to "0", "reasoningTokens" to "0"),
            rows.getValue("2026-12-21#llm#xai#grok-unpriced"),
        )
    }

    @Test
    fun `a turn on its own model alone is one row with the message's totals`() = runTest {
        repo.incrementLlmUsage(turn(emptyList()))

        assertEquals(listOf("2026-12-21#llm#OPENAI#gpt-5.4-nano"), rows().keys.toList())
        assertEquals("3000", rows().values.single()["inputTokens"])
        assertEquals("0.0123", rows().values.single()["costUsd"])
    }
}
