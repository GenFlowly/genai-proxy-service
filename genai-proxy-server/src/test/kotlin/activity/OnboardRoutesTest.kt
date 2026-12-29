package com.genflowly.activity

import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.customer.registerOnboardCustomerRoutes
import com.genflowly.config.AppConfig
import com.genflowly.providers.Auth0UserInfoClient
import com.genflowly.providers.Auth0UserInfoClient.Companion.userInfoDefaults
import com.genflowly.repository.CustomerProfileRepository
import com.genflowly.service.CustomerCredentialsService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.FakeCacheVersions
import com.genflowly.service.InstructionService
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.http.headersOf
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.slf4j.LoggerFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException

/**
 * POST /api/v1/onboard with Auth0's /userinfo stubbed: the body's email never reaches the
 * profile or the admin check (UA-680), the caller's own token is what /userinfo is asked
 * with, and the log line holds ids only.
 */
class OnboardRoutesTest {

    private val adminEmail = "boss@genflowly.com"
    private val sub = "auth0|attacker"
    private val appConfig = AppConfig(
        awsRegion = "us-east-1", retrievalServerUrl = "http://localhost:9999", encodingServerUrl = null,
        kmsKeyId = "test-key", attachmentsBucket = "test-bucket",
        adminEmails = setOf(adminEmail), adminCustomerIds = emptySet(),
        auth0Domain = "tenant.example.com", auth0Audience = "https://api.example.com",
        reactAppAuth0ClientIds = setOf("web-azp"), adminPanelAuth0ClientIds = setOf("panel-azp"),
        adminEmailDomain = "genflowly.com", environment = "development",
    )
    private val profileRepo = mockk<CustomerProfileRepository>()
    private val credentials = mockk<CustomerCredentialsService>(relaxed = true)
    private val instructions = mockk<InstructionService>(relaxed = true)
    private val profiles = CustomerProfileService(profileRepo, credentials, instructions, appConfig, FakeCacheVersions().service)
    private val userInfoRequests = mutableListOf<HttpRequestData>()
    private var userInfoBody = """{"sub":"$sub","email":"attacker@example.com","email_verified":true,"name":"Mallory"}"""

