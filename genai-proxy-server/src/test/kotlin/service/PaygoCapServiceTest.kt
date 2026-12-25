package com.genflowly.service

import com.genflowly.messages.ConflictException
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.PaygoMessage
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.models.api.FreeCaps
import com.genflowly.repository.CapCounters
import com.genflowly.repository.PaygoCapRepository
import com.genflowly.repository.StoredPaygoLimits
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import java.time.Duration
import java.time.Instant
import java.util.TimeZone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull

/** The FREE caps: the arithmetic, the UTC resets, who is checked, and what each check costs. */
class PaygoCapServiceTest {

    private var now = Instant.parse("2026-12-16T15:30:00Z")
    private var nanos = 0L
    private val repository = mockk<PaygoCapRepository>()
    private val accounts = mockk<CustomerAccountCache>()
    private val service = PaygoCapService(repository, accounts, clock = { now }, nanoTime = { nanos })

    private val free = CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)

    init {
        every { accounts.paygoEnabled } returns true
        coEvery { accounts.accountOf(FREE_ID) } returns free
        coEvery { accounts.accountOf(PAID_ID) } returns CustomerAccount(AccountClass.PAYGO, AccountTier.PAID)
        coEvery { accounts.accountOf(BYOK_ID) } returns CustomerAccount(AccountClass.BYOK, null)
        coEvery { accounts.accountOf(OLD_ID) } returns CustomerAccount.UNCLASSIFIED
        coEvery { repository.getLimits() } returns null
        counters(CapCounters.ZERO)
    }

    private fun counters(value: CapCounters, day: String = "2026-12-16") {
        coEvery { repository.getCounters(listOf(FREE_ID), day) } returns mapOf(FREE_ID to value)
    }

    private fun advance(duration: Duration) {
        nanos += duration.toNanos()
        now = now.plus(duration)
    }

    @Test
    fun `under every cap nothing is reached, and at a cap it is`() {
        val caps = PaygoCapService.DEFAULT_FREE_CAPS
        assertNull(PaygoCapService.reachedCap(CapCounters(0.99, 9.99, 199), caps, now))
        assertEquals(FreeCap.DAILY_USD, PaygoCapService.reachedCap(CapCounters(1.0, 1.0, 1), caps, now)?.cap)
        assertEquals(FreeCap.DAILY_REQUESTS, PaygoCapService.reachedCap(CapCounters(0.5, 0.5, 200), caps, now)?.cap)
        assertEquals(FreeCap.MONTHLY_USD, PaygoCapService.reachedCap(CapCounters(0.2, 10.0, 3), caps, now)?.cap)
    }

    @Test
    fun `when several caps are reached the one that resets last wins`() {
        val reached = PaygoCapService.reachedCap(CapCounters(5.0, 12.0, 500), PaygoCapService.DEFAULT_FREE_CAPS, now)
        assertEquals(CapReached(FreeCap.MONTHLY_USD, Instant.parse("2027-01-01T00:00:00Z")), reached)
        val daily = PaygoCapService.reachedCap(CapCounters(5.0, 6.0, 500), PaygoCapService.DEFAULT_FREE_CAPS, now)
        assertEquals(CapReached(FreeCap.DAILY_USD, Instant.parse("2026-12-17T00:00:00Z")), daily)
    }

    @Test
    fun `a cap of zero stops every request`() {
        val paused = FreeCaps(usdPerDay = 0.0, usdPerMonth = 10.0, requestsPerDay = 200)
        assertEquals(FreeCap.DAILY_USD, PaygoCapService.reachedCap(CapCounters.ZERO, paused, now)?.cap)
    }

    @Test
    fun `days and months reset at UTC midnight whatever the server's zone`() {
        val zone = TimeZone.getDefault()
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Pacific/Kiritimati"))
            val lastSecond = Instant.parse("2026-12-31T23:59:59Z")
            assertEquals("2026-12-31", PaygoCapService.utcDay(lastSecond))
            assertEquals(Instant.parse("2027-01-01T00:00:00Z"), PaygoCapService.dayResetsAt(lastSecond))
            assertEquals(Instant.parse("2027-01-01T00:00:00Z"), PaygoCapService.monthResetsAt(lastSecond))

            val midnight = Instant.parse("2026-02-28T00:00:00Z")
            assertEquals("2026-02-28", PaygoCapService.utcDay(midnight))
            assertEquals(Instant.parse("2026-03-01T00:00:00Z"), PaygoCapService.dayResetsAt(midnight))
            assertEquals(Instant.parse("2026-03-01T00:00:00Z"), PaygoCapService.monthResetsAt(midnight))
            assertEquals(Instant.parse("2028-03-01T00:00:00Z"), PaygoCapService.monthResetsAt(Instant.parse("2028-02-29T12:00:00Z")))
        } finally {
            TimeZone.setDefault(zone)
        }
    }

    @Test
    fun `BYOK, PAID and unclassified customers cost no cap read`() = runTest {
        listOf(BYOK_ID, PAID_ID, OLD_ID).forEach { assertNull(service.check(it)) }
        service.requireWithinCaps(BYOK_ID)

        coVerify(exactly = 0) { repository.getCounters(any(), any()) }
        coVerify(exactly = 0) { repository.getLimits() }
        assertNull(service.usageFor(PAID_ID, CustomerAccount(AccountClass.PAYGO, AccountTier.PAID)))
    }

    @Test
    fun `a FREE customer's counters are read once per 10 seconds and the caps once per 30`() = runTest {
        repeat(5) { assertNull(service.check(FREE_ID)) }
        coVerify(exactly = 1) { repository.getCounters(listOf(FREE_ID), "2026-12-16") }
        coVerify(exactly = 1) { repository.getLimits() }

        advance(Duration.ofSeconds(9))
        service.check(FREE_ID)
        coVerify(exactly = 1) { repository.getCounters(any(), any()) }

        advance(Duration.ofSeconds(1))
        service.check(FREE_ID)
        coVerify(exactly = 2) { repository.getCounters(any(), any()) }
        coVerify(exactly = 1) { repository.getLimits() }

        advance(Duration.ofSeconds(20))
        service.check(FREE_ID)
        coVerify(exactly = 3) { repository.getCounters(any(), any()) }
        coVerify(exactly = 2) { repository.getLimits() }
    }

    @Test
    fun `a new UTC day reads that day's counters at once`() = runTest {
        now = Instant.parse("2026-12-16T23:59:58Z")
        counters(CapCounters(1.5, 2.0, 10))
        assertEquals(FreeCap.DAILY_USD, service.check(FREE_ID)?.cap)

        counters(CapCounters(0.0, 2.0, 0), day = "2026-12-17")
        advance(Duration.ofSeconds(3))

        assertNull(service.check(FREE_ID))
        coVerify(exactly = 1) { repository.getCounters(listOf(FREE_ID), "2026-12-17") }
    }

    @Test
    fun `at a cap the request is refused with the cap and its reset, as a no-key failure to internal callers`() = runTest {
        counters(CapCounters(0.2, 0.3, 200))

        val refused = assertFailsWith<PaygoLimitReachedException> { service.requireWithinCaps(FREE_ID) }

        assertIs<NoCustomerAIKeyException>(refused)
        assertEquals(PaygoMessage.LIMIT_REACHED, refused.serverMessage)
        assertEquals(mapOf("cap" to "daily_requests", "resetsAt" to "2026-12-17T00:00:00Z"), refused.params)
    }

    @Test
    fun `saved caps apply field by field over the defaults`() = runTest {
        coEvery { repository.getLimits() } returns StoredPaygoLimits(usdPerDay = 0.25, usdPerMonth = null, requestsPerDay = 3, updatedAt = null, updatedBy = null)
        counters(CapCounters(0.1, 0.1, 3))

        assertEquals(FreeCaps(0.25, 10.0, 3), service.freeCaps())
        assertEquals(FreeCap.DAILY_REQUESTS, service.check(FREE_ID)?.cap)
    }

    @Test
    fun `an unreadable counter refuses the request and unreadable caps fall back to the defaults`() = runTest {
        coEvery { repository.getCounters(any(), any()) } throws IllegalStateException("throttled")
        val refused = assertFailsWith<PaygoCapCheckUnavailableException> { service.requireWithinCaps(FREE_ID) }
        assertIs<NoCustomerAIKeyException>(refused)
        assertEquals(PaygoMessage.PAYGO_CAP_CHECK_UNAVAILABLE, refused.serverMessage)
        assertFailsWith<PaygoCapCheckUnavailableException> { service.check(FREE_ID) }
        assertNull(service.usageFor(FREE_ID, free))

        coEvery { repository.getLimits() } throws IllegalStateException("throttled")
        advance(Duration.ofSeconds(31))
        assertEquals(PaygoCapService.DEFAULT_FREE_CAPS, service.freeCaps())
    }

    @Test
    fun `saving caps validates every field and applies them here at once`() = runTest {
        coEvery { repository.putLimits(any(), any(), any()) } returns Unit
        service.freeCaps()

        val bad = listOf(
            FreeCaps(-0.01, 10.0, 200) to "usdPerDay",
            FreeCaps(1.0, Double.NaN, 200) to "usdPerMonth",
            FreeCaps(1.0, Double.POSITIVE_INFINITY, 200) to "usdPerMonth",
            FreeCaps(1_000_001.0, 10.0, 200) to "usdPerDay",
            FreeCaps(1.0, 10.0, -1) to "requestsPerDay",
        )
        bad.forEach { (caps, field) ->
            val error = assertFailsWith<InvalidInputException> { service.saveLimits(caps, "CU-ADMIN") }
            assertEquals(PaygoMessage.PAYGO_LIMIT_INVALID, error.serverMessage)
            assertEquals(field, error.params["name"])
        }
        coVerify(exactly = 0) { repository.putLimits(any(), any(), any()) }

        val saved = service.saveLimits(FreeCaps(0.5, 5.0, 50), "CU-ADMIN")

        assertEquals(FreeCaps(0.5, 5.0, 50), saved.free)
        assertEquals("CU-ADMIN" to now.toString(), saved.updatedBy to saved.updatedAt)
        assertEquals(FreeCaps(0.5, 5.0, 50), service.freeCaps())
        coVerify(exactly = 1) { repository.getLimits() }
        coVerify(exactly = 1) { repository.putLimits(FreeCaps(0.5, 5.0, 50), "CU-ADMIN", now.toString()) }
    }

    @Test
    fun `a FREE customer's usage names the reached cap and when it resets`() = runTest {
        counters(CapCounters(1.25, 4.5, 12))

        val usage = service.usageFor(FREE_ID, free)!!

        assertEquals(1.25 to 4.5, usage.usdToday to usage.usdMonth)
        assertEquals(12L, usage.requestsToday)
        assertEquals(PaygoCapService.DEFAULT_FREE_CAPS, usage.caps)
        assertEquals("daily_usd", usage.limitReached)
        assertEquals("2026-12-17T00:00:00Z", usage.resetsAt)
        assertEquals("2026-12-17T00:00:00Z", usage.dayResetsAt)
        assertEquals("2027-01-01T00:00:00Z", usage.monthResetsAt)
    }

    @Test
    fun `the admin view reads everyone's counters at once and names a cap only for FREE`() = runTest {
        coEvery { repository.getCounters(setOf(FREE_ID, BYOK_ID), "2026-12-16") } returns mapOf(
            FREE_ID to CapCounters(0.1, 10.5, 2),
            BYOK_ID to CapCounters(9.0, 90.0, 900),
        )

        val usage = service.currentUsage(mapOf(FREE_ID to free, BYOK_ID to CustomerAccount(AccountClass.BYOK, null)))

        assertEquals("monthly_usd", usage.getValue(FREE_ID).limitReached)
        assertEquals("2027-01-01T00:00:00Z", usage.getValue(FREE_ID).resetsAt)
        assertNull(usage.getValue(BYOK_ID).limitReached)
        assertEquals(900L, usage.getValue(BYOK_ID).requestsToday)
        coVerify(exactly = 1) { repository.getCounters(any(), any()) }
    }

    @Test
    fun `with PAYGO off no one is capped, nothing is read, and the caps can't be changed`() = runTest {
        val offAccounts = mockk<CustomerAccountCache> { every { paygoEnabled } returns false }
        val off = PaygoCapService(repository, offAccounts, clock = { now }, nanoTime = { nanos })
        counters(CapCounters(5.0, 50.0, 500))

        assertNull(off.check(FREE_ID))
        off.requireWithinCaps(FREE_ID)
        assertNull(off.usageFor(FREE_ID, free))
        coVerify(exactly = 0) { offAccounts.accountOf(any()) }
        coVerify(exactly = 0) { repository.getCounters(any(), any()) }
        coVerify(exactly = 0) { repository.getLimits() }

        val refused = assertFailsWith<ConflictException> { off.saveLimits(FreeCaps(2.0, 20.0, 300), "CU-ADMIN") }
        assertEquals(PaygoMessage.PAYGO_DISABLED, refused.serverMessage)
        coVerify(exactly = 0) { repository.putLimits(any(), any(), any()) }
        assertEquals(false, off.limits().enabled)

        coEvery { repository.getCounters(setOf(FREE_ID), "2026-12-16") } returns mapOf(FREE_ID to CapCounters(5.0, 50.0, 500))
        assertNull(off.currentUsage(mapOf(FREE_ID to free)).getValue(FREE_ID).limitReached)
    }

    private companion object {
        const val FREE_ID = "CU-free"
        const val PAID_ID = "CU-paid"
        const val BYOK_ID = "CU-byok"
        const val OLD_ID = "CU-old"
    }
}
