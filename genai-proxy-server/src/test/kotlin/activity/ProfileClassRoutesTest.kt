package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.customer.registerGetProfileRoutes
import com.genflowly.models.api.CustomerProfileResponse
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.serialization.json.Json
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals

/** GET /api/v1/profile carries the stored class and tier only while PAYGO is on. */
class ProfileClassRoutesTest {

    private val sub = "auth0|ada"

    private fun s(value: String): AttributeValue = AttributeValue.builder().s(value).build()

    private fun profileWith(paygoEnabled: Boolean): CustomerProfileResponse {
        val profiles = mockk<CustomerProfileService>()
        every { profiles.paygoEnabled } returns paygoEnabled
        every { profiles.isAdminPanelToken(any()) } returns false
        coEvery { profiles.getProfile(sub, "REACT_APP") } returns mapOf(
            "customerId" to s("CU-ada"), "username" to s("ada"), "accountClass" to s("PAYGO"), "tier" to s("FREE"),
        )
        val principal = JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).sign(Algorithm.none())))
        var body = ""
        testApplication {
            install(ContentNegotiation) { json() }
            install(Authentication) { bearer("auth0") { authenticate { principal } } }
            routing { registerGetProfileRoutes(profiles) }
            val response = client.get("/api/v1/profile") { bearerAuth("t") }
            assertEquals(HttpStatusCode.OK, response.status)
            body = response.bodyAsText()
        }
        return Json.decodeFromString(body)
    }

    @Test
    fun `with PAYGO on the stored class and tier go out`() {
        val profile = profileWith(paygoEnabled = true)
        assertEquals("PAYGO" to "FREE", profile.accountClass to profile.tier)
    }

    @Test
    fun `with PAYGO off a stored PAYGO FREE row reads as unclassified`() {
        val profile = profileWith(paygoEnabled = false)
        assertEquals("CU-ada", profile.customerId)
        assertEquals(null to null, profile.accountClass to profile.tier)
    }
}
