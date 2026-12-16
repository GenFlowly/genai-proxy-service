package com.genflowly.service

import com.genflowly.di.AppScope
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.models.AIVendor
import com.genflowly.models.APIKeyStatus
import com.genflowly.models.CreateSystemApiKeyRequest
import com.genflowly.models.RetireSystemApiKeyRequest
import com.genflowly.models.RotateSystemApiKeyRequest
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemApiKeyPatch
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.models.api.EmbeddingProviderCatalogResponse
import com.genflowly.models.api.EmbeddingProviderInfo
import com.genflowly.models.api.EmbeddingProviderModelInfo
import com.genflowly.models.api.ProviderCatalogResponse
import com.genflowly.models.api.ProviderInfo
import com.genflowly.models.api.ProviderModelInfo
import com.genflowly.providers.KMSProvider
import com.genflowly.providers.KeyValidationResult
import com.genflowly.providers.RetrievalServerClient
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.models.SystemApiKeyUsageTotals
import com.genflowly.repository.KeyUsageDayRow
import com.genflowly.repository.LegacyVendorConfig
import com.genflowly.repository.SystemApiKeyUsageRepository
import com.genflowly.repository.SystemVendorApiKeysRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The key store's lifecycle on a fake table: what is checked, stored, changed and refused. */
class SystemApiKeyServiceTest {

    private val table = FakeSystemKeyTable()
    private val kms = mockk<KMSProvider>()
    private val legacy = mockk<SystemVendorApiKeysRepository>(relaxed = true)
    private val retrieval = mockk<RetrievalServerClient>()
    private val versions = mockk<CacheVersionService>(relaxed = true)
    private val clock = Clock.fixed(Instant.parse("2026-12-16T10:00:00Z"), ZoneOffset.UTC)
    private val pool = PlatformKeyPool(table.repository, kms, AppScope(), versions, clock)
    private var nextId = 0
    private val service = SystemApiKeyService(
        kms, table.repository, legacy, pool, retrieval, versions, clock,
        newKeyId = { "SAK%024x".format(++nextId) },
    )

    init {
        coEvery { kms.encrypt(any()) } answers { "cipher:" + firstArg<String>() }
        coEvery { kms.decrypt(any()) } answers { firstArg<String>().removePrefix("cipher:") }
        coEvery { retrieval.validateProviderKeyDetailed(any(), any()) } answers {
            val key = secondArg<String>()
            when {
                key.startsWith("sk-good") -> KeyValidationResult(valid = true)
                key.startsWith("sk-down") -> KeyValidationResult(valid = false, error = "down", unavailable = true)
                else -> KeyValidationResult(valid = false, error = openAiRefusal(key))
            }
        }
        coEvery { retrieval.getProviderCatalog() } returns ProviderCatalogResponse(
            listOf(
                ProviderInfo("openai", "OpenAI", true, listOf(ProviderModelInfo("gpt-5-mini", true), ProviderModelInfo("gpt-5", true))),
                ProviderInfo("groq", "Groq", false, listOf(ProviderModelInfo("llama-3.3-70b", true))),
            )
        )
        coEvery { retrieval.getEmbeddingProviderCatalog() } returns EmbeddingProviderCatalogResponse(
            listOf(EmbeddingProviderInfo("voyage", listOf(EmbeddingProviderModelInfo("voyage-4-large"))))
        )
    }

    private suspend fun create(
        kind: String = "LLM",
        vendor: String = "openai",
        apiKey: String = "sk-good-0001",
        tier: String = "FREE",
        label: String? = null,
        lockedModel: String? = null,
    ) = service.create(CreateSystemApiKeyRequest(kind, vendor, apiKey, label, tier, lockedModel), "CU-ADMIN")

    private fun code(block: suspend () -> Unit): String = try {
        kotlinx.coroutines.runBlocking { block() }
        "none"
    } catch (e: InvalidInputException) {
        e.serverMessage.name
    } catch (e: ConflictException) {
        e.serverMessage.name
    }

