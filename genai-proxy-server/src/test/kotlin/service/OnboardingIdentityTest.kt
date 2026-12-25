package com.genflowly.service

import com.genflowly.config.AppConfig
import com.genflowly.messages.ForbiddenException
import com.genflowly.providers.Auth0UserInfo
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.utils.adminEmailOf
import com.genflowly.utils.isAdminProfile
import com.genflowly.utils.profilePictureUrl
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A profile's email and admin status come from Auth0 alone (UA-680): an email the caller
 * sends is never kept, an address Auth0 hasn't verified is never kept or matched, and a
 * profile from before this rule is re-verified at its next onboarding.
 */
class OnboardingIdentityTest {

    private val sub = "auth0|abc"
    private val adminEmail = "boss@genflowly.com"
    private val appConfig = AppConfig(
        awsRegion = "us-east-1", retrievalServerUrl = "http://localhost:9999", encodingServerUrl = null,
        kmsKeyId = "test-key", attachmentsBucket = "test-bucket",
        adminEmails = setOf(adminEmail), adminCustomerIds = emptySet(),
        auth0Domain = "tenant.example.com", auth0Audience = "https://api.example.com",
        reactAppAuth0ClientIds = setOf("web-azp"), adminPanelAuth0ClientIds = setOf("panel-azp"),
        adminEmailDomain = "genflowly.com", environment = "development",
    )
    private val profileRepo = mockk<CustomerProfileRepository>().also {
        coEvery { it.removePictureNotFromUserinfo(any(), any()) } returns true
    }
    private val service = CustomerProfileService(profileRepo, mockk(relaxed = true), mockk(relaxed = true), appConfig, mockk(relaxed = true))

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()
    private fun b(v: Boolean): AttributeValue = AttributeValue.builder().bool(v).build()

