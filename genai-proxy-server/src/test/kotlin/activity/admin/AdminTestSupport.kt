package com.genflowly.activity.admin

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.config.AppConfig
import com.genflowly.config.configureRequestErrors
import com.genflowly.config.configureRequestIds
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.service.AuthCache
import com.genflowly.service.CustomerProfileService
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.testing.ApplicationTestBuilder
import io.mockk.coEvery
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * One admin, one ordinary customer and their tokens, behind a real
 * [CustomerProfileService] and [AuthCache] over a mocked profile table, so
 * the tests see the reads the guard costs.
 */
class AdminTestWorld(
    adminPanelClientIds: Set<String> = setOf(ADMIN_AZP),
    adminEmails: Set<String> = setOf(ADMIN_EMAIL),
    adminPanelOrigins: Set<String> = setOf(PANEL_ORIGIN),
    rateLimiter: AdminRateLimiter = AdminRateLimiter(),
    paygoEnabled: Boolean = false,
) {
    val appConfig = AppConfig(
        awsRegion = "us-east-1",
        retrievalServerUrl = "http://localhost:9999",
        encodingServerUrl = null,
        kmsKeyId = "test-key",
        attachmentsBucket = "test-bucket",
        adminEmails = adminEmails,
        adminCustomerIds = emptySet(),
        auth0Domain = "example.auth0.com",
        auth0Audience = "https://api.example.com",
        reactAppAuth0ClientIds = setOf(WEB_AZP),
        adminPanelAuth0ClientIds = adminPanelClientIds,
        adminEmailDomain = "genflowly.com",
        environment = "development",
        adminPanelOrigins = adminPanelOrigins,
        paygoEnabled = paygoEnabled,
    )
    val profileRepo = mockk<CustomerProfileRepository>()
    val authCache = AuthCache()
    val profiles = CustomerProfileService(
        profileRepo, mockk(relaxed = true), mockk(relaxed = true), appConfig, mockk(relaxed = true), authCache
    )
    val guard = AdminGuard(profiles, appConfig, rateLimiter)

    /** Bearer token → principal; an unknown token is refused by the "auth0" provider. */
    val tokens = mapOf(
        ADMIN_TOKEN to jwt(ADMIN_SUB, ADMIN_AZP),
        ADMIN_WEB_TOKEN to jwt(ADMIN_SUB, WEB_AZP),
        ADMIN_UNKNOWN_CLIENT_TOKEN to jwt(ADMIN_SUB, "some-other-app"),
        USER_TOKEN to jwt(USER_SUB, ADMIN_AZP),
    )

    init {
        coEvery { profileRepo.getAuthProfile(ADMIN_SUB, AppConfig.CLIENT_ADMIN_PANEL) } returns
            profile(ADMIN_ID, ADMIN_EMAIL)
        coEvery { profileRepo.getAuthProfile(ADMIN_SUB, AppConfig.CLIENT_REACT_APP) } returns
            profile("CU-ADMIN-WEB", ADMIN_EMAIL)
        coEvery { profileRepo.getAuthProfile(USER_SUB, AppConfig.CLIENT_ADMIN_PANEL) } returns
            profile(USER_ID, "someone@genflowly.com")
    }

    /** ContentNegotiation, the server's X-Request-Id setup and the "auth0" provider over [tokens]. */
    fun ApplicationTestBuilder.installServerBasics() {
        install(ContentNegotiation) { json() }
        application {
            configureRequestIds()
            configureRequestErrors()
        }
        install(Authentication) {
            bearer("auth0") { authenticate { credential -> tokens[credential.token] } }
        }
    }

    companion object {
        const val ADMIN_AZP = "admin-panel-client"
        const val WEB_AZP = "web-app-client"
        const val ADMIN_SUB = "auth0|admin"
        const val USER_SUB = "auth0|user"
        const val ADMIN_ID = "CU-ADMIN"
        const val USER_ID = "CU-USER"
        const val ADMIN_EMAIL = "boss@genflowly.com"
        const val PANEL_ORIGIN = "https://admin.genflowly.com"
        const val ADMIN_TOKEN = "admin-token"
        const val ADMIN_WEB_TOKEN = "admin-web-token"
        const val ADMIN_UNKNOWN_CLIENT_TOKEN = "admin-unknown-client-token"
        const val USER_TOKEN = "user-token"

        fun jwt(sub: String, azp: String) = JWTPrincipal(
            JWT.decode(JWT.create().withSubject(sub).withClaim("sub", sub).withClaim("azp", azp).sign(Algorithm.none()))
        )

        /** A profile row; [emailVerified] is whether Auth0 verified the email, which admin status needs. */
        fun profile(customerId: String, email: String, emailVerified: Boolean = true): Map<String, AttributeValue> = mapOf(
            "customerId" to AttributeValue.builder().s(customerId).build(),
            "email" to AttributeValue.builder().s(email).build(),
            CustomerProfileRepository.EMAIL_VERIFIED to AttributeValue.builder().bool(emailVerified).build(),
        )
    }
}
