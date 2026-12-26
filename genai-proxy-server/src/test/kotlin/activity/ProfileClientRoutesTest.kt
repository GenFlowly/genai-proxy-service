package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.customer.registerCustomerProfileSettingsRoutes
import com.genflowly.activity.customer.registerGetProfileRoutes
import com.genflowly.config.AppConfig
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The profile routes act on the profile row of the app the token was issued to (UA-723): an
 * admin-panel token on the admin panel's row, a web-app token on the web app's, and a token
 * from an app no list names (the iOS app's, today) on the web app's, as the sub-only fallback.
 */
class ProfileClientRoutesTest {

    private val sub = "auth0|ada"
    private val appConfig = AppConfig(
        awsRegion = "us-east-1", retrievalServerUrl = "http://localhost:9999", encodingServerUrl = null,
        kmsKeyId = "test-key", attachmentsBucket = "test-bucket", adminEmails = emptySet(), adminCustomerIds = emptySet(),
        auth0Domain = "tenant.example.com", auth0Audience = "https://api.example.com",
        reactAppAuth0ClientIds = setOf("web-azp"), adminPanelAuth0ClientIds = setOf("panel-azp"),
        adminEmailDomain = "genflowly.com", environment = "development",
    )
    private val profileRepo = mockk<CustomerProfileRepository>()
    private val profiles = CustomerProfileService(profileRepo, mockk(relaxed = true), mockk(relaxed = true), appConfig, mockk(relaxed = true))

    init {
        coEvery { profileRepo.updateDiscoverability(any(), any(), any()) } returns UpdateItemResponse.builder().build()
        coEvery { profileRepo.recordAiDataConsent(any(), any(), any(), any()) } returns UpdateItemResponse.builder().build()
        coEvery { profileRepo.markOnboardingCompleted(any(), any()) } returns UpdateItemResponse.builder().build()
        coEvery { profileRepo.getCustomerProfile(any(), any()) } answers {
            mapOf("customerId" to AttributeValue.builder().s("CU-${secondArg<String>()}").build())
        }
    }

    private fun io.ktor.server.testing.ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate { credential ->
                    JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).withClaim("sub", sub).withClaim("azp", credential.token).sign(Algorithm.none())))
                }
            }
        }
        routing {
            registerCustomerProfileSettingsRoutes(profiles)
            registerGetProfileRoutes(profiles)
        }
    }

    @Test
    fun `each token changes and reads its own app's profile row`() = testApplication {
        setUp()
        listOf("panel-azp" to AppConfig.CLIENT_ADMIN_PANEL, "web-azp" to AppConfig.CLIENT_REACT_APP, "ios-azp" to AppConfig.CLIENT_REACT_APP)
            .forEach { (azp, app) ->
                val changed = client.post("/api/v1/profile/discoverability") {
                    bearerAuth(azp)
                    contentType(ContentType.Application.Json)
                    setBody("""{"isDiscoverable":true}""")
                }
                assertEquals(HttpStatusCode.OK, changed.status, azp)
                assertEquals(HttpStatusCode.OK, client.post("/api/v1/profile/ai-data-consent") { bearerAuth(azp) }.status)
                assertEquals(HttpStatusCode.OK, client.post("/api/v1/profile/onboarding-completed") { bearerAuth(azp) }.status)
                val read = client.get("/api/v1/profile") { bearerAuth(azp) }
                assertEquals("CU-$app", Regex("\"customerId\":\"([^\"]+)\"").find(read.bodyAsText())?.groupValues?.get(1), azp)
            }

        coVerify(exactly = 1) { profileRepo.updateDiscoverability(sub, AppConfig.CLIENT_ADMIN_PANEL, true) }
        coVerify(exactly = 2) { profileRepo.updateDiscoverability(sub, AppConfig.CLIENT_REACT_APP, true) }
        coVerify(exactly = 1) { profileRepo.recordAiDataConsent(sub, AppConfig.CLIENT_ADMIN_PANEL, any(), any()) }
        coVerify(exactly = 1) { profileRepo.markOnboardingCompleted(sub, AppConfig.CLIENT_ADMIN_PANEL) }
    }
}
