package com.genflowly.service

import com.genflowly.config.AppConfig
import com.genflowly.di.AppScope
import com.genflowly.models.AccountClass
import com.genflowly.models.AccountTier
import com.genflowly.models.CustomerAccount
import com.genflowly.repository.CustomerCredentialsRepository
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.repository.ProfileClassPage
import com.genflowly.repository.UnclassifiedProfile
import com.genflowly.utils.TtlCache
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Class and tier: what a new account gets, how a customer id finds its class, and the migration's safety rules. */
class CustomerClassTest {

    private val profileRepo = mockk<CustomerProfileRepository>()
    private fun appConfig(paygoEnabled: Boolean) = mockk<AppConfig>(relaxed = true).also {
        every { it.clientAppForAzp("web") } returns AppConfig.CLIENT_REACT_APP
        every { it.clientAppForAzp("panel") } returns AppConfig.CLIENT_ADMIN_PANEL
        every { it.clientAppForAzp(null) } returns null
        every { it.paygoEnabled } returns paygoEnabled
        every { it.adminEmailDomain } returns "genflowly.com"
    }
    private val appConfig = appConfig(paygoEnabled = true)
    private val service = CustomerProfileService(profileRepo, mockk(relaxed = true), mockk(relaxed = true), appConfig, mockk(relaxed = true))
    private val offConfig = appConfig(paygoEnabled = false)
    private val offService = CustomerProfileService(profileRepo, mockk(relaxed = true), mockk(relaxed = true), offConfig, mockk(relaxed = true))

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()
    private val staffInfo = com.genflowly.providers.Auth0UserInfo("auth0|staff", "s@genflowly.com", "S", null)

    @Test
    fun `a new web-app sign-up is PAYGO FREE and an admin-panel account PAYGO PAID`() = runTest {
        coEvery { profileRepo.getCustomerProfile(any(), any()) } returns null
        coEvery { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) } returns "user-abc123"

        val web = service.onboardCustomer("auth0|web", AppConfig.CLIENT_REACT_APP, "A", null)
        val panel = service.onboardCustomer("auth0|staff", AppConfig.CLIENT_ADMIN_PANEL, "S", null) { staffInfo }

