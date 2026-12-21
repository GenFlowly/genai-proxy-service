package com.genflowly.contract

import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.CUSTOMER_PREFERENCES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_PROFILE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_USAGE_TABLE
import com.genflowly.DynamoDBConstants.USAGE_DATE_SORT_KEY
import com.genflowly.DynamoDBConstants.USERNAME_LOOKUP_TABLE
import com.genflowly.config.AppConfig
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.Message
import com.genflowly.models.api.FreeCaps
import com.genflowly.repository.CapCounters
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.PaygoCapRepository
import com.genflowly.repository.UsageRollupRepository
import com.genflowly.service.CustomerAccountAdminService
import com.genflowly.service.CustomerAccountCache
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.FreeCap
import com.genflowly.service.PaygoCapService
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import mu.KotlinLogging
import org.junit.jupiter.api.Tag
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Instant
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The FREE caps on DynamoDB Local: the usage writer's ADDs into the cap
 * counters, the one BatchGetItem that reads them back, the limits item,
 * and a FREE customer stopped at a cap.
 */
@Tag("contract")
class PaygoCapContractTest {

    private val ddb = DynamoDbLocal.client
    private val logger = KotlinLogging.logger("PaygoCapContractTest")
    private val rollup = UsageRollupRepository(ddb, logger, paygoEnabled = true)
    private val caps = PaygoCapRepository(ddb)
    private val profiles = CustomerProfileRepository(ddb, logger)

    @BeforeTest
    fun setUp() {
        DynamoDbLocal.recreate(CUSTOMER_USAGE_TABLE, CUSTOMER_PREFERENCES_TABLE, CUSTOMER_PROFILE_TABLE, USERNAME_LOOKUP_TABLE)
    }

    private fun turn(customerId: String, createdAt: String, costUsd: Double?) = Message(
        conversationId = "conv-1",
        text = "hello",
        client = "REACT_APP",
        role = "assistant",
        customerId = customerId,
        systemPrompt = "",
        aiConfig = listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5.4-nano")),
        previousMessageId = null,
        inputTokens = 100,
        outputTokens = 20,
        totalTokens = 120,
        costUsd = costUsd,
        createdAt = createdAt
    )

    private fun s(value: String) = AttributeValue.builder().s(value).build()

    private fun item(customerId: String, sortKey: String): Map<String, AttributeValue> =
        ddb.getItem { it.tableName(CUSTOMER_USAGE_TABLE).key(mapOf(CUSTOMER_ID_KEY to s(customerId), USAGE_DATE_SORT_KEY to s(sortKey))) }.item()

    @Test
    fun `every turn adds a request and its cost to the day and month counters`() = runTest {
        rollup.incrementLlmUsage(turn(ADA, "2026-01-31T23:59:59Z", costUsd = 0.25))
        rollup.incrementLlmUsage(turn(ADA, "2026-02-01T00:00:00Z", costUsd = 0.0000125))
        rollup.incrementLlmUsage(turn(ADA, "2026-02-01T09:00:00Z", costUsd = null))
        rollup.incrementLlmUsage(turn(GRACE, "2026-02-01T10:00:00Z", costUsd = 1.5))

        assertEquals("0.25", item(ADA, "cap#2026-01-31")["costUsd"]?.n())
        assertEquals("0.25", item(ADA, "cap#2026-01")["costUsd"]?.n())
        assertEquals("2", item(ADA, "cap#2026-02-01")["requestCount"]?.n())
        assertEquals("0.0000125", item(ADA, "cap#2026-02")["costUsd"]?.n())
        assertNull(item(ADA, "cap#2026-02")["category"], "a cap counter carries no rollup fields")

        val counters = caps.getCounters(listOf(ADA, GRACE, "CU-nobody"), "2026-02-01")

        assertEquals(CapCounters(usdToday = 0.0000125, usdMonth = 0.0000125, requestsToday = 2), counters.getValue(ADA))
        assertEquals(CapCounters(usdToday = 1.5, usdMonth = 1.5, requestsToday = 1), counters.getValue(GRACE))
        assertEquals(CapCounters.ZERO, counters.getValue("CU-nobody"))
        assertEquals(CapCounters(0.25, 0.25, 1), caps.getCounters(listOf(ADA), "2026-01-31").getValue(ADA))
    }