    init {
        coEvery { profileRepo.getCustomerProfile(any(), any()) } returns null
        coEvery { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) } returns "mallory-abc123"
        coEvery { profileRepo.getAIConfigPreferences(any()) } returns null
        coEvery { credentials.getAIVendorAPIKeyStatusList(any()) } returns emptyList()
        coEvery { credentials.getCustomerVectorDBConfigStatusList(any()) } returns emptyList()
        coEvery { instructions.getLatestCustomerInstructions(any()) } returns emptyList()
    }

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate { credential ->
                    val azp = when (credential.token) {
                        "panel-token" -> "panel-azp"
                        "ios-token" -> "ios-azp"
                        else -> "web-azp"
                    }
                    JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).withClaim("sub", sub).withClaim("azp", azp).sign(Algorithm.none())))
                }
            }
        }
        val userInfo = Auth0UserInfoClient(
            HttpClient(MockEngine { request ->
                userInfoRequests += request
                respond(userInfoBody, HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
            }) { userInfoDefaults() },
            appConfig.auth0Domain,
        )
        routing { registerOnboardCustomerRoutes(profiles, appConfig, userInfo) }
    }

    private suspend fun ApplicationTestBuilder.onboard(app: String = "REACT_APP", token: String = "web-token"): HttpResponse =
        client.post("/api/v1/onboard") {
            bearerAuth(token)
            contentType(ContentType.Application.Json)
            setBody("""{"sub":"$sub","client":"$app","email":"$adminEmail","name":"Boss","picture":"https://cdn.example.com/b.png"}""")
        }

    @Test
    fun `an admin email in the body is ignored, the profile gets Auth0's verified email and no admin`() = testApplication {
        setUp()

        val response = onboard()

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        coVerify { profileRepo.onboardCustomer(sub, "REACT_APP", any(), "attacker@example.com", "Mallory", null, any(), any()) }
        coVerify(exactly = 0) { profileRepo.onboardCustomer(any(), any(), any(), adminEmail, any(), any(), any(), any()) }
        assertEquals("Bearer web-token", userInfoRequests.single().headers[HttpHeaders.Authorization])
        assertEquals("https://tenant.example.com/userinfo", userInfoRequests.single().url.toString())
    }

    @Test
    fun `Auth0 saying the admin email is unverified stores no email`() = testApplication {
        userInfoBody = """{"sub":"$sub","email":"$adminEmail","email_verified":false}"""
        setUp()

        assertEquals(HttpStatusCode.OK, onboard().status)

        coVerify { profileRepo.onboardCustomer(sub, "REACT_APP", any(), null, "Boss", any(), any(), any()) }
    }

    @Test
    fun `the admin panel refuses a sign-up whose admin-domain email only the body claims`() = testApplication {
        userInfoBody = """{"sub":"$sub","email":"$adminEmail","email_verified":false}"""
        setUp()

        val response = onboard(app = "ADMIN_PANEL", token = "panel-token")

        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("ADMIN_ACCOUNT_REQUIRED", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)
        coVerify(exactly = 0) { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `when Auth0 doesn't answer, the body's picture is not stored`() = testApplication {
        userInfoBody = "{}"
        setUp()

        assertEquals(HttpStatusCode.OK, onboard().status)

        coVerify { profileRepo.onboardCustomer(sub, "REACT_APP", any(), null, "Boss", null, any(), any()) }
        coVerify(exactly = 0) { profileRepo.onboardCustomer(any(), any(), any(), any(), any(), "https://cdn.example.com/b.png", any(), any()) }
    }

    @Test
    fun `a token of an app no list names gets the web-app account whatever client the body names, and extra fields are ignored`() = testApplication {
        setUp()

        val response = client.post("/api/v1/onboard") {
            bearerAuth("ios-token")
            contentType(ContentType.Application.Json)
            setBody("""{"sub":"$sub","client":"ADMIN_PANEL","email":"$adminEmail","email_verified":true,"given_name":"Boss","name":"Boss"}""")
        }

        assertEquals(HttpStatusCode.OK, response.status, response.bodyAsText())
        coVerify { profileRepo.onboardCustomer(sub, "REACT_APP", any(), "attacker@example.com", "Mallory", null, any(), any()) }
        coVerify(exactly = 0) { profileRepo.onboardCustomer(any(), "ADMIN_PANEL", any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a state of the vector database that can't be read is said to be unknown, not that there is none`() = testApplication {
        setUp()
        suspend fun state() = Json.parseToJsonElement(onboard().also { assertEquals(HttpStatusCode.OK, it.status) }.bodyAsText()).jsonObject["vectorDBConfigStatusList"]
        assertEquals(JsonArray(emptyList()), state())

        coEvery { credentials.getCustomerVectorDBConfigStatusList(any()) } throws DynamoDbException.builder().message("no answer").build()
        assertEquals(JsonNull, state())
    }

    @Test
    fun `an unreadable body is a 400 with a code`() = testApplication {
        setUp()
        val response = client.post("/api/v1/onboard") {
            bearerAuth("web-token")
            contentType(ContentType.Application.Json)
            setBody("""{"name":"no sub"}""")
        }
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("INVALID_REQUEST_FORMAT", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)
    }

    @Test
    fun `the onboarding log carries ids only`() = testApplication {
        setUp()
        val logger = LoggerFactory.getLogger("OnboardCustomerRoute") as Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        logger.addAppender(appender)
        try {
            assertEquals(HttpStatusCode.OK, onboard().status)
        } finally {
            logger.detachAppender(appender)
        }
        val lines = appender.list.map { it.formattedMessage }
        assertTrue(lines.isNotEmpty())
        lines.forEach { line ->
            assertFalse(adminEmail in line || "attacker@example.com" in line || "Boss" in line || "cdn.example.com" in line, line)
        }
    }
}