    private fun newProfile() {
        coEvery { profileRepo.getCustomerProfile(sub, any()) } returns null
        coEvery { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) } returns "ada-abc123"
    }

    private fun info(email: String?, name: String? = "Ada", picture: String? = null, of: String = sub) =
        Auth0UserInfo(sub = of, verifiedEmail = email, name = name, picture = picture)

    @Test
    fun `a new profile stores only the email Auth0 verified, never one the caller chose`() = runTest {
        newProfile()

        val profile = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, "Ada", null) { info("ada@example.com") }

        assertEquals("ada@example.com", profile.email)
        coVerify { profileRepo.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, any(), "ada@example.com", "Ada", null, any(), any()) }
    }

    @Test
    fun `without a verified email from Auth0 a new profile has no email and is not an admin`() = runTest {
        newProfile()

        val unverified = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, "Ada", null) { info(null) }
        val failed = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, "Ada", null) { null }

        assertNull(unverified.email)
        assertNull(failed.email)
        coVerify(exactly = 2) { profileRepo.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, any(), null, "Ada", null, any(), any()) }
    }

    @Test
    fun `an answer for another sub is ignored`() = runTest {
        newProfile()

        val profile = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { info(adminEmail, of = "auth0|other") }

        assertNull(profile.email)
        coVerify { profileRepo.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, any(), null, null, null, any(), any()) }
    }

    @Test
    fun `admin status needs a verified email on the allowlist`() {
        assertTrue(isAdminProfile("CU-1", sub, adminEmail, emailVerified = true, appConfig))
        assertFalse(isAdminProfile("CU-1", sub, adminEmail, emailVerified = false, appConfig))
        assertFalse(isAdminProfile("CU-1", sub, "someone@genflowly.com", emailVerified = true, appConfig))
        assertTrue(isAdminProfile("cu-allow", sub, null, emailVerified = false, appConfig.copy(adminCustomerIds = setOf("cu-allow"))))
    }

    @Test
    fun `only a plain ASCII email can be an admin, so a Kelvin sign or a fullwidth letter can't pass for an allowlisted one`() {
        val kate = appConfig.copy(adminEmails = setOf("kate@genflowly.com"))
        assertTrue(isAdminProfile("CU-1", sub, "Kate@genflowly.com", emailVerified = true, kate))
        assertFalse(isAdminProfile("CU-1", sub, "\u212Aate@genflowly.com", emailVerified = true, kate))
        assertFalse(isAdminProfile("CU-1", sub, "\uFF4Bate@genflowly.com", emailVerified = true, kate))
        assertFalse(isAdminProfile("CU-1", sub, "kate@genflowly.\u0441om", emailVerified = true, kate))
        assertEquals("kate@genflowly.com", adminEmailOf(" Kate@GenFlowly.com "))
        assertNull(adminEmailOf("\u212Aate@genflowly.com"))
        assertNull(adminEmailOf("ka te@genflowly.com"))
    }

    @Test
    fun `an admin-panel sign-in on a look-alike admin domain is refused`() = runTest {
        newProfile()
        assertFailsWith<ForbiddenException> {
            service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { info("boss@genflowly.\u0441om") }
        }
        coVerify(exactly = 0) { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `with admin connections set, an email admin signed in on another connection is not an admin`() {
        val google = appConfig.copy(adminConnections = setOf("google-oauth2"))
        assertTrue(isAdminProfile("CU-1", "google-oauth2|123", adminEmail, emailVerified = true, google))
        assertFalse(isAdminProfile("CU-1", "auth0|123", adminEmail, emailVerified = true, google))
        assertFalse(isAdminProfile("CU-1", null, adminEmail, emailVerified = true, google))
        assertTrue(isAdminProfile("cu-allow", "auth0|123", null, emailVerified = false, google.copy(adminCustomerIds = setOf("cu-allow"))))
        assertTrue(isAdminProfile("CU-1", "auth0|123", adminEmail, emailVerified = true, appConfig), "empty: any connection")
    }

    @Test
    fun `every admin-panel sign-in re-reads Auth0, so an email changed there stops being admin`() = runTest {
        val panelRow = mapOf(
            "customerId" to s("CU-PANEL"), "email" to s(adminEmail), CustomerProfileRepository.EMAIL_VERIFIED to b(true),
        )
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_ADMIN_PANEL) } returns panelRow
        coEvery { profileRepo.refreshIdentity(any(), any(), any(), any(), any()) } returns Unit

        val kept = service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { info(adminEmail) }
        assertEquals(adminEmail, kept.email)
        coVerify(exactly = 1) { profileRepo.refreshIdentity(sub, AppConfig.CLIENT_ADMIN_PANEL, adminEmail, "Ada", null) }

        assertFailsWith<ForbiddenException> {
            service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { info("boss@gmail.com") }
        }
        coVerify(exactly = 1) { profileRepo.refreshIdentity(sub, AppConfig.CLIENT_ADMIN_PANEL, "boss@gmail.com", "Ada", null) }

        assertFailsWith<ForbiddenException> {
            service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { null }
        }
        coVerify(exactly = 2) { profileRepo.refreshIdentity(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a stored admin email without the verified flag resolves to a non-admin, with it to an admin`() = runTest {
        coEvery { profileRepo.getAuthProfile("auth0|legacy", AppConfig.CLIENT_REACT_APP) } returns
            mapOf("customerId" to s("CU-LEGACY"), "email" to s(adminEmail))
        coEvery { profileRepo.getAuthProfile("auth0|verified", AppConfig.CLIENT_REACT_APP) } returns
            mapOf("customerId" to s("CU-VERIFIED"), "email" to s(adminEmail), CustomerProfileRepository.EMAIL_VERIFIED to b(true))

        assertFalse(service.resolveIdentity("auth0|legacy", "web-azp")!!.isAdmin)
        assertTrue(service.resolveIdentity("auth0|verified", "web-azp")!!.isAdmin)
    }

    @Test
    fun `a profile from before verification is re-verified at its next onboarding and its admin returns`() = runTest {
        val legacy = mapOf("customerId" to s("CU-1"), "email" to s(adminEmail), "name" to s("Old"), "picture" to s("http://tracker.example/p.gif"))
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns legacy
        coEvery { profileRepo.refreshIdentity(any(), any(), any(), any(), any()) } returns Unit
        coEvery { profileRepo.getAuthProfile(sub, AppConfig.CLIENT_REACT_APP) } returnsMany listOf(
            legacy,
            legacy + (CustomerProfileRepository.EMAIL_VERIFIED to b(true)),
        )
        assertFalse(service.resolveIdentity(sub, "web-azp")!!.isAdmin)

        val profile = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) {
            info(adminEmail, name = "Boss", picture = "https://cdn.example.com/b.png")
        }

        coVerify { profileRepo.refreshIdentity(sub, AppConfig.CLIENT_REACT_APP, adminEmail, "Boss", "https://cdn.example.com/b.png") }
        assertEquals(Triple(adminEmail, "Boss", "https://cdn.example.com/b.png"), Triple(profile.email, profile.name, profile.picture))
        assertTrue(service.resolveIdentity(sub, "web-azp")!!.isAdmin, "the cached non-admin identity was forgotten")
    }

    @Test
    fun `a legacy profile whose Auth0 email isn't verified loses the email it sent, and its bad picture`() = runTest {
        val legacy = mapOf("customerId" to s("CU-1"), "email" to s(adminEmail), "picture" to s("http://tracker.example/p.gif"))
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns legacy
        coEvery { profileRepo.refreshIdentity(any(), any(), any(), any(), any()) } returns Unit

        val profile = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { info(null, picture = "http://tracker.example/p.gif") }

        coVerify { profileRepo.refreshIdentity(sub, AppConfig.CLIENT_REACT_APP, null, "Ada", null) }
        assertNull(profile.email)
        assertNull(profile.picture)
    }

    @Test
    fun `a verified profile is not asked again, and a failed lookup changes nothing`() = runTest {
        val verified = mapOf("customerId" to s("CU-1"), "email" to s("ada@example.com"), CustomerProfileRepository.EMAIL_VERIFIED to b(true))
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns verified
        var asked = 0

        val profile = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { asked++; info(adminEmail) }
        assertEquals(0, asked)
        assertEquals("ada@example.com", profile.email)

        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns mapOf("customerId" to s("CU-1"))
        service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { null }
        coVerify(exactly = 0) { profileRepo.refreshIdentity(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `an admin-panel account needs a verified email on the admin domain`() = runTest {
        newProfile()

        assertFailsWith<ForbiddenException> {
            service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { null }
        }
        assertFailsWith<ForbiddenException> {
            service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { info("boss@gmail.com") }
        }
        coVerify(exactly = 0) { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) }

        val panel = service.onboardCustomer(sub, AppConfig.CLIENT_ADMIN_PANEL, null, null) { info(adminEmail) }
        assertEquals(adminEmail, panel.email)
    }

    @Test
    fun `a picture comes from Auth0 alone and only as an https URL`() = runTest {
        newProfile()

        service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, "Ada") { info(null, picture = "https://cdn.example.com/a.png") }
        coVerify { profileRepo.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, any(), null, "Ada", "https://cdn.example.com/a.png", any(), any()) }

        service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, "Ada") { info(null, picture = "http://tracker.example/p.gif") }
        service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, "Ada") { null }
        coVerify(exactly = 2) { profileRepo.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, any(), null, "Ada", null, any(), any()) }
    }

    @Test
    fun `a stored picture Auth0 didn't give is removed at the next sign-in, one it gave stays`() = runTest {
        val sent = mapOf("customerId" to s("CU-1"), "email" to s("ada@example.com"), CustomerProfileRepository.EMAIL_VERIFIED to b(true),
            "picture" to s("https://tracker.example/p.gif"))
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns sent

        assertNull(service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { null }.picture)
        coVerify(exactly = 1) { profileRepo.removePictureNotFromUserinfo(sub, AppConfig.CLIENT_REACT_APP) }

        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns
            sent + (CustomerProfileRepository.PICTURE_FROM_USERINFO to b(true))
        assertEquals("https://tracker.example/p.gif", service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { null }.picture)
        coVerify(exactly = 1) { profileRepo.removePictureNotFromUserinfo(any(), any()) }
    }

    @Test
    fun `an unverified profile whose Auth0 lookup fails still loses the picture it sent, and a failed removal hides it`() = runTest {
        val legacy = mapOf("customerId" to s("CU-1"), "picture" to s("https://tracker.example/p.gif"))
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns legacy

        assertNull(service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { null }.picture)
        coVerify(exactly = 1) { profileRepo.removePictureNotFromUserinfo(sub, AppConfig.CLIENT_REACT_APP) }

        coEvery { profileRepo.removePictureNotFromUserinfo(any(), any()) } throws RuntimeException("throttled")
        assertNull(service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { null }.picture)
    }

    @Test
    fun `a picture refreshed from Auth0 is kept and not removed`() = runTest {
        val legacy = mapOf("customerId" to s("CU-1"), "picture" to s("https://tracker.example/p.gif"))
        coEvery { profileRepo.getCustomerProfile(sub, AppConfig.CLIENT_REACT_APP) } returns legacy
        coEvery { profileRepo.refreshIdentity(any(), any(), any(), any(), any()) } returns Unit

        val profile = service.onboardCustomer(sub, AppConfig.CLIENT_REACT_APP, null, null) { info(null, picture = "https://cdn.example.com/a.png") }

        assertEquals("https://cdn.example.com/a.png", profile.picture)
        coVerify(exactly = 0) { profileRepo.removePictureNotFromUserinfo(any(), any()) }
    }

    @Test
    fun `picture validation`() {
        assertEquals("https://lh3.googleusercontent.com/a/x=s96-c", profilePictureUrl(" https://lh3.googleusercontent.com/a/x=s96-c "))
        listOf(
            "http://cdn.example.com/a.png",
            "javascript:alert(1)",
            "data:image/png;base64,AAAA",
            "https://user:pass@cdn.example.com/a.png",
            "https:///nohost.png",
            "https://cdn.example.com/a b.png",
            "https://cdn.example.com/" + "a".repeat(2048),
            "",
        ).forEach { assertNull(profilePictureUrl(it), it) }
        assertNull(profilePictureUrl(null))
    }
}
