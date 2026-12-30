package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.GenerationMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIVendor
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.retrieval.RetrievalResult
import com.genflowly.models.retrieval.StreamChunk
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.SystemApiKeysRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.spyk
import io.mockk.verify
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Which key a chat turn runs on: the customer's own first, then for PAYGO
 * customers a platform key of their tier (the admin panel's own account:
 * any key), a locked key's model, and what a 401 or 429 on a platform key
 * does. BYOK and unclassified customers never reach the pool.
 */
class ChatKeyResolverTest {

    private val repository = mockk<SystemApiKeysRepository>()
    private val kms = mockk<KMSProvider>()
    private var nanos = 1_000_000_000L
    private val pool = spyk(
        PlatformKeyPool(repository, AppScope(), null,
            Clock.fixed(Instant.parse("2026-12-16T10:00:00Z"), ZoneOffset.UTC), nanoTime = { nanos },
        )
    )
    private val credentials = mockk<CustomerCredentialsService>()
    private val profiles = mockk<CustomerProfileRepository>()
    private val resolver = ChatKeyResolver(credentials, CustomerAccountCache(profiles, paygoEnabled = true), pool)
    private var rows = listOf<SystemApiKey>()

    init {
        coEvery { repository.touchLastUsed(any(), any()) } returns Unit
        coEvery { repository.queryKind(any()) } answers { rows.filter { it.kind == firstArg<SystemKeyKind>() } }
        coEvery { repository.transition(any(), any(), any()) } returns null
        coEvery { credentials.hasCustomerApiKey(any(), any()) } returns false
        coEvery { credentials.hasCustomerApiKey(AIVendor.OPENAI, OWN_KEY) } returns true
        coEvery { profiles.getAccount(any()) } returns CustomerAccount.UNCLASSIFIED
        coEvery { profiles.getAccount(FREE) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        coEvery { profiles.getAccount(PAID) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.PAID)
        coEvery { profiles.getAccount(OWN_KEY) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        coEvery { profiles.getAccount(BYOK) } returns CustomerAccount(AccountClass.BYOK, null)
    }

    private fun key(keyId: String, tier: SystemKeyTier = SystemKeyTier.ANY, vendor: String = "openai", lockedModel: String? = null) =
        SystemApiKey(
            keyId = keyId, kind = SystemKeyKind.LLM, aiVendor = vendor, label = keyId, keyLast4 = "abcd",
            encryptedKey = "cipher-$keyId", tier = tier, status = SystemKeyStatus.ACTIVE, lockedModel = lockedModel,
        )

    private suspend fun load(vararg keys: SystemApiKey) {
        rows = keys.toList()
        pool.refresh()
    }

    private suspend fun resolve(customerId: String, adminPanel: Boolean = false, model: String = "gpt-5") =
        resolver.resolve(customerId, AIVendor.OPENAI, model, adminPanel)

    @Test
    fun `a customer's own key wins and the pool is never asked`() = runTest {
        load(key("KA"))

        val chosen = resolve(OWN_KEY)

        assertEquals(AIVendor.OPENAI, chosen.aiVendor)
        assertNull(chosen.platformKeyId)
        assertEquals("gpt-5", chosen.model)
        verify(exactly = 0) { pool.select(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `BYOK and unclassified customers without a key never touch the pool`() = runTest {
        load(key("KA"))

        listOf(BYOK, "CU-unclassified").forEach { customerId ->
            val refused = assertFailsWith<InvalidInputException> { resolve(customerId) }
            assertEquals(GenerationMessage.GENERATION_API_KEY_NOT_FOUND, refused.serverMessage)
        }
        verify(exactly = 0) { pool.select(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `with PAYGO off a PAYGO customer without a key gets the BYOK answer, with no class read, and the admin panel keeps the pool`() = runTest {
        load(key("KA"))
        val off = ChatKeyResolver(credentials, CustomerAccountCache(profiles), pool)

        listOf(FREE, PAID).forEach { customerId ->
            val refused = assertFailsWith<InvalidInputException> { off.resolve(customerId, AIVendor.OPENAI, "gpt-5") }
            assertEquals(GenerationMessage.GENERATION_API_KEY_NOT_FOUND, refused.serverMessage)
        }
        assertNull(off.resolve(OWN_KEY, AIVendor.OPENAI, "gpt-5").platformKeyId)
        assertEquals("KA", off.resolve(BYOK, AIVendor.OPENAI, "gpt-5", adminPanel = true).platformKeyId)
        verify(exactly = 1) { pool.select(any(), any(), any(), any(), any()) }
        coVerify(exactly = 0) { profiles.getAccount(any()) }
    }

    @Test
    fun `a PAYGO FREE customer runs on FREE and ANY keys, never PAID ones`() = runTest {
        load(key("KF", SystemKeyTier.FREE), key("KP", SystemKeyTier.PAID), key("KA", SystemKeyTier.ANY))

        val picked = (1..6).map { resolve(FREE) }

        assertEquals(setOf("KF", "KA"), picked.map { it.platformKeyId }.toSet())
    }

    @Test
    fun `a PAYGO PAID customer runs on PAID and ANY keys, never FREE ones`() = runTest {
        load(key("KF", SystemKeyTier.FREE), key("KP", SystemKeyTier.PAID), key("KA", SystemKeyTier.ANY))

        assertEquals(setOf("KP", "KA"), (1..6).map { resolve(PAID).platformKeyId }.toSet())
    }

    @Test
    fun `the admin panel's own account runs on any key, whatever its stored class`() = runTest {
        load(key("KF", SystemKeyTier.FREE), key("KP", SystemKeyTier.PAID))

        assertEquals(setOf("KF", "KP"), (1..4).map { resolve(BYOK, adminPanel = true).platformKeyId }.toSet())
    }

    @Test
    fun `no key of the vendor and tier refuses the turn with NO_PLATFORM_KEY`() = runTest {
        load(key("KP", SystemKeyTier.PAID), key("KX", vendor = "anthropic"))

        val refused = assertFailsWith<NoPlatformKeyException> { resolve(FREE) }

        assertEquals("NO_PLATFORM_KEY", refused.serverMessage.name)
    }

    @Test
    fun `a key locked to a model runs that model whatever the turn asked for`() = runTest {
        load(key("KL", lockedModel = "gpt-5-mini"))

        val chosen = resolve(FREE, model = "gpt-5")

        assertEquals("KL", chosen.platformKeyId)
        assertEquals("gpt-5-mini", chosen.model)
    }

    @Test
    fun `a 401 marks the key INVALID and hands out the vendor's next key`() = runTest {
        load(key("K1"), key("K2"))
        val first = resolve(FREE)

        val next = resolver.next(first, KeyFailure.REJECTED)!!

        assertEquals(setOf("K1", "K2"), setOf(first.platformKeyId, next.platformKeyId))
        coVerify(timeout = 2_000) { repository.transition(first.platformKeyId!!, "openai", any()) }
        assertEquals(SystemKeyStatus.INVALID, pool.get(first.platformKeyId!!)?.status)
        assertEquals(next.platformKeyId, resolve(FREE).platformKeyId, "the rejected key is never picked again")
    }

    @Test
    fun `a 429 cools the key down for the next turns too, without marking it`() = runTest {
        load(key("K1"), key("K2"))
        val first = resolve(FREE)

        val next = resolver.next(first, KeyFailure.RATE_LIMITED)!!

        assertTrue(next.platformKeyId != first.platformKeyId)
        assertEquals(next.platformKeyId, resolve(FREE).platformKeyId)
        assertEquals(next.platformKeyId, resolve(FREE).platformKeyId)
        coVerify(exactly = 0) { repository.transition(any(), any(), any()) }
    }

    @Test
    fun `a turn gives up after three keys, and when none is left`() = runTest {
        load(key("K1"), key("K2"), key("K3"), key("K4"))
        var current = resolve(FREE)
        repeat(ChatKeyResolver.MAX_KEYS_PER_TURN - 1) { current = resolver.next(current, KeyFailure.RATE_LIMITED)!! }

        assertNull(resolver.next(current, KeyFailure.RATE_LIMITED))

        load(key("K5"))
        assertNull(resolver.next(resolve(FREE), KeyFailure.RATE_LIMITED))
    }

    @Test
    fun `a customer's own key is never retried, marked or cooled down`() = runTest {
        load(key("KA"))
        val own = resolve(OWN_KEY)

        assertNull(resolver.next(own, KeyFailure.REJECTED))
        assertEquals(KeyFailure.OTHER, resolver.failureOf(own, StreamChunk.Error("rejected", "auth", "TURN_KEY_REJECTED")))
        assertEquals(KeyFailure.OTHER, resolver.failureOf(own, failed("401 invalid_api_key")))
        verify(exactly = 0) { pool.coolDown(any()) }
        verify(exactly = 0) { pool.reportRejected(any(), any()) }
    }

    @Test
    fun `a platform key's stream error is read as rejected, rate limited or neither`() = runTest {
        load(key("KA"))
        val platform = resolve(FREE)
        fun read(type: String?, detail: String?, message: String = "failed") =
            resolver.failureOf(platform, StreamChunk.Error(message, type, detail = detail))

        assertEquals(KeyFailure.REJECTED, read("auth", "Incorrect API key provided: sk-proj-****abcd."))
        assertEquals(KeyFailure.REJECTED, read("auth", null, "API key rejected by the provider (openai)"))
        assertEquals(KeyFailure.OTHER, read("auth", "Error code: 403 - permission denied for this model"))
        assertEquals(KeyFailure.RATE_LIMITED, read("rate_limit", "You exceeded your current quota"))
        assertEquals(KeyFailure.RATE_LIMITED, read(null, "429 Too Many Requests"))
        assertEquals(KeyFailure.OTHER, read("context_length", "prompt is too long"))
        assertEquals(KeyFailure.OTHER, read("transport_error", null))
    }

    @Test
    fun `a turn whose step on a second vendor was answered 401 cools the platform key down and never marks it`() = runTest {
        load(key("K1"), key("K2"))
        val first = resolve(FREE)
        val failure = resolver.failureOf(first, failed("500 ENGINE_GRAPH_FAILED").copy(keyFailure = KeyFailure.REJECTED))

        assertTrue(resolver.next(first, failure)!!.platformKeyId != first.platformKeyId)
        assertEquals(SystemKeyStatus.ACTIVE, pool.get(first.platformKeyId!!)?.status)
        verify(exactly = 0) { pool.reportRejected(any(), any()) }
    }

    private fun failed(text: String) = RetrievalResult(null, null, null, null, null, failure = text)

    @Test
    fun `a vendor's error loses the vendor's own words, our own errors keep their detail`() {
        val rejected = StreamChunk.Error("API key rejected", "auth", "TURN_KEY_REJECTED", mapOf("provider" to "openai"), "Incorrect API key provided: sk-****abcd")
        val limited = StreamChunk.Error("Rate limit", "rate_limit", "TURN_RATE_LIMIT", detail = "Limit 10000, Used 9999")
        val tooLong = StreamChunk.Error("Too long", "context_length", "TURN_CONTEXT_TOO_LONG", detail = "prompt is too long")
        val stepFailed = """{"v":2,"type":"step.end","id":"llm:1","status":"error","error":"API key rejected","error_code":"TURN_KEY_REJECTED","error_detail":"Incorrect API key provided: sk-****abcd"}"""
        val otherStep = """{"v":2,"type":"step.end","id":"llm:1","status":"error","error":"Too long","error_code":"TURN_CONTEXT_TOO_LONG","error_detail":"prompt is too long"}"""
        val ours = StreamChunk.Error("Tool arguments invalid", "validation", "TOOL_ARGUMENTS_INVALID", detail = "missing field 'query'")

        assertNull((ChatKeyResolver.scrub(rejected) as StreamChunk.Error).detail)
        assertEquals(mapOf("provider" to "openai"), (ChatKeyResolver.scrub(rejected) as StreamChunk.Error).params)
        assertNull((ChatKeyResolver.scrub(limited) as StreamChunk.Error).detail)
        assertNull((ChatKeyResolver.scrub(tooLong) as StreamChunk.Error).detail)
        assertEquals(ours, ChatKeyResolver.scrub(ours))
        val scrubbed = (ChatKeyResolver.scrub(StreamChunk.Activity(stepFailed)) as StreamChunk.Activity).json
        assertFalse("abcd" in scrubbed)
        assertTrue("\"error_code\":\"TURN_KEY_REJECTED\"" in scrubbed)
        assertFalse("prompt is too long" in (ChatKeyResolver.scrub(StreamChunk.Activity(otherStep)) as StreamChunk.Activity).json)
    }

    @Test
    fun `a chat key never prints its key`() = runTest {
        load(key("KA"))

        assertFalse("plain-KA" in resolve(FREE).toString())
        assertFalse("sk-own" in resolve(OWN_KEY).toString())
    }

    private companion object {
        const val FREE = "CU-free"
        const val PAID = "CU-paid"
        const val BYOK = "CU-byok"
        const val OWN_KEY = "CU-own-key"
    }
}
