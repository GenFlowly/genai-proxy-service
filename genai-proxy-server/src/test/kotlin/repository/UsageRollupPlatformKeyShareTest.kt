package com.genflowly.repository

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Message
import com.genflowly.models.OtherKeysUsage
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A chat turn on platform key K whose helper ran on another platform key:
 * the retrieval server put the helper's calls on that key, so K gets only
 * the rest of the turn. The customer's own rollup still counts all of it.
 */
class UsageRollupPlatformKeyShareTest {

    private val ddb = mockk<DynamoDbClient>().also {
        every { it.updateItem(any<UpdateItemRequest>()) } returns UpdateItemResponse.builder().build()
    }
    private val keyUsage = mockk<SystemApiKeyUsageRepository>()
    private val delta = slot<KeyUsageDelta>()
    private val repo = UsageRollupRepository(ddb, KotlinLogging.logger("UsageRollupPlatformKeyShareTest"), keyUsage)

    init {
        coEvery { keyUsage.add("SAK-K", "2026-12-16", capture(delta)) } returns Unit
    }

    private fun turn(other: OtherKeysUsage?, costUsd: Double? = 0.0105) = Message(
        conversationId = "conv-1", text = "hi", client = "REACT_APP", role = "assistant", customerId = "CU-1",
        systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")), previousMessageId = null,
        inputTokens = 1200, outputTokens = 300, totalTokens = 1500, tokensReadFromCache = 200, tokensWrittenToCache = 50,
        costUsd = costUsd, platformKeyId = "SAK-K", usageOnOtherKeys = other, createdAt = "2026-12-16T08:00:00Z",
    )

    @Test
    fun `the turn's key gets the turn less what ran on other keys`() = runTest {
        repo.incrementLlmUsage(turn(OtherKeysUsage(400, 100, 50, 10, costUsd = 0.0035)))

        assertEquals(KeyUsageDelta("gpt-5.4-nano", 800, 200, 150, 40, 0.007), delta.captured)
    }

    @Test
    fun `a turn wholly on its own key is written whole`() = runTest {
        repo.incrementLlmUsage(turn(null))

        assertEquals(KeyUsageDelta("gpt-5.4-nano", 1200, 300, 200, 50, 0.0105), delta.captured)
    }

    @Test
    fun `an unpriced part elsewhere leaves the key's cost out, and no count goes below zero`() = runTest {
        repo.incrementLlmUsage(turn(OtherKeysUsage(5000, 100, 0, 0, costUsd = null)))

        assertEquals(KeyUsageDelta("gpt-5.4-nano", 0, 200, 200, 50, null), delta.captured)
    }
}