        assertEquals("PAYGO" to "FREE", web.accountClass to web.tier)
        assertEquals("PAYGO" to "PAID", panel.accountClass to panel.tier)
        coVerify { profileRepo.onboardCustomer("auth0|web", AppConfig.CLIENT_REACT_APP, any(), any(), any(), any(), AccountClass.PAYGO, AccountTier.FREE) }
        coVerify { profileRepo.onboardCustomer("auth0|staff", AppConfig.CLIENT_ADMIN_PANEL, any(), any(), any(), any(), AccountClass.PAYGO, AccountTier.PAID) }
    }

    @Test
    fun `with PAYGO off a sign-up on either app gets no class or tier`() = runTest {
        coEvery { profileRepo.getCustomerProfile(any(), any()) } returns null
        coEvery { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) } returns "user-abc123"

        val web = offService.onboardCustomer("auth0|web", AppConfig.CLIENT_REACT_APP, "A", null)
        val panel = offService.onboardCustomer("auth0|staff", AppConfig.CLIENT_ADMIN_PANEL, "S", null) { staffInfo }

        assertEquals(null to null, web.accountClass to web.tier)
        assertEquals(null to null, panel.accountClass to panel.tier)
        coVerify { profileRepo.onboardCustomer("auth0|web", AppConfig.CLIENT_REACT_APP, any(), any(), any(), any(), null, null) }
        coVerify { profileRepo.onboardCustomer("auth0|staff", AppConfig.CLIENT_ADMIN_PANEL, any(), any(), any(), any(), null, null) }
    }

    @Test
    fun `with PAYGO off a stored PAYGO row is unclassified to the auth path, the account cache and onboard`() = runTest {
        val caps = mockk<PaygoCapService>()
        val off = CustomerProfileService(
            profileRepo, mockk(relaxed = true), mockk(relaxed = true), offConfig, mockk(relaxed = true), paygoCaps = caps
        )
        val stored = mapOf("customerId" to s("CU-free"), "accountClass" to s("PAYGO"), "tier" to s("FREE"))
        coEvery { profileRepo.getAuthProfile("auth0|free", AppConfig.CLIENT_REACT_APP) } returns stored
        coEvery { profileRepo.getAuthProfile("auth0|staff", AppConfig.CLIENT_ADMIN_PANEL) } returns
            mapOf("customerId" to s("CU-staff"), "accountClass" to s("PAYGO"), "tier" to s("PAID"))
        coEvery { profileRepo.getAccount("CU-other") } returns CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)
        coEvery { profileRepo.getCustomerProfile("auth0|free", any()) } returns stored
        coEvery { profileRepo.getAIConfigPreferences(any()) } returns null

        val identity = off.resolveIdentity("auth0|free", "web")
        off.resolveIdentity("auth0|staff", "panel")

        assertEquals(null to null, identity?.accountClass to identity?.tier)
        assertEquals(CustomerAccount.UNCLASSIFIED, off.accountOf("CU-free"))
        assertEquals(CustomerAccount(null, null, adminPanel = true), off.accountOf("CU-staff"))
        assertEquals(CustomerAccount.UNCLASSIFIED, off.accountOf("CU-other"))
        val onboard = off.onboardAndBootstrap("auth0|free", AppConfig.CLIENT_REACT_APP, null, null, null)
        assertEquals(Triple(null, null, null), Triple(onboard.accountClass, onboard.tier, onboard.usage))
        coVerify(exactly = 0) { caps.usageFor(any(), any()) }
    }

    @Test
    fun `an existing profile reports the class and tier it stores, or none`() = runTest {
        coEvery { profileRepo.getCustomerProfile("auth0|old", any()) } returns mapOf("customerId" to s("CU-old"))
        coEvery { profileRepo.getCustomerProfile("auth0|keyed", any()) } returns
            mapOf("customerId" to s("CU-keyed"), "accountClass" to s("BYOK"))

        val old = service.onboardCustomer("auth0|old", AppConfig.CLIENT_REACT_APP, null, null, null)
        val keyed = service.onboardCustomer("auth0|keyed", AppConfig.CLIENT_REACT_APP, null, null, null)

        assertNull(old.accountClass)
        assertEquals("BYOK" to null, keyed.accountClass to keyed.tier)
    }

    @Test
    fun `a signed-in customer's class costs no extra read`() = runTest {
        coEvery { profileRepo.getAuthProfile("auth0|ada", AppConfig.CLIENT_REACT_APP) } returns
            mapOf("customerId" to s("CU-ada"), "accountClass" to s("PAYGO"), "tier" to s("FREE"))

        service.resolveIdentity("auth0|ada", "web")

        assertEquals(CustomerAccount(AccountClass.PAYGO, AccountTier.FREE), service.accountOf("CU-ada"))
        coVerify(exactly = 0) { profileRepo.getAccount(any()) }
    }

    @Test
    fun `the admin panel's own account is remembered as such, for its internal generations`() = runTest {
        coEvery { profileRepo.getAuthProfile("auth0|staff", AppConfig.CLIENT_ADMIN_PANEL) } returns
            mapOf("customerId" to s("CU-staff"), "accountClass" to s("PAYGO"), "tier" to s("PAID"))
        coEvery { profileRepo.queryCustomerProfileBySub("auth0|legacy") } returns
            mapOf("customerId" to s("CU-legacy"), "client" to s(AppConfig.CLIENT_ADMIN_PANEL))

        service.resolveIdentity("auth0|staff", "panel")
        service.resolveIdentity("auth0|legacy", null)

        assertEquals(CustomerAccount(AccountClass.PAYGO, AccountTier.PAID, adminPanel = true), service.accountOf("CU-staff"))
        assertEquals(CustomerAccount(null, null, adminPanel = true), service.accountOf("CU-legacy"))
        coVerify(exactly = 0) { profileRepo.getAccount(any()) }
    }

    @Test
    fun `any other customer id reads its class once a minute, and a missing profile reads as unclassified`() = runTest {
        coEvery { profileRepo.getAccount("CU-key") } returns CustomerAccount(AccountClass.BYOK, null)
        coEvery { profileRepo.getAccount("CU-gone") } returns null

        repeat(3) { assertEquals(CustomerAccount(AccountClass.BYOK, null), service.accountOf("CU-key")) }
        repeat(2) { assertEquals(CustomerAccount.UNCLASSIFIED, service.accountOf("CU-gone")) }

        coVerify(exactly = 1) { profileRepo.getAccount("CU-key") }
        coVerify(exactly = 1) { profileRepo.getAccount("CU-gone") }
        service.forgetAccount("CU-key")
        service.accountOf("CU-key")
        coVerify(exactly = 2) { profileRepo.getAccount("CU-key") }
    }

    @Test
    fun `onboard carries the class and tier, and usage against the caps only for FREE`() = runTest {
        val caps = mockk<PaygoCapService>()
        val usage = PaygoCapService.usageOf(
            com.genflowly.repository.CapCounters(0.5, 2.0, 7), PaygoCapService.DEFAULT_FREE_CAPS,
            java.time.Instant.parse("2026-12-16T12:00:00Z"), capped = true
        )
        coEvery { caps.usageFor("CU-free", CustomerAccount(AccountClass.PAYGO, AccountTier.FREE)) } returns usage
        coEvery { caps.usageFor("CU-byok", CustomerAccount(AccountClass.BYOK, null)) } returns null
        val withCaps = CustomerProfileService(
            profileRepo, mockk(relaxed = true), mockk(relaxed = true), appConfig, mockk(relaxed = true), paygoCaps = caps
        )
        coEvery { profileRepo.getAIConfigPreferences(any()) } returns null
        coEvery { profileRepo.getCustomerProfile("auth0|free", any()) } returns
            mapOf("customerId" to s("CU-free"), "accountClass" to s("PAYGO"), "tier" to s("FREE"))
        coEvery { profileRepo.getCustomerProfile("auth0|byok", any()) } returns
            mapOf("customerId" to s("CU-byok"), "accountClass" to s("BYOK"))

        val free = withCaps.onboardAndBootstrap("auth0|free", AppConfig.CLIENT_REACT_APP, null, null, null)
        val byok = withCaps.onboardAndBootstrap("auth0|byok", AppConfig.CLIENT_REACT_APP, null, null, null)

        assertEquals("PAYGO" to "FREE", free.accountClass to free.tier)
        assertEquals(usage, free.usage)
        assertEquals("BYOK", byok.accountClass)
        assertNull(byok.usage)
    }

    @Test
    fun `only PAYGO without PAID is capped`() {
        assertTrue(CustomerAccount(AccountClass.PAYGO, AccountTier.FREE).isCapped)
        assertTrue(CustomerAccount(AccountClass.PAYGO, null).isCapped)
        assertFalse(CustomerAccount(AccountClass.PAYGO, AccountTier.PAID).isCapped)
        assertFalse(CustomerAccount(AccountClass.BYOK, AccountTier.FREE).isCapped)
        assertFalse(CustomerAccount.UNCLASSIFIED.isCapped)
        assertEquals(CustomerAccount.UNCLASSIFIED, CustomerAccount.fromStored("GOLD", "ANY"))
    }

    @Test
    fun `the migration mode is apply or off only when said so`() {
        assertEquals(CustomerClassBackfill.Mode.APPLY, CustomerClassBackfill.Mode.of(" Apply "))
        assertEquals(CustomerClassBackfill.Mode.OFF, CustomerClassBackfill.Mode.of("off"))
        listOf(null, "", "dry-run", "yes", "true").forEach {
            assertEquals(CustomerClassBackfill.Mode.DRY_RUN, CustomerClassBackfill.Mode.of(it), "$it")
        }
    }

    @Test
    fun `a customer whose keys can't be read fails the migration instead of reading as keyless`() = runTest {
        val credentials = mockk<CustomerCredentialsRepository>()
        coEvery { profileRepo.isCustomerClassBackfillDone() } returns false
        coEvery { profileRepo.scanProfilesWithoutClass(null) } returns ProfileClassPage(
            listOf(UnclassifiedProfile("auth0|ada", "REACT_APP", "CU-ada")), nextKey = null
        )
        coEvery { credentials.hasStoredVendorKey("CU-ada") } throws IllegalStateException("throttled")
        val scope = AppScope()

        assertFailsWith<IllegalStateException> {
            CustomerClassBackfill(profileRepo, credentials, scope, CustomerClassBackfill.Mode.APPLY).run()
        }
        coVerify(exactly = 0) { profileRepo.setInitialAccountClass(any(), any(), any(), any()) }
        coVerify(exactly = 0) { profileRepo.markCustomerClassBackfillDone(any(), any()) }
        scope.shutdown()
    }

    @Test
    fun `off never starts`() {
        assertNull(CustomerClassBackfill(profileRepo, mockk(), AppScope(), CustomerClassBackfill.Mode.OFF, paygoEnabled = true).start())
        coVerify(exactly = 0) { profileRepo.isCustomerClassBackfillDone() }
    }

    @Test
    fun `with PAYGO off the migration never starts, whatever its mode`() {
        CustomerClassBackfill.Mode.entries.forEach { mode ->
            assertNull(CustomerClassBackfill(profileRepo, mockk(), AppScope(), mode).start(), "$mode")
        }
        coVerify(exactly = 0) { profileRepo.isCustomerClassBackfillDone() }
        coVerify(exactly = 0) { profileRepo.scanProfilesWithoutClass(any()) }
    }

    @Test
    fun `the ttl cache expires, caps its size and shares concurrent loads`() = runTest {
        var now = 0L
        val cache = TtlCache<String, String>(Duration.ofSeconds(10), capacity = 10) { now }
        cache.put("a", "1")
        now += Duration.ofSeconds(9).toNanos()
        assertEquals("1", cache.get("a"))
        now += Duration.ofSeconds(1).toNanos()
        assertNull(cache.get("a"))

        repeat(30) { cache.put("k$it", "v") }
        assertTrue(cache.size <= 10, "size ${cache.size}")

        val loads = AtomicInteger()
        val gate = CompletableDeferred<Unit>()
        val callers = List(5) { async { cache.getOrLoad("shared") { loads.incrementAndGet(); gate.await(); "value" } } }
        testScheduler.advanceUntilIdle()
        gate.complete(Unit)
        assertEquals(List(5) { "value" }, callers.map { it.await() })
        assertEquals(1, loads.get())
    }
}
