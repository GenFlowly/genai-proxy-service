package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.Message
import com.genflowly.models.OtherKeysUsage
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.retrieval.ModelUsage
import com.genflowly.models.retrieval.RetrievalResult
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.providers.RunsClient
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PendingRun
import com.genflowly.repository.SystemApiKeysRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import io.mockk.spyk
import io.mockk.verify
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A PAYGO customer's chat turn without a key of their own runs on a platform
 * key: the stateless stream carries the key, a durable run only its id, the
 * key's locked model runs, the reply is attributed to the key, and a key the
 * vendor refuses (401) or limits (429) gives way to the next one without the
 * customer seeing the vendor's words. BYOK turns never touch the pool.
 */
class PaygoChatTurnTest {

    private val keysTable = mockk<SystemApiKeysRepository>()
    private val kms = mockk<KMSProvider>()
    private val pool = spyk(
        PlatformKeyPool(keysTable, kms, AppScope(), null, Clock.fixed(Instant.parse("2026-12-16T10:00:00Z"), ZoneOffset.UTC), nanoTime = { 1L })
    )
    private var rows = listOf<SystemApiKey>()
    private val credentials = mockk<CustomerCredentialsService>()
    private val profiles = mockk<CustomerProfileRepository>()
    private val conversationService = mockk<ConversationService>(relaxed = true)
    private val runsClient = mockk<RunsClient>()
    private val retrieval = mockk<RetrievalServerClient>()

    private val costs = mockk<CostCalculationService>(relaxed = true)

