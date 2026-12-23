package com.genflowly.contract

import com.genflowly.DynamoDBConstants.SYSTEM_API_KEYS_TABLE
import com.genflowly.DynamoDBConstants.SYSTEM_VENDOR_API_KEY_TABLE
import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.models.SystemKeyStatus
import com.genflowly.models.SystemKeyTier
import com.genflowly.providers.KMSProvider
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemVendorApiKeysRepository
import com.genflowly.service.SystemApiKeysMigration
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The boot migration from SystemVendorApiKeys into SystemApiKeys on
 * DynamoDB Local: an empty store, a store already migrated, boots racing,
 * and a store an admin already uses.
 */
@Tag("contract")
class SystemApiKeysMigrationContractTest {

    private val ddb = DynamoDbLocal.client
    private val keys = SystemApiKeysRepository(ddb)
    private val kms = mockk<KMSProvider> {
        coEvery { decrypt(any()) } answers { firstArg<String>().removePrefix("cipher:") }
    }
    private val clock = Clock.fixed(Instant.parse("2026-12-16T10:00:00Z"), ZoneOffset.UTC)

    private fun migration() = SystemApiKeysMigration(keys, SystemVendorApiKeysRepository(ddb), clock)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(SYSTEM_API_KEYS_TABLE, SYSTEM_VENDOR_API_KEY_TABLE)
        legacyRow("OPENAI", "cipher:sk-openai-wxyz", valid = true)
        legacyRow("CLAUDE", "cipher:sk-ant-abcd", valid = false)
        ddb.putItem {
            it.tableName(SYSTEM_VENDOR_API_KEY_TABLE).item(
                mapOf("aiVendor" to s("GEMINI"), "selectedModel" to s("gemini-2.5-flash"), "priority" to n(2))
            )
        }
    }

    private fun s(value: String) = AttributeValue.builder().s(value).build()
    private fun n(value: Number) = AttributeValue.builder().n(value.toString()).build()

    private fun legacyRow(vendor: String, apiKey: String, valid: Boolean) {
        ddb.putItem {
            it.tableName(SYSTEM_VENDOR_API_KEY_TABLE).item(
                mapOf(
                    "aiVendor" to s(vendor),
                    "apiKey" to s(apiKey),
                    "isAPIKeyValid" to AttributeValue.builder().bool(valid).build(),
                    "createdAt" to s("2026-08-01T00:00:00Z"),
                    "updatedBy" to s("CU-OLD-ADMIN"),
                    "selectedModel" to s("gpt-5"),
                    "priority" to n(1),
                )
            )
        }
    }

    @Test
    fun `an empty store gets one LLM row per old key, same ciphertext, tier ANY`() = runTest {
        val result = migration().run()

        assertEquals(SystemApiKeysMigration.Result(ran = true, copied = 2, alreadyThere = 0), result)
        val rows = keys.queryKind(SystemKeyKind.LLM).associateBy { it.aiVendor }
        assertEquals(setOf("openai", "anthropic"), rows.keys)

        val openai = rows.getValue("openai")
        assertEquals(SystemApiKeysMigration.migratedKeyId("openai"), openai.keyId)
        assertTrue(Regex("^SAK[0-9a-f]{12}$").matches(openai.keyId), openai.keyId)
        assertEquals("cipher:sk-openai-wxyz", openai.encryptedKey)
        // Copied as is and never decrypted (UA-508): a moved key shows no last four until it is rotated.
        assertEquals("", openai.keyLast4)
        coVerify(exactly = 0) { kms.decrypt(any()) }
        assertEquals("openai-01", openai.label)
        assertEquals(SystemKeyTier.ANY, openai.tier)
        assertEquals(SystemKeyStatus.ACTIVE, openai.status)
        assertEquals("2026-08-01T00:00:00Z", openai.createdAt)
        assertEquals("CU-OLD-ADMIN", openai.createdBy)
        assertEquals(SystemApiKeysMigration.MIGRATED_FROM, openai.migratedFrom)

        val claude = rows.getValue("anthropic")
        assertEquals(SystemKeyStatus.INVALID, claude.status)
        assertEquals("anthropic-01", claude.label)
        assertEquals("2026-12-16T10:00:00Z", claude.invalidAt)
    }

    @Test
    fun `a store already migrated is left as it is`() = runTest {
        migration().run()
        val before = keys.queryKind(SystemKeyKind.LLM)

        val again = migration().run()

        assertEquals(SystemApiKeysMigration.Result(ran = true, copied = 0, alreadyThere = 2), again)
        assertEquals(before, keys.queryKind(SystemKeyKind.LLM))
    }

    @Test
    fun `boots racing write each row once`() {
        runBlocking(Dispatchers.IO) {
            val results = (1..4).map { async { migration().run() } }.awaitAll()
            assertEquals(2, results.sumOf { it.copied })
            assertEquals(2, keys.queryKind(SystemKeyKind.LLM).size)
        }
    }

    @Test
    fun `once an admin stored a key of their own, the migration never runs`() = runTest {
        keys.putIfAbsent(
            SystemApiKey(
                keyId = "SAK00000000000000000000aa", kind = SystemKeyKind.LLM, aiVendor = "openai", label = "openai-free-01",
                keyLast4 = "1111", encryptedKey = "cipher:x", tier = SystemKeyTier.FREE, status = SystemKeyStatus.ACTIVE,
            )
        )

        val result = migration().run()

        assertFalse(result.ran)
        assertEquals(listOf("SAK00000000000000000000aa"), keys.queryKind(SystemKeyKind.LLM).map { it.keyId })
    }

    @Test
    fun `a boot that stopped halfway finishes on the next one`() = runTest {
        val first = migration().run()
        assertEquals(2, first.copied)
        ddb.deleteItem {
            it.tableName(SYSTEM_API_KEYS_TABLE).key(mapOf("keyId" to s(SystemApiKeysMigration.migratedKeyId("anthropic"))))
        }

        assertEquals(1, migration().run().copied)
        assertEquals(2, keys.queryKind(SystemKeyKind.LLM).size)
    }
}
