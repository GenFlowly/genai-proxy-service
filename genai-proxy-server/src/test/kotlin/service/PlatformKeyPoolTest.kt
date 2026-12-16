package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemKeyTransition
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The in-memory pool: what one load reads and decrypts, and the order
 * [PlatformKeyPool.select] hands keys out in.
 */
class PlatformKeyPoolTest {

    private val repository = mockk<SystemApiKeysRepository>()
    private val kms = mockk<KMSProvider>()
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val now = Instant.parse("2026-12-16T10:00:00Z")
    private var tableRows = listOf<SystemApiKey>()
    private var nanos = 1_000_000_000L
    private val pool = PlatformKeyPool(repository, kms, AppScope(), versions, Clock.fixed(now, ZoneOffset.UTC), nanoTime = { nanos })

    init {
        coEvery { repository.touchLastUsed(any(), any()) } returns Unit
        coEvery { repository.queryKind(any()) } answers { tableRows.filter { it.kind == firstArg<SystemKeyKind>() } }
        coEvery { kms.decrypt(any()) } answers { "plain-" + firstArg<String>().removePrefix("cipher-") }
    }

    private fun key(
        keyId: String,
        vendor: String = "openai",
        status: SystemKeyStatus = SystemKeyStatus.ACTIVE,
        tier: SystemKeyTier = SystemKeyTier.ANY,
        kind: SystemKeyKind = SystemKeyKind.LLM,
        lockedModel: String? = null,
        retireAt: String? = null,
        updatedAt: String = "2026-12-01T00:00:00Z",
    ) = SystemApiKey(
        keyId = keyId, kind = kind, aiVendor = vendor, label = keyId, keyLast4 = "abcd", encryptedKey = "cipher-$keyId",
        tier = tier, status = status, lockedModel = lockedModel, retireAt = retireAt, updatedAt = updatedAt,
    )

    private suspend fun load(vararg rows: SystemApiKey) {
        tableRows = rows.toList()
        pool.refresh()
    }

    private fun pick(tier: SystemKeyTier = SystemKeyTier.FREE, model: String? = "gpt-5-mini", exclude: Set<String> = emptySet()) =
        pool.select(SystemKeyKind.LLM, "openai", tier, model, exclude)

    @Test
    fun `one load is one query per kind, and a key is decrypted once per ciphertext`() = runTest {
        load(key("K1"), key("K2", status = SystemKeyStatus.STANDBY), key("K3", kind = SystemKeyKind.EMBEDDING, vendor = "voyage"))
        pool.refresh()

        coVerify(exactly = 2) { repository.queryKind(SystemKeyKind.LLM) }
        coVerify(exactly = 2) { repository.queryKind(SystemKeyKind.VECTOR_DB) }
        coVerify(exactly = 1) { kms.decrypt("cipher-K1") }
        coVerify(exactly = 1) { kms.decrypt("cipher-K3") }
        coVerify(exactly = 0) { kms.decrypt("cipher-K2") }
        assertEquals(listOf("K1", "K2", "K3"), pool.keys().map { it.keyId })
        assertTrue(pool.awaitLoaded())
    }

    @Test
    fun `the boot step runs before the first load, and its failure doesn't stop the load`() = runBlocking {
        val order = java.util.Collections.synchronizedList(mutableListOf<String>())
        coEvery { repository.queryKind(any()) } answers { order += "load"; emptyList() }

        val job = pool.start { order += "migrate"; error("boom") }
        assertTrue(pool.awaitLoaded(java.time.Duration.ofSeconds(10)))
        job.cancel()

        assertEquals("migrate", order.first())
        assertTrue("load" in order)
    }

    @Test
    fun `a rotated ciphertext is decrypted again`() = runTest {
        load(key("K1"))
        load(key("K1").copy(encryptedKey = "cipher-K1v2"))

        assertEquals("plain-K1v2", pick()?.apiKey)
        coVerify(exactly = 1) { kms.decrypt("cipher-K1v2") }
    }

    @Test
    fun `ACTIVE keys go before RETIRING ones, then the least recently picked`() = runTest {
        load(
            key("K3", status = SystemKeyStatus.RETIRING, retireAt = "2026-12-20T00:00:00Z"),
            key("K1"),
            key("K2"),
        )

        assertEquals(listOf("K1", "K2", "K1", "K2"), (1..4).map { pick()?.keyId })
        assertEquals("K3", pick(exclude = setOf("K1", "K2"))?.keyId)
    }

    @Test
    fun `a customer's tier sees its own keys and ANY keys, and the admin tier sees all`() = runTest {
        load(key("KF", tier = SystemKeyTier.FREE), key("KP", tier = SystemKeyTier.PAID), key("KA", tier = SystemKeyTier.ANY))

        assertEquals(setOf("KF", "KA"), (1..4).mapNotNull { pick(SystemKeyTier.FREE)?.keyId }.toSet())
        assertEquals(setOf("KP", "KA"), (1..4).mapNotNull { pick(SystemKeyTier.PAID)?.keyId }.toSet())
        assertEquals(setOf("KF", "KP", "KA"), (1..6).mapNotNull { pick(SystemKeyTier.ANY)?.keyId }.toSet())
        assertEquals(listOf("openai"), pool.vendors(SystemKeyKind.LLM, SystemKeyTier.PAID))
    }

    @Test
    fun `a locked key runs its model whatever is asked, and an unlocked key needs a model`() = runTest {
        load(key("K1", lockedModel = "gpt-5-nano"))
        assertEquals("gpt-5-nano", pick(model = "gpt-5")?.model)
        assertEquals("gpt-5-nano", pick(model = null)?.model)

        load(key("K2"))
        assertNull(pick(model = null))
        assertEquals("gpt-5", pick(model = "gpt-5")?.model)
    }