    private val orchestrator = GenerationOrchestrator(
        credentials, mockk(relaxed = true), conversationService, retrieval, mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), costs, mockk(relaxed = true), AppScope(), runsClient,
        mockk(relaxed = true), entitlementServiceWith(),
        chatKeys = ChatKeyResolver(credentials, CustomerAccountCache(profiles, paygoEnabled = true), pool),
    )

    private val startedKeys = mutableListOf<String?>()
    private val startedModels = mutableListOf<String>()
    private val streamCredentials = mutableListOf<Map<String, String>>()
    private val streamKeys = mutableListOf<String?>()
    private val runStreams = mutableMapOf<String, Flow<StreamChunk>>()

    private val stepFailed =
        """{"v":2,"at":20,"type":"step.end","id":"llm:1","status":"error","error":"API key rejected","error_code":"TURN_KEY_REJECTED","error_detail":"Incorrect API key provided: sk-****abcd"}"""
    private val rejected = StreamChunk.Error(
        "API key rejected by the provider (openai)", "auth", "TURN_KEY_REJECTED", mapOf("provider" to "openai"),
        "Incorrect API key provided: sk-****abcd. You can find your API key at your dashboard.",
    )
    private val limited = StreamChunk.Error(
        "Rate limit or quota exceeded (openai)", "rate_limit", "TURN_RATE_LIMIT", mapOf("provider" to "openai"),
        "You exceeded your current quota: limit 10000, used 9999",
    )
    private val answer = listOf(StreamChunk.Content("Hello"), StreamChunk.Usage(10, 5, 15, 0), StreamChunk.StopReason("stop"))

    init {
        coEvery { keysTable.touchLastUsed(any(), any()) } returns Unit
        coEvery { keysTable.queryKind(any()) } answers { rows.filter { it.kind == firstArg<SystemKeyKind>() } }
        coEvery { keysTable.transition(any(), any(), any()) } returns null
        coEvery { kms.decrypt(any()) } answers { "plain-" + firstArg<String>().removePrefix("cipher-") }
        coEvery { credentials.getCustomerApiKeyForVendor(any(), any()) } returns null
        coEvery { credentials.getCustomerApiKeyForVendor(AIVendor.OPENAI, BYOK) } returns "sk-own"
        coEvery { profiles.getAccount(FREE) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        coEvery { profiles.getAccount(BYOK) } returns CustomerAccount(AccountClass.BYOK, null)
        coEvery { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any()) } returns "conv-1"
        coEvery { conversationService.findActiveTurnUserMessage(any(), any(), any(), any()) } returns null
        coEvery {
            runsClient.startRun(
                customerId = any(), client = any(), query = any(), llmProvider = any(), llmModel = capture(startedModels),
                llmMaxTokens = any(), conversationHistory = any(), systemPrompt = any(), agentic = any(),
                queryImages = any(), queryFiles = any(), tools = any(), toolChoice = any(),
                toolResults = any(), responseSchema = any(), memoryEnabled = any(), requestSource = any(),
                graphId = any(), thinkingLevel = any(), runId = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), testRun = any(), graphSnapshot = any(),
                runnerId = any(), codingPreference = any(), platformKeyId = captureNullable(startedKeys),
            )
        } answers { "run_${startedKeys.size}" }
        every { runsClient.streamRun(any(), any()) } answers { runStreams.getValue(firstArg()) }
        every {
            retrieval.retrieveAndGenerateStream(
                customerId = any(), client = any(), query = any(), llmCredentials = capture(streamCredentials),
                llmProvider = any(), llmModel = any(), llmMaxTokens = any(), conversationHistory = any(),
                systemPrompt = any(), agentic = any(), queryImages = any(), queryFiles = any(), tools = any(),
                toolChoice = any(), toolResults = any(), responseSchema = any(), memoryEnabled = any(),
                requestSource = any(), graphId = any(), thinkingLevel = any(), memoryContext = any(),
                entitlements = any(), turnId = any(), platformKeyId = captureNullable(streamKeys),
            )
        } returns flowOf(*answer.toTypedArray())
    }

    private fun key(keyId: String, tier: SystemKeyTier = SystemKeyTier.ANY, lockedModel: String? = null) = SystemApiKey(
        keyId = keyId, kind = SystemKeyKind.LLM, aiVendor = "openai", label = keyId, keyLast4 = "abcd",
        encryptedKey = "cipher-$keyId", tier = tier, status = SystemKeyStatus.ACTIVE, lockedModel = lockedModel,
    )

    private fun load(vararg keys: SystemApiKey) = runBlocking {
        rows = keys.toList()
        pool.refresh()
    }

    /** Runs a streamed turn; the durable runs answer with [runs] in order. */
    private fun turn(customerId: String, agentic: Boolean = true, vararg runs: List<StreamChunk>): Pair<Message, List<String>> = runBlocking {
        runs.forEachIndexed { i, chunks -> runStreams["run_${i + 1}"] = flowOf(*chunks.toTypedArray()) }
        val result = orchestrator.processTextGenerateStreamRequest(
            listOf(AIConfig(AIVendor.OPENAI, "gpt-5")), "", "", "hi", "conv-1", null, "REACT_APP", customerId, agentic = agentic,
        )
        val frames = withTimeout(5_000) { result.flow.toList() }
        val saved = mutableListOf<Message>()
        coVerify { conversationService.addMessageInConversation(capture(saved)) }
        saved.last { it.role == "assistant" } to frames
    }

    @Test
    fun `a PAYGO FREE turn runs durably on a FREE key's id and locked model, and the reply is the key's`() {
        load(key("KF", SystemKeyTier.FREE, lockedModel = "gpt-5-mini"), key("KP", SystemKeyTier.PAID))

        val (reply, frames) = turn(FREE, true, answer)

        assertEquals(listOf<String?>("KF"), startedKeys)
        assertEquals(listOf("gpt-5-mini"), startedModels)
        assertEquals("Hello", reply.text)
        assertEquals("KF", reply.platformKeyId)
        assertEquals("gpt-5-mini", reply.aiConfig.single().model)
        assertFalse(frames.any { "plain-KF" in it })
        val pending = slot<PendingRun>()
        coVerify { conversationService.addPendingRun(FREE, "conv-1", capture(pending)) }
        assertEquals("gpt-5-mini", pending.captured.model)
        verify(exactly = 0) {
            retrieval.retrieveAndGenerateStream(
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
                any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(), any(),
            )
        }
    }

    @Test
    fun `a helper that ran on another platform key is left out of the turn's key, and a BYOK turn has none`() {
        load(key("KF", SystemKeyTier.FREE))
        val helper = ModelUsage("xai", "grok-4.3", 400, 20)
        val withHelper = listOf(
            StreamChunk.Content("Hello"), StreamChunk.Usage(900, 60, 960, 0, onOtherKeys = listOf(helper)), StreamChunk.StopReason("stop"),
        )
        coEvery { costs.otherKeysUsage(listOf(helper)) } returns OtherKeysUsage(400, 20, 0, 0, 0.0021)

        val (reply, _) = turn(FREE, true, withHelper)
        val (own, _) = turn(BYOK, true, withHelper, withHelper)

        assertEquals("KF", reply.platformKeyId)
        assertEquals(900, reply.inputTokens)
        assertEquals(OtherKeysUsage(400, 20, 0, 0, 0.0021), reply.usageOnOtherKeys)
        assertNull(own.usageOnOtherKeys)
        coVerify(exactly = 1) { costs.otherKeysUsage(any()) }
    }

    @Test
    fun `a stateless PAYGO turn sends the platform key in the request, with its id`() {
        load(key("KF", SystemKeyTier.FREE))

        val (reply, _) = turn(FREE, false)

        assertEquals(listOf(mapOf("openai_api_key" to "plain-KF")), streamCredentials)
        assertEquals(listOf<String?>("KF"), streamKeys)
        assertEquals("KF", reply.platformKeyId)
        assertEquals("gpt-5", reply.aiConfig.single().model)
    }

    @Test
    fun `a BYOK turn runs on the customer's own key and never touches the pool`() {
        load(key("KA"))

        val (stateless, _) = turn(BYOK, false)
        val (durable, _) = turn(BYOK, true, answer)

        assertEquals(listOf(mapOf("openai_api_key" to "sk-own")), streamCredentials)
        assertEquals(listOf<String?>(null), streamKeys)
        assertEquals(listOf<String?>(null), startedKeys)
        assertNull(stateless.platformKeyId)
        assertNull(durable.platformKeyId)
        verify(exactly = 0) { pool.select(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a key the vendor rejects is marked INVALID and the turn starts over on the next key, unseen`() {
        load(key("K1"), key("K2"))

        val (reply, frames) = turn(
            FREE, true,
            listOf(StreamChunk.Activity(stepFailed), rejected),
            answer,
        )

        assertEquals(listOf<String?>("K1", "K2"), startedKeys)
        coVerify(timeout = 2_000) { keysTable.transition("K1", "openai", any()) }
        assertTrue(frames.any { it.startsWith("{\"t\":\"cr\"") }, "the client resets: $frames")
        assertFalse(frames.any { "\"t\":\"err\"" in it }, "no error reaches the client: $frames")
        assertFalse(frames.any { "abcd" in it }, "the vendor's words are not shown: $frames")
        assertEquals("Hello", reply.text)
        assertEquals("K2", reply.platformKeyId)
        assertNull(reply.errorJson)
        assertFalse(reply.activityJson.orEmpty().contains("TURN_KEY_REJECTED"))
        coVerify { conversationService.removePendingRun(FREE, "conv-1", PendingRun(reply.messageId, "run_1", "OPENAI", "gpt-5")) }
    }

    @Test
    fun `a rate-limited key cools down without being marked and the next key answers`() {
        load(key("K1"), key("K2"))

        val (reply, frames) = turn(FREE, true, listOf(limited), answer)

        assertEquals(listOf<String?>("K1", "K2"), startedKeys)
        assertEquals("K2", reply.platformKeyId)
        assertFalse(frames.any { "9999" in it })
        coVerify(exactly = 0) { keysTable.transition(any(), any(), any()) }
        verify { pool.coolDown("K1") }
    }

    @Test
    fun `when every key fails the reply ends on NO_PLATFORM_KEY, without the vendor's words`() {
        load(key("K1"))

        val (reply, frames) = turn(FREE, true, listOf(StreamChunk.Activity(stepFailed), rejected))

        assertEquals(listOf<String?>("K1"), startedKeys)
        assertTrue(reply.errorJson.orEmpty().contains("\"code\":\"NO_PLATFORM_KEY\""), reply.errorJson)
        assertTrue(frames.any { "\"t\":\"err\"" in it && "NO_PLATFORM_KEY" in it }, "$frames")
        assertFalse(frames.any { "abcd" in it }, "$frames")
        assertFalse(reply.activityJson.orEmpty().contains("abcd"))
    }

    @Test
    fun `a PAYGO turn with no key for its tier is refused before anything is saved`() {
        load(key("KP", SystemKeyTier.PAID))

        assertFailsWith<NoPlatformKeyException> {
            runBlocking {
                orchestrator.processTextGenerateStreamRequest(
                    listOf(AIConfig(AIVendor.OPENAI, "gpt-5")), "", "", "hi", null, null, "REACT_APP", FREE,
                )
            }
        }
        coVerify(exactly = 0) { conversationService.resolveWritableConversationId(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { conversationService.addMessageInConversation(any()) }
    }

    @Test
    fun `a non-streamed PAYGO turn moves past a rejected key and is attributed to the key that answered`() = runBlocking {
        load(key("K1"), key("K2"))
        val batchKeys = mutableListOf<String?>()
        val batchCredentials = mutableListOf<Map<String, String>>()
        coEvery {
            retrieval.retrieveAndGenerate(
                customerId = any(), client = any(), query = any(), llmCredentials = capture(batchCredentials),
                llmProvider = any(), llmModel = any(), llmMaxTokens = any(), conversationHistory = any(),
                systemPrompt = any(), agentic = any(), queryImages = any(), queryFiles = any(), tools = any(),
                toolChoice = any(), toolResults = any(), responseSchema = any(), memoryEnabled = any(),
                requestSource = any(), graphId = any(), thinkingLevel = any(), memoryContext = any(),
                entitlements = any(), platformKeyId = captureNullable(batchKeys),
            )
        } returnsMany listOf(
            RetrievalResult(null, null, null, null, null, failure = "500 {\"detail\":\"Graph error: AuthenticationError: Error code: 401 - Incorrect API key provided\"}"),
            RetrievalResult("Hi", 10, 5, 15, 0),
        )

        val replies = orchestrator.processTextGenerateRequest(
            listOf(AIConfig(AIVendor.OPENAI, "gpt-5")), "", "", "hi", "conv-1", null, "REACT_APP", FREE,
        )

        assertEquals(listOf<String?>("K1", "K2"), batchKeys)
        assertEquals(listOf(mapOf("openai_api_key" to "plain-K1"), mapOf("openai_api_key" to "plain-K2")), batchCredentials)
        assertEquals("Hi", replies.single().text)
        assertEquals("K2", replies.single().platformKeyId)
        coVerify(timeout = 2_000) { keysTable.transition("K1", "openai", any()) }
    }

    private companion object {
        const val FREE = "CU-free"
        const val BYOK = "CU-byok"
    }
}
