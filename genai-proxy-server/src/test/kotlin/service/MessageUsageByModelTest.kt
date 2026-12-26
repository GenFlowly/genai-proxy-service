package com.genflowly.service

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Conversation
import com.genflowly.models.Message
import com.genflowly.models.ModelCostShare
import com.genflowly.models.ModelShare
import com.genflowly.models.ShareRole
import com.genflowly.repository.ConversationRepository
import com.genflowly.repository.ShareRepository
import com.genflowly.repository.UsageRollupRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/**
 * A reply that ran on more than one model (here an OpenAI turn with an xAI
 * helper) keeps its split by model on its message row, and the message APIs
 * the apps read for the Tokens card return it, with no read beyond the row.
 */
class MessageUsageByModelTest {

    private val conv = "conv-1"
    private val author = "cust-author"

    private val shares = listOf(
        ModelShare(AIVendor.OPENAI, "gpt-5.4-nano", inputTokens = 900, outputTokens = 120, cacheReadTokens = 300,
            cacheWriteTokens = 40, reasoningTokens = 30, costUsd = 0.0004, reasoningCostUsd = 0.00001),
        ModelShare(AIVendor.of("xai"), "grok-4.3", inputTokens = 1_000, outputTokens = 178, costUsd = 0.0007),
    )

    private fun reply(usageByModel: List<ModelShare> = shares) = Message(
        messageId = "m-2", conversationId = conv, text = "hi", client = "REACT_APP", role = "assistant",
        customerId = author, sequence = 2, systemPrompt = "", aiConfig = listOf(AIConfig(AIVendor.OPENAI, "gpt-5.4-nano")),
        previousMessageId = "m-1", inputTokens = 1_900, outputTokens = 298, totalTokens = 2_198,
        tokensReadFromCache = 300, costUsd = 0.0011, usageByModel = usageByModel,
    )

    private val expectedShares = listOf(
        ModelCostShare("OPENAI", "gpt-5.4-nano", inputTokens = 900, outputTokens = 120, tokensReadFromCache = 300, costUsd = 0.0004),
        ModelCostShare("xai", "grok-4.3", inputTokens = 1_000, outputTokens = 178, costUsd = 0.0007),
    )

    // ── The message row ───────────────────────────────────────────────────────

    private val client = mockk<DynamoDbClient>()
    private val repository = ConversationRepository(client, mockk<KLogger>(relaxed = true), mockk<UsageRollupRepository>(relaxed = true))

    private fun saved(message: Message): PutItemRequest {
        val put = slot<PutItemRequest>()
        every { client.putItem(capture(put)) } returns PutItemResponse.builder().build()
        kotlinx.coroutines.runBlocking { repository.createMessage(message) }
        return put.captured
    }

    @Test
    fun `the split is stored compactly on the message row and read back with it`() = runTest {
        val item = saved(reply()).item()
        assertEquals(
            """[{"aiVendor":"OPENAI","model":"gpt-5.4-nano","inputTokens":900,"outputTokens":120,"tokensReadFromCache":300,"costUsd":4.0E-4},""" +
                """{"aiVendor":"xai","model":"grok-4.3","inputTokens":1000,"outputTokens":178,"costUsd":7.0E-4}]""",
            item.getValue("usageByModelJson").s(),
        )

        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(item).build()
        val read = assertNotNull(repository.getMessage(conv, "m-2"))
        assertEquals(expectedShares, read.costShares())
        assertEquals(0.0011, read.costUsd)
    }

    @Test
    fun `a reply on one model stores no split`() = runTest {
        val item = saved(reply(usageByModel = emptyList())).item()
        assertFalse("usageByModelJson" in item)

        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(item).build()
        assertNull(assertNotNull(repository.getMessage(conv, "m-2")).costShares())
    }

    @Test
    fun `a row whose split can't be read comes back without one`() = runTest {
        val item = saved(reply()).item().toMutableMap()
        item["usageByModelJson"] = software.amazon.awssdk.services.dynamodb.model.AttributeValue.builder().s("not json").build()
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(item).build()
        assertNull(assertNotNull(repository.getMessage(conv, "m-2")).costShares())
    }

    // ── The message APIs ──────────────────────────────────────────────────────

    private val conversationRepo = mockk<ConversationRepository>(relaxed = true)
    private val shareRepo = mockk<ShareRepository>(relaxed = true)
    private val service = ConversationService(conversationRepo, shareRepo, mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()))

    private fun prompt() = Message(
        messageId = "m-1", conversationId = conv, text = "hello", client = "REACT_APP", role = "user",
        customerId = author, sequence = 1, systemPrompt = "", aiConfig = emptyList(), previousMessageId = null,
    )

    @Test
    fun `the usage endpoint returns the split to the turn's author without reading anything but the message`() = runTest {
        coEvery { conversationRepo.getMessage(conv, "m-2") } returns reply()
        val usage = assertNotNull(service.getMessageUsage(conv, "m-2", author))
        assertEquals(expectedShares, usage.usageByModel)
        assertEquals(0.0011, usage.costUsd)
        assertEquals(1_900, usage.inputTokens)
        coVerify(exactly = 0) { conversationRepo.getConversationById(any()) }
    }

    @Test
    fun `the usage endpoint answers the reply's author, and no one else`() = runTest {
        coEvery { conversationRepo.getMessage(conv, "m-2") } returns reply()
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = author, client = "REACT_APP")
        coEvery { shareRepo.getConversationShare(conv, "cust-viewer") } returns ShareRole.VIEW
        coEvery { shareRepo.getConversationShare(conv, "cust-stranger") } returns null
        coEvery { shareRepo.getConversationShare(conv, "PUBLIC") } returns null

        assertEquals(expectedShares, service.getMessageUsage(conv, "m-2", author)?.usageByModel)
        assertNull(service.getMessageUsage(conv, "m-2", "cust-viewer"))
        assertNull(service.getMessageUsage(conv, "m-2", "cust-stranger"))
    }

    @Test
    fun `a reply on one model has no split in the usage endpoint`() = runTest {
        coEvery { conversationRepo.getMessage(conv, "m-2") } returns reply(usageByModel = emptyList())
        assertNull(assertNotNull(service.getMessageUsage(conv, "m-2", author)).usageByModel)
    }

    @Test
    fun `the conversation carries each reply's split, the reply's totals as they were`() = runTest {
        coEvery { conversationRepo.getConversationById(conv) } returns Conversation(conversationId = conv, customerId = author, client = "REACT_APP")
        coEvery { conversationRepo.getMessagesForConversation(conv) } returns listOf(prompt(), reply())

        val response = service.getConversationHistory(conv, author).promptAndResponseList.single().responses!!.single()
        assertEquals(expectedShares, response.usageByModel)
        assertEquals(0.0011, response.costUsd)
        assertEquals(1_900, response.inputTokens)
    }
}