    @Test
    fun `STANDBY, INVALID, RETIRED and past-due RETIRING keys are never picked`() = runTest {
        load(
            key("K1", status = SystemKeyStatus.STANDBY),
            key("K2", status = SystemKeyStatus.INVALID),
            key("K3", status = SystemKeyStatus.RETIRED),
            key("K4", status = SystemKeyStatus.RETIRING, retireAt = "2026-12-16T09:59:59Z"),
        )
        assertNull(pick())
        assertEquals(emptyList(), pool.vendors(SystemKeyKind.LLM, SystemKeyTier.ANY))
    }

    @Test
    fun `a key that can't be decrypted is skipped, not fatal`() = runTest {
        coEvery { kms.decrypt("cipher-K1") } throws IllegalStateException("kms down")
        load(key("K1"), key("K2"))
        assertEquals(listOf("K2", "K2"), (1..2).map { pick()?.keyId })
    }

    @Test
    fun `a write of this process outlives a reload that reads the index before it`() = runTest {
        load(key("K1"))
        pool.upsert(key("K1", status = SystemKeyStatus.STANDBY, updatedAt = "2026-12-16T10:00:00Z"))
        assertNull(pick())

        pool.refresh()
        assertEquals(SystemKeyStatus.STANDBY, pool.get("K1")?.status)

        load(key("K1", status = SystemKeyStatus.ACTIVE, updatedAt = "2026-12-16T10:00:05Z"))
        assertEquals("K1", pick()?.keyId)
    }

    @Test
    fun `a rejected key stops being picked at once and is moved to INVALID`() = runTest {
        load(key("K1"), key("K2"))
        val change = slot<SystemKeyTransition>()
        coEvery { repository.transition("K1", "openai", capture(change)) } answers {
            key("K1", status = SystemKeyStatus.INVALID, updatedAt = "2026-12-16T10:00:00Z")
        }

        assertTrue(pool.markInvalid("K1", "Rejected by the vendor during a generation"))

        assertEquals(setOf(SystemKeyStatus.ACTIVE, SystemKeyStatus.RETIRING), change.captured.from)
        assertEquals(SystemKeyStatus.INVALID, change.captured.to)
        assertEquals("Rejected by the vendor during a generation", change.captured.set[SystemApiKeysRepository.INVALID_REASON])
        assertEquals(listOf("K2", "K2"), (1..2).map { pick()?.keyId })
        coVerify { versions.bumpSystem(CacheVersionRepository.Resource.SYSTEM_KEYS) }
    }

    @Test
    fun `a key an admin changed meanwhile is not marked`() = runTest {
        load(key("K1"))
        coEvery { repository.transition(any(), any(), any()) } returns null

        assertFalse(pool.markInvalid("K1", "rejected"))
        coVerify(exactly = 0) { versions.bumpSystem(any()) }
    }

    @Test
    fun `a rate-limited key sits out its cool-down, then comes back`() = runTest {
        load(key("K1"), key("K2"))
        pool.coolDown("K1")

        assertEquals(listOf("K2", "K2"), (1..2).map { pick()?.keyId })
        nanos += 30_000_000_000L
        assertEquals("K1", pick()?.keyId)
    }

    @Test
    fun `a key rejected during a call stops being picked before its row is written`() = runBlocking {
        load(key("K1"), key("K2"))
        coEvery { repository.transition("K1", "openai", any()) } returns key("K1", status = SystemKeyStatus.INVALID)

        pool.reportRejected("K1", "Rejected by the vendor during a generation").join()

        assertEquals(listOf("K2", "K2"), (1..2).map { pick()?.keyId })
        coVerify { repository.transition("K1", "openai", match { it.to == SystemKeyStatus.INVALID }) }
    }

    @Test
    fun `a reason that quotes the key is stored redacted`() = runBlocking {
        load(key("K1"))
        coEvery { repository.transition("K1", "openai", any()) } returns key("K1", status = SystemKeyStatus.INVALID)

        pool.markInvalid("K1", "Incorrect API key provided: sk-abc...wxyz. You can find your API key at https://platform.openai.com/account/api-keys.")

        coVerify {
            repository.transition("K1", "openai", match {
                it.set[SystemApiKeysRepository.INVALID_REASON] ==
                    "Incorrect API key provided: [redacted]. You can find your API key at https://platform.openai.com/account/api-keys."
            })
        }
    }

    @Test
    fun `lastUsedAt is written at most once a minute per key`() = runBlocking {
        load(key("K1"))
        repeat(3) { pick() }
        nanos += 61_000_000_000L
        pick()
        kotlinx.coroutines.delay(200)

        coVerify(exactly = 2) { repository.touchLastUsed("K1", "2026-12-16T10:00:00Z") }
    }

    @Test
    fun `vendor errors are read as a rejected key, a rate limit, or neither`() {
        assertEquals(KeyFailure.REJECTED, KeyFailure.classify("500 {\"detail\":\"Graph error: AuthenticationError: Error code: 401 - invalid x-api-key\"}"))
        assertEquals(KeyFailure.REJECTED, KeyFailure.classify("Incorrect API key provided: sk-...abcd"))
        assertEquals(KeyFailure.RATE_LIMITED, KeyFailure.classify("RateLimitError: Error code: 429 - Too Many Requests"))
        assertEquals(KeyFailure.RATE_LIMITED, KeyFailure.classify("You exceeded your current quota (insufficient_quota)"))
        assertEquals(KeyFailure.OTHER, KeyFailure.classify("context length exceeded: 4010 tokens"))
        assertEquals(KeyFailure.OTHER, KeyFailure.classify(null))
    }
}