    @Test
    fun `a key the vendor accepts is stored encrypted, ACTIVE, with only its last four visible`() = runTest {
        val view = create(vendor = "OPENAI", lockedModel = "gpt-5-mini")

        val row = table.rows.getValue(view.keyId)
        assertEquals("cipher:sk-good-0001", row.encryptedKey)
        assertEquals("0001", view.keyLast4)
        assertEquals("openai", view.aiVendor)
        assertEquals(SystemKeyStatus.ACTIVE, view.status)
        assertEquals(SystemKeyTier.FREE, view.tier)
        assertEquals("gpt-5-mini", view.lockedModel)
        assertEquals("openai-free-01", view.label)
        assertEquals("2026-12-16T10:00:00Z", view.validatedAt)
        assertEquals("CU-ADMIN", view.createdBy)
        assertFalse("sk-good-0001" in view.toString())
        assertEquals("sk-good-0001", pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.FREE, null)?.apiKey)
        coVerify(exactly = 1) { versions.bumpSystem(CacheVersionRepository.Resource.SYSTEM_KEYS) }
        assertEquals("openai-free-02", create(apiKey = "sk-good-0002").label)
    }

    @Test
    fun `a key the vendor refuses is not stored, and its reason comes back with the key redacted`() = runTest {
        val e = assertFailsWith<SystemKeyRejectedException> { create(apiKey = REFUSED_KEY) }
        assertEquals("openai", e.vendor)
        assertEquals(REDACTED_REFUSAL, e.detail)
        assertNoSliceOf(REFUSED_KEY, e.detail)
        assertTrue(table.rows.isEmpty())
        coVerify(exactly = 0) { kms.encrypt(any()) }
        coVerify(exactly = 0) { versions.bumpSystem(any()) }
    }

    @Test
    fun `a check that can't run stores nothing`() = runTest {
        assertFailsWith<KeyValidationUnavailableException> { create(apiKey = "sk-down-aaaaaaaa") }
        assertTrue(table.rows.isEmpty())
    }

    @Test
    fun `unknown kinds, vendors, tiers and models, and unsupported kinds, are refused before the vendor is called`() {
        assertEquals("ADMIN_KEY_KIND_UNKNOWN", code { create(kind = "TOASTER") })
        assertEquals("UNSUPPORTED_KIND", code { create(kind = "VECTOR_DB") })
        assertEquals("UNSUPPORTED_KIND", code { create(kind = "connector") })
        assertEquals("ADMIN_AI_VENDOR_UNKNOWN", code { create(vendor = "acme") })
        assertEquals("ADMIN_AI_VENDOR_UNKNOWN", code { create(vendor = "../etc") })
        assertEquals("ADMIN_AI_VENDOR_UNKNOWN", code { create(kind = "EMBEDDING", vendor = "anthropic") })
        assertEquals("ADMIN_KEY_TIER_UNKNOWN", code { create(tier = "GOLD") })
        assertEquals("ADMIN_KEY_MODEL_UNKNOWN", code { create(lockedModel = "claude-opus-4-1") })
        assertEquals("ADMIN_KEY_MODEL_UNKNOWN", code { create(kind = "EMBEDDING", vendor = "voyage", lockedModel = "voyage-9") })
        assertEquals("ADMIN_KEY_API_KEY_INVALID", code { create(apiKey = "short") })
        assertEquals("ADMIN_KEY_API_KEY_INVALID", code { create(apiKey = "sk-good with space") })
        assertEquals("ADMIN_KEY_LABEL_INVALID", code { create(label = "x".repeat(65)) })
        coVerify(exactly = 0) { retrieval.validateProviderKeyDetailed(any(), any()) }
    }

    @Test
    fun `embedding keys and long-tail LLM vendors are stored under their provider ids`() = runTest {
        assertEquals("voyage", create(kind = "EMBEDDING", vendor = "Voyage", lockedModel = "voyage-4-large").aiVendor)
        assertEquals("groq", create(vendor = "groq", apiKey = "sk-good-groq").aiVendor)
        assertEquals("anthropic", create(vendor = "CLAUDE", apiKey = "sk-good-ant").aiVendor)
        coVerify { retrieval.validateProviderKeyDetailed("voyage", "sk-good-0001") }
        coVerify { retrieval.validateProviderKeyDetailed("anthropic", "sk-good-ant") }
    }

    @Test
    fun `a patch changes label, tier and lock in one write, and status only between ACTIVE and STANDBY`() = runTest {
        val keyId = create(lockedModel = "gpt-5").keyId

        val parked = service.patch(keyId, SystemApiKeyPatch(label = "spare", tier = "PAID", status = "standby"), "CU-2")
        assertEquals(SystemKeyStatus.STANDBY, parked.status)
        assertEquals("spare", parked.label)
        assertEquals(SystemKeyTier.PAID, parked.tier)
        assertEquals("CU-2", parked.updatedBy)
        assertNull(pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.PAID, "gpt-5"))

        val unlocked = service.patch(keyId, SystemApiKeyPatch(lockedModelSet = true, lockedModel = null, status = "ACTIVE"), "CU-2")
        assertNull(unlocked.lockedModel)
        assertEquals(SystemKeyStatus.ACTIVE, unlocked.status)
        assertEquals("gpt-5-mini", pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.PAID, "gpt-5-mini")?.model)

        assertEquals("ADMIN_KEY_STATUS_NOT_SETTABLE", code { service.patch(keyId, SystemApiKeyPatch(status = "RETIRED"), "CU-2") })
        assertEquals("ADMIN_KEY_MODEL_UNKNOWN", code { service.patch(keyId, SystemApiKeyPatch(lockedModelSet = true, lockedModel = "o9"), "CU-2") })
        assertEquals("ADMIN_KEY_PATCH_EMPTY", code { service.patch(keyId, SystemApiKeyPatch(), "CU-2") })
    }

    @Test
    fun `an INVALID or RETIRED key can't be switched on by a patch`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.INVALID)
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.RETIRED)

        assertEquals("ADMIN_KEY_STATUS_CHANGE_INVALID", code { service.patch("SAK00000000000a", SystemApiKeyPatch(status = "ACTIVE"), "CU") })
        assertEquals("ADMIN_KEY_RETIRED", code { service.patch("SAK00000000000b", SystemApiKeyPatch(label = "x"), "CU") })
        assertEquals("INVALID", service.patch("SAK00000000000a", SystemApiKeyPatch(label = "renamed"), "CU").status.name)
    }

    @Test
    fun `an unknown or malformed keyId is not found`() = runTest {
        assertFailsWith<com.genflowly.messages.NotFoundException> { service.patch("SAK0000000000ff", SystemApiKeyPatch(label = "x"), "CU") }
        assertFailsWith<com.genflowly.messages.NotFoundException> { service.validate("../../etc", "CU") }
        coVerify(exactly = 0) { table.repository.get("../../etc", any()) }
    }

    @Test
    fun `validating again marks a refused key INVALID and brings an accepted INVALID key back`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.ACTIVE, "sk-bad-revoked")
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.INVALID, "sk-good-again")
        pool.refresh()

        val refused = service.validate("SAK00000000000a", "CU")
        assertFalse(refused.valid)
        assertEquals(SystemKeyStatus.INVALID, refused.key.status)
        assertEquals("Rejected by the vendor on validation: $REDACTED_REFUSAL", refused.key.invalidReason)
        assertEquals(REDACTED_REFUSAL, refused.detail)
        assertNoSliceOf("sk-bad-revoked", table.rows.getValue("SAK00000000000a").invalidReason)
        assertNull(pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.ANY, "gpt-5"))

        val accepted = service.validate("SAK00000000000b", "CU")
        assertTrue(accepted.valid)
        assertEquals(SystemKeyStatus.ACTIVE, accepted.key.status)
        assertNull(accepted.key.invalidReason)
        assertEquals("2026-12-16T10:00:00Z", accepted.key.validatedAt)
        assertEquals("SAK00000000000b", pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.ANY, "gpt-5")?.keyId)
    }

    @Test
    fun `a stored reason that quotes the key never shows, and the next validation rewrites it`() = runTest {
        val leaked = "Rejected by the vendor: Incorrect API key provided: sk-bad...ked1. You can find your API key at https://platform.openai.com/account/api-keys."
        table.rows["SAK00000000000c"] = stored("SAK00000000000c", SystemKeyStatus.INVALID, "sk-bad-leaked1")
            .copy(invalidReason = leaked)
        pool.refresh()

        val listed = service.listKeys(SystemKeyKind.LLM).kinds.single().vendors.single().keys.single()
        assertNoSliceOf("sk-bad-leaked1", listed.invalidReason)
        assertTrue(listed.invalidReason!!.startsWith("Rejected by the vendor: Incorrect API key provided: [redacted]."))

        service.validate("SAK00000000000c", "CU")
        assertEquals(
            "Rejected by the vendor on validation: $REDACTED_REFUSAL",
            table.rows.getValue("SAK00000000000c").invalidReason,
        )
    }

    @Test
    fun `a validation that can't run changes nothing`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.ACTIVE, "sk-down-123456")
        assertFailsWith<KeyValidationUnavailableException> { service.validate("SAK00000000000a", "CU") }
        assertEquals(SystemKeyStatus.ACTIVE, table.rows.getValue("SAK00000000000a").status)
    }

    @Test
    fun `the old page's list reads the pool per legacy vendor`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.ACTIVE)
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.INVALID, vendor = "anthropic")
        pool.refresh()
        coEvery { legacy.getConfigs(any()) } returns mapOf("OPENAI" to LegacyVendorConfig("gpt-5", 1))

        val statuses = service.getSystemApiKeyStatusList().associateBy { it.aiVendor }

        assertEquals(APIKeyStatus.VALID, statuses.getValue(AIVendor.OPENAI).status)
        assertEquals("gpt-5", statuses.getValue(AIVendor.OPENAI).selectedModel)
        assertEquals(APIKeyStatus.INVALID, statuses.getValue(AIVendor.CLAUDE).status)
        assertEquals(APIKeyStatus.NOT_SET, statuses.getValue(AIVendor.GEMINI).status)
    }

    @Test
    fun `the old page's save replaces the vendor's key and its remove retires them all`() = runTest {
        val first = service.validateAndStoreSystemKey(AIVendor.OPENAI, "sk-good-first", "CU")
        assertTrue(first.updateSuccessful)
        val second = service.validateAndStoreSystemKey(AIVendor.OPENAI, "sk-good-second", "CU")
        assertTrue(second.updateSuccessful)
        assertEquals(
            listOf(SystemKeyStatus.RETIRED, SystemKeyStatus.ACTIVE),
            table.rows.values.map { it.status }
        )
        assertEquals(SystemKeyTier.ANY, table.rows.values.last().tier)

        val refused = service.validateAndStoreSystemKey(AIVendor.OPENAI, "sk-bad-third0", "CU")
        assertFalse(refused.updateSuccessful)
        assertEquals(2, table.rows.size)

        service.deleteSystemApiKey("OPENAI", "CU")
        assertTrue(table.rows.values.all { it.status == SystemKeyStatus.RETIRED })
        assertNull(service.getSystemApiKeyForVendor(AIVendor.OPENAI))
    }

    @Test
    fun `the old page's config needs a key, then is saved where it was`() = runTest {
        assertEquals("ADMIN_SYSTEM_API_KEY_NOT_FOUND", code { service.updateSystemVendorConfig("OPENAI", "gpt-5", 1) })
        service.validateAndStoreSystemKey(AIVendor.OPENAI, "sk-good-first", "CU")
        service.updateSystemVendorConfig("OPENAI", "gpt-5", 1)
        coVerify { legacy.updateConfig("OPENAI", "gpt-5", 1) }
    }

    @Test
    fun `the catalog refresh gets one ACTIVE key per vendor`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.ACTIVE)
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.ACTIVE)
        table.rows["SAK00000000000c"] = stored("SAK00000000000c", SystemKeyStatus.STANDBY, vendor = "anthropic")
        table.rows["SAK00000000000d"] = stored("SAK00000000000d", SystemKeyStatus.ACTIVE, vendor = "voyage", kind = SystemKeyKind.EMBEDDING)
        pool.refresh()

        val keys = service.catalogKeys()
        assertEquals(listOf(AIVendor.OPENAI), keys.map { it.vendor })
        assertEquals("SAK00000000000a", keys.single().keyId)
    }

    @Test
    fun `a rotation stores the new key ACTIVE with the old one's tier, lock and next label, and the old one keeps serving for the grace period`() = runTest {
        val old = create(tier = "PAID", label = "openai-paid-01", lockedModel = "gpt-5-mini")

        val rotated = service.rotate(old.keyId, RotateSystemApiKeyRequest("sk-good-rotated"), "CU-2")

        assertEquals(SystemKeyStatus.ACTIVE, rotated.key.status)
        assertEquals(SystemKeyTier.PAID, rotated.key.tier)
        assertEquals("gpt-5-mini", rotated.key.lockedModel)
        assertEquals("openai-paid-02", rotated.key.label)
        assertEquals("ated", rotated.key.keyLast4)
        assertEquals(SystemKeyStatus.RETIRING, rotated.previous.status)
        assertEquals("2026-12-23T10:00:00Z", rotated.previous.retireAt)
        assertEquals(SystemKeyStatus.RETIRING, table.rows.getValue(old.keyId).status)
        assertEquals("sk-good-rotated", pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.PAID, null)?.apiKey)
        assertEquals(
            old.keyId,
            pool.select(SystemKeyKind.LLM, "openai", SystemKeyTier.PAID, null, exclude = setOf(rotated.key.keyId))?.keyId
        )

        val third = service.rotate(rotated.key.keyId, RotateSystemApiKeyRequest("sk-good-third", graceDays = 0), "CU-2")
        assertEquals("openai-paid-03", third.key.label)
        assertEquals(SystemKeyStatus.RETIRED, third.previous.status)
    }

    @Test
    fun `replacing an INVALID or STANDBY key retires it at once`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.INVALID)
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.STANDBY)

        assertEquals(SystemKeyStatus.RETIRED, service.rotate("SAK00000000000a", RotateSystemApiKeyRequest("sk-good-new-a"), "CU").previous.status)
        assertEquals(SystemKeyStatus.RETIRED, service.rotate("SAK00000000000b", RotateSystemApiKeyRequest("sk-good-new-b", 7), "CU").previous.status)
    }

    @Test
    fun `a rotation the vendor refuses, or of a retired key, changes nothing`() = runTest {
        val old = create()
        assertFailsWith<SystemKeyRejectedException> { service.rotate(old.keyId, RotateSystemApiKeyRequest("sk-bad-aaaaaaaa"), "CU") }
        assertEquals(1, table.rows.size)
        assertEquals(SystemKeyStatus.ACTIVE, table.rows.getValue(old.keyId).status)

        service.retire(old.keyId, RetireSystemApiKeyRequest(now = true), "CU")
        assertEquals("ADMIN_KEY_NOT_ROTATABLE", code { service.rotate(old.keyId, RotateSystemApiKeyRequest("sk-good-later"), "CU") })
        assertEquals("ADMIN_KEY_GRACE_DAYS_INVALID", code { service.rotate(old.keyId, RotateSystemApiKeyRequest("sk-good-later", 91), "CU") })
    }

    @Test
    fun `retire puts an ACTIVE key into its grace period, now ends it, and a parked key retires at once`() = runTest {
        val active = create().keyId
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.STANDBY)

        val retiring = service.retire(active, RetireSystemApiKeyRequest(graceDays = 3), "CU")
        assertEquals(SystemKeyStatus.RETIRING, retiring.status)
        assertEquals("2026-12-19T10:00:00Z", retiring.retireAt)
        assertEquals(retiring, service.retire(active, RetireSystemApiKeyRequest(), "CU"))

        val retired = service.retire(active, RetireSystemApiKeyRequest(now = true), "CU")
        assertEquals(SystemKeyStatus.RETIRED, retired.status)
        assertEquals("2026-12-16T10:00:00Z", retired.retireAt)
        assertEquals(retired, service.retire(active, RetireSystemApiKeyRequest(now = true), "CU"))

        assertEquals(SystemKeyStatus.RETIRED, service.retire("SAK00000000000b", RetireSystemApiKeyRequest(), "CU").status)
    }

    @Test
    fun `the sweep retires RETIRING keys past their date and leaves the rest`() = runTest {
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.RETIRING).copy(retireAt = "2026-12-16T09:59:59Z")
        table.rows["SAK00000000000b"] = stored("SAK00000000000b", SystemKeyStatus.RETIRING).copy(retireAt = "2026-12-17T00:00:00Z")
        table.rows["SAK00000000000c"] = stored("SAK00000000000c", SystemKeyStatus.ACTIVE)

        assertEquals(1, service.sweepRetired())

        assertEquals(SystemKeyStatus.RETIRED, table.rows.getValue("SAK00000000000a").status)
        assertEquals("system", table.rows.getValue("SAK00000000000a").updatedBy)
        assertEquals(SystemKeyStatus.RETIRING, table.rows.getValue("SAK00000000000b").status)
        assertEquals(0, service.sweepRetired())
    }

    @Test
    fun `the list carries each key's last 30 days and month to date, read once per usage window`() = runTest {
        val usageRepo = mockk<SystemApiKeyUsageRepository>()
        coEvery { usageRepo.queryTotals("SAK00000000000a", "2026-11-17", "2026-12-16") } returns listOf(
            "2026-11-20" to SystemApiKeyUsageTotals(inputTokens = 10, requestCount = 2, costUsd = 1.0),
            "2026-12-02" to SystemApiKeyUsageTotals(inputTokens = 5, requestCount = 3, costUsd = 0.5),
        )
        val withUsage = SystemApiKeyService(kms, table.repository, legacy, pool, retrieval, versions, clock, usageRepo)
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.ACTIVE)
        pool.refresh()

        val usage = withUsage.listKeys(SystemKeyKind.LLM).kinds.single().vendors.single().keys.single().usage!!
        withUsage.listKeys(SystemKeyKind.LLM)

        assertEquals(SystemApiKeyUsageTotals(inputTokens = 15, requestCount = 5, costUsd = 1.5), usage.last30Days)
        assertEquals(SystemApiKeyUsageTotals(inputTokens = 5, requestCount = 3, costUsd = 0.5), usage.monthToDate)
        coVerify(exactly = 1) { usageRepo.queryTotals(any(), any(), any()) }
    }

    @Test
    fun `a key whose usage can't be read lists without it`() = runTest {
        val usageRepo = mockk<SystemApiKeyUsageRepository>()
        coEvery { usageRepo.queryTotals(any(), any(), any()) } throws IllegalStateException("throttled")
        val withUsage = SystemApiKeyService(kms, table.repository, legacy, pool, retrieval, versions, clock, usageRepo)
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.ACTIVE)
        pool.refresh()

        assertNull(withUsage.listKeys(SystemKeyKind.LLM).kinds.single().vendors.single().keys.single().usage)
    }

    @Test
    fun `a key's usage report has a row for every day and the split by model`() = runTest {
        val usageRepo = mockk<SystemApiKeyUsageRepository>()
        coEvery { usageRepo.queryDays("SAK00000000000a", "2026-12-14", "2026-12-16") } returns listOf(
            KeyUsageDayRow(
                "2026-12-15",
                SystemApiKeyUsageTotals(inputTokens = 30, requestCount = 3, costUsd = 0.3),
                mapOf(
                    "gpt-5-mini" to SystemApiKeyUsageTotals(inputTokens = 10, requestCount = 2, costUsd = 0.1),
                    "gpt-5" to SystemApiKeyUsageTotals(inputTokens = 20, requestCount = 1, costUsd = 0.2),
                ),
            )
        )
        val withUsage = SystemApiKeyService(kms, table.repository, legacy, pool, retrieval, versions, clock, usageRepo)
        table.rows["SAK00000000000a"] = stored("SAK00000000000a", SystemKeyStatus.RETIRED)
        pool.refresh()

        val report = withUsage.usage("SAK00000000000a", 3)

        assertEquals(listOf("2026-12-14", "2026-12-15", "2026-12-16"), report.daily.map { it.date })
        assertEquals(listOf(0L, 3L, 0L), report.daily.map { it.totals.requestCount })
        assertEquals(listOf("gpt-5", "gpt-5-mini"), report.byModel.map { it.model })
        assertEquals(SystemApiKeyUsageTotals(inputTokens = 30, requestCount = 3, costUsd = 0.3), report.totals)
        assertEquals("2026-12-14" to "2026-12-16", report.from to report.to)
        withUsage.usage("SAK00000000000a", 3)
        coVerify(exactly = 1) { usageRepo.queryDays(any(), any(), any()) }

        assertEquals("ADMIN_KEY_USAGE_DAYS_INVALID", code { withUsage.usage("SAK00000000000a", 0) })
        assertEquals("ADMIN_KEY_USAGE_DAYS_INVALID", code { withUsage.usage("SAK00000000000a", 367) })
        assertFailsWith<com.genflowly.messages.NotFoundException> { withUsage.usage("SAK0000000000ff", 30) }
    }

    /** OpenAI's 401 wording for [key]: its start and its last four characters. */
    private fun openAiRefusal(key: String) =
        "Incorrect API key provided: ${key.take(6)}...${key.takeLast(4)}. You can find your API key at https://platform.openai.com/account/api-keys."

    private fun assertNoSliceOf(key: String, text: String?) = key.windowed(4).forEach { slice ->
        assertFalse(slice in text.orEmpty(), "\"$slice\" of the key survived in: $text")
    }

    private fun stored(
        keyId: String,
        status: SystemKeyStatus,
        apiKey: String = "sk-good-$keyId",
        vendor: String = "openai",
        kind: SystemKeyKind = SystemKeyKind.LLM,
    ) = SystemApiKey(
        keyId = keyId, kind = kind, aiVendor = vendor, label = "$vendor-01", keyLast4 = apiKey.takeLast(4),
        encryptedKey = "cipher:$apiKey", tier = SystemKeyTier.ANY, status = status, createdAt = "2026-12-01T00:00:00Z",
        updatedAt = "2026-12-01T00:00:00Z",
    )

    private companion object {
        /** Split so the source holds no key-shaped literal for the secret scan. */
        const val REFUSED_KEY = "sk-bad-" + "Q7vX2mN9" + "pL4r"
        const val REDACTED_REFUSAL =
            "Incorrect API key provided: [redacted]. You can find your API key at https://platform.openai.com/account/api-keys."
    }
}
