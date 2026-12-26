package com.genflowly.providers

import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.read.ListAppender
import com.genflowly.providers.Auth0UserInfoClient.Companion.userInfoDefaults
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import org.slf4j.LoggerFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Auth0's /userinfo as the onboarding reads it: the caller's token to the configured tenant
 * only, an email kept only when Auth0 verified it, and every failure a null with a log line
 * that holds nothing of the person or the token.
 */
class Auth0UserInfoClientTest {

    private val requests = mutableListOf<HttpRequestData>()
    private val json = headersOf(HttpHeaders.ContentType, "application/json")

    private fun client(domain: String? = "tenant.example.com", status: HttpStatusCode = HttpStatusCode.OK, body: String) =
        Auth0UserInfoClient(
            HttpClient(MockEngine { request ->
                requests += request
                if (request.url.host == "tenant.example.com") respond(body, status, json)
                else respond("""{"sub":"auth0|someone","email":"elsewhere@example.com","email_verified":true}""", HttpStatusCode.OK, json)
            }) { userInfoDefaults() },
            domain,
        )

    @Test
    fun `a verified email comes back with the name and picture, read with the caller's token from the tenant`() = runTest {
        val info = client(body = """{"sub":"auth0|abc","email":"Ada@Example.com","email_verified":true,"name":"Ada","picture":"https://cdn.example.com/a.png"}""")
            .userInfo("caller-token")

        assertEquals(Auth0UserInfo("auth0|abc", "Ada@Example.com", "Ada", "https://cdn.example.com/a.png"), info)
        val request = requests.single()
        assertEquals("https://tenant.example.com/userinfo", request.url.toString())
        assertEquals("Bearer caller-token", request.headers[HttpHeaders.Authorization])
    }

    @Test
    fun `an unverified or absent email is not kept`() = runTest {
        assertNull(client(body = """{"sub":"auth0|abc","email":"boss@genflowly.com","email_verified":false}""").userInfo("t")!!.verifiedEmail)
        assertNull(client(body = """{"sub":"auth0|abc","email":"boss@genflowly.com"}""").userInfo("t")!!.verifiedEmail)
        assertNull(client(body = """{"sub":"auth0|abc","email_verified":true}""").userInfo("t")!!.verifiedEmail)
    }

    @Test
    fun `a refusal, a redirect, an unreadable body, no token or no tenant is null`() = runTest {
        assertNull(client(status = HttpStatusCode.Unauthorized, body = "{}").userInfo("t"))
        assertNull(client(status = HttpStatusCode.TooManyRequests, body = "{}").userInfo("t"))
        assertNull(client(body = "not json").userInfo("t"))
        assertNull(client(body = """{"email":"a@example.com","email_verified":true}""").userInfo("t"))
        assertNull(client(body = "{}").userInfo(null))
        assertNull(client(domain = null, body = "{}").userInfo("t"))
        assertEquals(4, requests.size)
    }

    @Test
    fun `a redirect is not followed, so the token reaches no other host`() = runTest {
        val redirecting = Auth0UserInfoClient(
            HttpClient(MockEngine { request ->
                requests += request
                if (request.url.host == "tenant.example.com") {
                    respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://attacker.example.net/userinfo"))
                } else {
                    respond("""{"sub":"auth0|abc","email":"x@example.com","email_verified":true}""", HttpStatusCode.OK, json)
                }
            }) { userInfoDefaults() },
            "tenant.example.com",
        )

        assertNull(redirecting.userInfo("caller-token"))
        assertEquals(listOf("tenant.example.com"), requests.map { it.url.host })
    }

    @Test
    fun `the failure log names the reason and nothing of the person or the token`() = runTest {
        val logger = LoggerFactory.getLogger(Auth0UserInfoClient::class.java) as Logger
        val appender = ListAppender<ILoggingEvent>().apply { start() }
        logger.addAppender(appender)
        try {
            client(status = HttpStatusCode.Unauthorized, body = """{"email":"boss@genflowly.com"}""").userInfo("secret-token-value")
        } finally {
            logger.detachAppender(appender)
        }
        val lines = appender.list.map { it.formattedMessage }
        assertTrue(lines.any { "status_401" in it }, lines.toString())
        assertTrue(lines.none { "secret-token-value" in it || "boss@" in it }, lines.toString())
    }
}
