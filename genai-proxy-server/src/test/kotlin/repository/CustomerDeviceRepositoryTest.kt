package com.genflowly.repository

import com.genflowly.DynamoDBConstants.CUSTOMER_DEVICES_TABLE
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.ConflictException
import com.genflowly.messages.DeviceMessage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The device registry (CustomerDevices) against DynamoDB Local with the CDK table's keys ([DynamoDbLocal]). */
@Tag("contract")
class CustomerDeviceRepositoryTest {

    private val client: DynamoDbClient = DynamoDbLocal.client
    private var clock = Instant.parse("2026-12-24T10:00:00Z")
    private lateinit var devices: CustomerDeviceRepository

    private val macA = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val macB = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

    private fun registration(id: String, name: String = "Studio", version: String = "0.4.0", key: String = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE$id") =
        DeviceRegistration(id, name, key, "P-256", version)

    @BeforeEach
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_DEVICES_TABLE)
        devices = CustomerDeviceRepository(client, KotlinLogging.logger {}) { clock }
    }

    @Test
    fun `a Mac registers once and later sign-ins touch its row`() = runTest {
        val first = assertNotNull(devices.register("CU1", registration(macA)))
        assertEquals("2026-12-24T10:00:00Z", first.device.registeredAt)
        assertEquals("2026-12-24T10:00:00Z", first.device.lastSeenAt)
        assertEquals("Studio", first.device.name)
        assertEquals("P-256", first.alg)
        assertNull(first.device.revokedAt)

        clock = clock.plus(Duration.ofDays(2))
        val again = assertNotNull(devices.register("CU1", registration(macA, name = "Studio Pro", version = "0.4.1")))
        assertEquals("2026-12-24T10:00:00Z", again.device.registeredAt)
        assertEquals("2026-12-26T10:00:00Z", again.device.lastSeenAt)
        assertEquals("Studio Pro", again.device.name)
        assertEquals("0.4.1", again.device.appVersion)
        assertEquals(1, devices.list("CU1").size)
    }

    @Test
    fun `a Mac is only found under its own account`() = runTest {
        devices.register("CU1", registration(macA))
        assertNull(devices.get("CU2", macA))
        assertEquals(emptyList(), devices.list("CU2"))
        assertFalse(devices.revoke("CU2", macA))
        assertEquals(emptyList(), devices.deliveries("CU2", macA))
    }

    @Test
    fun `revoking is idempotent, keeps the first time, and refuses a later registration`() = runTest {
        devices.register("CU1", registration(macA))
        assertTrue(devices.revoke("CU1", macA))
        clock = clock.plus(Duration.ofHours(1))
        assertTrue(devices.revoke("CU1", macA))
        assertEquals("2026-12-24T10:00:00Z", devices.get("CU1", macA)!!.device.revokedAt)

        assertNull(devices.register("CU1", registration(macA, name = "Renamed")))
        assertEquals("Studio", devices.get("CU1", macA)!!.device.name)
        assertFalse(devices.revoke("CU1", macB))
    }

    @Test
    fun `the list is every Mac oldest first, without the audit rows`() = runTest {
        devices.register("CU1", registration(macB, name = "Air"))
        clock = clock.plus(Duration.ofMinutes(5))
        devices.register("CU1", registration(macA))
        devices.recordDelivery("CU1", macA, "llm", "openai")
        devices.recordDelivery("CU1", macB, "embedding", "voyage")

        assertEquals(listOf(macB, macA), devices.list("CU1").map { it.device.id })
    }

    @Test
    fun `deliveries come back newest first and capped`() = runTest {
        devices.register("CU1", registration(macA))
        for (i in 1..5) {
            clock = clock.plus(Duration.ofMinutes(1))
            devices.recordDelivery("CU1", macA, "llm", "vendor$i")
        }
        devices.recordDelivery("CU1", macB, "llm", "other-mac")

        val all = devices.deliveries("CU1", macA)
        assertEquals(listOf("vendor5", "vendor4", "vendor3", "vendor2", "vendor1"), all.map { it.vendor })
        assertEquals("2026-12-24T10:05:00Z", all.first().at)
        assertEquals("llm", all.first().keyKind)
        assertEquals(listOf("vendor5", "vendor4"), devices.deliveries("CU1", macA, limit = 2).map { it.vendor })
        assertEquals(emptyList(), devices.deliveries("CU2", macA))
    }

    @Test
    fun `two deliveries in the same instant both keep`() = runTest {
        devices.register("CU1", registration(macA))
        devices.recordDelivery("CU1", macA, "llm", "openai")
        devices.recordDelivery("CU1", macA, "search", "tavily")
        assertEquals(setOf("openai", "tavily"), devices.deliveries("CU1", macA).map { it.vendor }.toSet())
    }

    @Test
    fun `a live Mac keeps the key it registered, another one is refused and the same one refreshes it`() = runTest {
        devices.register("CU1", registration(macA, key = "key-one"))

        val refused = assertFailsWith<ConflictException> {
            devices.register("CU1", registration(macA, name = "Attacker", key = "key-two"))
        }
        assertEquals(DeviceMessage.DEVICE_KEY_CHANGED, refused.serverMessage)
        val kept = devices.get("CU1", macA)!!
        assertEquals("key-one" to "Studio", kept.publicKey to kept.device.name)

        clock = clock.plus(Duration.ofHours(1))
        val again = assertNotNull(devices.register("CU1", registration(macA, name = "Studio Pro", key = "key-one")))
        assertEquals("key-one" to "2026-12-24T11:00:00Z", again.publicKey to again.device.lastSeenAt)
    }

    @Test
    fun `a revoked Mac refuses its old key and comes back as a new registration with a new one`() = runTest {
        devices.register("CU1", registration(macA, key = "key-one"))
        devices.revoke("CU1", macA)

        assertNull(devices.register("CU1", registration(macA, key = "key-one")))
        assertNotNull(devices.get("CU1", macA)!!.device.revokedAt)

        clock = clock.plus(Duration.ofDays(1))
        val restarted = assertNotNull(devices.register("CU1", registration(macA, key = "key-new")))
        assertNull(restarted.device.revokedAt)
        assertEquals("key-new" to "2026-12-25T10:00:00Z", restarted.publicKey to restarted.device.registeredAt)
        assertFailsWith<ConflictException> { devices.register("CU1", registration(macA, key = "key-one")) }
    }

    private fun macId(i: Int) = "%08x-4a5b-4c6d-8e9f-%012x".format(i, i)

    /** Registers [count] new Macs at once, each on its own thread: how many got in, and how each refusal said why. */
    private fun registerAtOnce(count: Int, limits: DeviceLimits): Pair<Int, List<Boolean>> {
        val outcomes = runBlocking {
            (1..count).map { i ->
                async(Dispatchers.IO) {
                    runCatching { devices.register("CU1", registration(macId(i), key = "key-$i"), limits) }
                }
            }.awaitAll()
        }
        val refused = outcomes.mapNotNull { (it.exceptionOrNull() as? DeviceLimitException)?.rateLimited }
        outcomes.forEach { outcome -> outcome.exceptionOrNull()?.takeIf { it !is DeviceLimitException }?.let { throw it } }
        return outcomes.count { it.getOrNull() != null } to refused
    }

    @Test
    fun `parallel registrations never pass the limit on Macs not revoked`() {
        val (registered, refused) = registerAtOnce(8, DeviceLimits(maxActive = 3, registrationsPerHour = 100))

        assertEquals(3, registered)
        assertEquals(List(5) { false }, refused)
        assertEquals(3, runBlocking { devices.list("CU1") }.size)
    }

    @Test
    fun `parallel registrations never pass the hourly limit, and the next hour opens again`() {
        val limits = DeviceLimits(maxActive = 100, registrationsPerHour = 2)
        val (registered, refused) = registerAtOnce(6, limits)
        assertEquals(2, registered)
        assertEquals(List(4) { true }, refused)

        val refusal = assertFailsWith<DeviceLimitException> { runBlocking { devices.register("CU1", registration(macId(50)), limits) } }
        assertEquals(3600L, refusal.retryAfterSeconds)
        clock = clock.plus(Duration.ofHours(1))
        assertNotNull(runBlocking { devices.register("CU1", registration(macId(50)), limits) })
    }

    @Test
    fun `a refresh is never counted, revoking frees a place, and a revoked Mac's new key counts as a new Mac`() = runTest {
        val one = DeviceLimits(maxActive = 1, registrationsPerHour = 100)
        devices.register("CU1", registration(macA, key = "key-a"), one)
        repeat(3) { assertNotNull(devices.register("CU1", registration(macA, key = "key-a"), one)) }
        assertFailsWith<DeviceLimitException> { devices.register("CU1", registration(macB, key = "key-b"), one) }

        assertTrue(devices.revoke("CU1", macA))
        assertTrue(devices.revoke("CU1", macA))
        assertNotNull(devices.register("CU1", registration(macB, key = "key-b"), one))
        assertFailsWith<DeviceLimitException> { devices.register("CU1", registration(macA, key = "key-a2"), one) }
        assertNotNull(devices.get("CU1", macA)!!.device.revokedAt)
    }

    @Test
    fun `an account from before the counters counts the Macs it already has`() = runTest {
        listOf(macA, macB).forEach { id ->
            client.putItem(
                PutItemRequest.builder().tableName(CUSTOMER_DEVICES_TABLE).item(
                    mapOf(
                        "customerId" to AttributeValue.builder().s("CU1").build(),
                        "deviceId" to AttributeValue.builder().s(id).build(),
                        "name" to AttributeValue.builder().s("Old").build(),
                        "publicKey" to AttributeValue.builder().s("key-$id").build(),
                        "alg" to AttributeValue.builder().s("P-256").build(),
                        "registeredAt" to AttributeValue.builder().s("2026-12-01T00:00:00Z").build(),
                        "lastSeenAt" to AttributeValue.builder().s("2026-12-01T00:00:00Z").build(),
                    )
                ).build()
            )
        }
        val three = DeviceLimits(maxActive = 3, registrationsPerHour = 100)

        assertNotNull(devices.register("CU1", registration(macId(3)), three))
        assertFailsWith<DeviceLimitException> { devices.register("CU1", registration(macId(4)), three) }
        assertEquals(listOf(macA, macB, macId(3)).sorted(), devices.list("CU1").map { it.device.id }.sorted())
    }

    @Test
    fun `a revoked Mac's key is refused in any base64 spelling, and a legacy spelling of a live key still refreshes`() = runTest {
        val canonical = p256()
        devices.register("CU1", registration(macA, key = canonical))
        devices.revoke("CU1", macA)

        assertNull(devices.register("CU1", registration(macA, key = otherSpelling(canonical))))
        assertNull(devices.register("CU1", registration(macA, key = canonical.trimEnd('='))))
        assertNotNull(devices.get("CU1", macA)!!.device.revokedAt)

        val legacy = p256()
        devices.register("CU1", registration(macB, key = otherSpelling(legacy)))
        val refreshed = assertNotNull(devices.register("CU1", registration(macB, name = "Air", key = legacy)))
        assertEquals(legacy to "Air", refreshed.publicKey to refreshed.device.name)
    }

    private fun p256(): String = java.util.Base64.getEncoder().encodeToString(
        java.security.KeyPairGenerator.getInstance("EC").apply { initialize(java.security.spec.ECGenParameterSpec("secp256r1")) }
            .generateKeyPair().public.encoded
    )

    private fun otherSpelling(canonical: String): String {
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        val body = canonical.trimEnd('=')
        val padding = canonical.length - body.length
        val last = alphabet.indexOf(body.last())
        return body.dropLast(1) + alphabet[last or (if (padding == 2) 0x0F else 0x03)] + "=".repeat(padding)
    }

    @Test
    fun `a challenge is used once, only before it expires, only by a Mac not revoked, and a new one replaces it`() = runTest {
        devices.register("CU1", registration(macA))
        val expires = clock.plusSeconds(120)

        assertTrue(devices.issueChallenge("CU1", macA, "c-1", expires))
        assertFalse(devices.consumeChallenge("CU1", macA, "c-other", clock))
        assertFalse(devices.consumeChallenge("CU2", macA, "c-1", clock))
        assertTrue(devices.consumeChallenge("CU1", macA, "c-1", clock))
        assertFalse(devices.consumeChallenge("CU1", macA, "c-1", clock))

        devices.issueChallenge("CU1", macA, "c-2", expires)
        devices.issueChallenge("CU1", macA, "c-3", expires)
        assertFalse(devices.consumeChallenge("CU1", macA, "c-2", clock))
        assertFalse(devices.consumeChallenge("CU1", macA, "c-3", expires))
        assertTrue(devices.consumeChallenge("CU1", macA, "c-3", expires.minusMillis(1)))

        devices.issueChallenge("CU1", macA, "c-4", expires)
        devices.revoke("CU1", macA)
        assertFalse(devices.consumeChallenge("CU1", macA, "c-4", clock))
        assertFalse(devices.issueChallenge("CU1", macA, "c-5", expires))
        assertFalse(devices.issueChallenge("CU1", macB, "c-6", expires))
    }

    @Test
    fun `another account can neither set nor use a Mac's challenge, even under the same device id`() = runTest {
        devices.register("CU1", registration(macA))
        val expires = clock.plusSeconds(120)

        assertFalse(devices.issueChallenge("CU2", macA, "c-CU2", expires))
        assertNull(devices.get("CU2", macA))
        assertFalse(devices.consumeChallenge("CU1", macA, "c-CU2", clock))

        assertTrue(devices.issueChallenge("CU1", macA, "c-CU1", expires))
        assertFalse(devices.consumeChallenge("CU2", macA, "c-CU1", clock))
        devices.register("CU2", registration(macA))
        assertFalse(devices.consumeChallenge("CU2", macA, "c-CU1", clock))
        assertTrue(devices.issueChallenge("CU2", macA, "c-CU2", expires))
        assertFalse(devices.consumeChallenge("CU1", macA, "c-CU2", clock))

        assertTrue(devices.consumeChallenge("CU1", macA, "c-CU1", clock))
        assertTrue(devices.consumeChallenge("CU2", macA, "c-CU2", clock))
    }
}