    @Test
    fun `counters for more than fifty customers come back across BatchGetItem chunks`() = runTest {
        val customers = (1..60).map { "CU-bulk-$it" }
        customers.forEach { rollup.incrementLlmUsage(turn(it, "2026-02-01T12:00:00Z", costUsd = 0.5)) }

        val counters = caps.getCounters(customers, "2026-02-01")

        assertEquals(60, counters.size)
        customers.forEach { assertEquals(CapCounters(0.5, 0.5, 1), counters.getValue(it), it) }
    }

    @Test
    fun `the limits item round-trips and is absent until saved`() = runTest {
        assertNull(caps.getLimits())

        caps.putLimits(FreeCaps(usdPerDay = 0.0001, usdPerMonth = 12.5, requestsPerDay = 40), "CU-ADMIN", "2026-12-16T08:00:00Z")
        val stored = caps.getLimits()!!

        assertEquals(0.0001, stored.usdPerDay)
        assertEquals(12.5, stored.usdPerMonth)
        assertEquals(40L, stored.requestsPerDay)
        assertEquals("CU-ADMIN" to "2026-12-16T08:00:00Z", stored.updatedBy to stored.updatedAt)
        val raw = ddb.getItem { it.tableName(CUSTOMER_PREFERENCES_TABLE).key(mapOf(CUSTOMER_ID_KEY to s("#paygo-limits"))) }.item()
        assertEquals(setOf("usdPerDay", "usdPerMonth", "requestsPerDay"), raw.getValue("free").m().keys)
    }

    @Test
    fun `a FREE customer is stopped at the cap the writer reached and runs again the next UTC day`() = runTest {
        profiles.onboardCustomer("auth0|ada", "REACT_APP", ADA, "ada@example.com", "Ada", null, AccountClass.PAYGO, AccountTier.FREE)
        caps.putLimits(FreeCaps(usdPerDay = 1.0, usdPerMonth = 10.0, requestsPerDay = 3), "CU-ADMIN", "2026-12-16T08:00:00Z")
        var now = Instant.parse("2026-12-16T10:00:00Z")
        var nanos = 0L
        val service = PaygoCapService(caps, CustomerAccountCache(profiles, paygoEnabled = true), clock = { now }, nanoTime = { nanos })

        repeat(3) { rollup.incrementLlmUsage(turn(ADA, "2026-12-16T09:0$it:00Z", costUsd = 0.01)) }

        assertEquals(FreeCap.DAILY_REQUESTS, service.check(ADA)?.cap)
        now = Instant.parse("2026-12-17T00:00:00Z")
        nanos += 20_000_000_000
        assertNull(service.check(ADA))
    }

    @Test
    fun `the admin lookup shows each customer's counters against the caps`() = runTest {
        val profileService = CustomerProfileService(
            profiles, mockk(relaxed = true), mockk(relaxed = true), mockk<AppConfig>(relaxed = true), mockk(relaxed = true)
        )
        profiles.onboardCustomer("auth0|ada", "REACT_APP", ADA, "ada@example.com", "Ada", null, AccountClass.PAYGO, AccountTier.FREE)
        profiles.onboardCustomer("google|ada", "REACT_APP", GRACE, "ada@example.com", "Ada", null, AccountClass.BYOK, AccountTier.FREE)
        val now = Instant.parse("2026-12-16T12:00:00Z")
        rollup.incrementLlmUsage(turn(ADA, now.toString(), costUsd = 1.0))
        rollup.incrementLlmUsage(turn(GRACE, now.toString(), costUsd = 2.0))
        val lookup = CustomerAccountAdminService(
            profiles, profileService, PaygoCapService(caps, CustomerAccountCache(profiles, paygoEnabled = true), clock = { now })
        )

        val found = lookup.lookup("ada@example.com").associateBy { it.customerId }

        assertEquals(1.0, found.getValue(ADA).usage?.usdToday)
        assertEquals("daily_usd", found.getValue(ADA).usage?.limitReached)
        assertEquals(2.0, found.getValue(GRACE).usage?.usdToday)
        assertNull(found.getValue(GRACE).usage?.limitReached)
    }

    private companion object {
        const val ADA = "CUADA000000001"
        const val GRACE = "CUGRACE0000001"
    }
}
