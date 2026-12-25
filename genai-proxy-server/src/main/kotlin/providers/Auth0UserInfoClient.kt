package com.genflowly.providers

import com.genflowly.observability.Metrics
import io.ktor.client.HttpClient
import io.ktor.client.HttpClientConfig
import io.ktor.client.engine.cio.CIO
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.accept
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.isSuccess
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import org.slf4j.LoggerFactory

/**
 * What Auth0's /userinfo says of a signed-in person. [verifiedEmail] is set only when Auth0
 * marks the address verified (`email_verified`); an unverified address is never kept.
 */
data class Auth0UserInfo(
    val sub: String,
    val verifiedEmail: String?,
    val name: String?,
    val picture: String?,
)

/**
 * Auth0's /userinfo on the tenant that issues the API's tokens ([domain], AUTH0_SPA_DOMAIN),
 * called with the caller's own access token: the only source of a profile's email. Answers
 * null when there is no domain or token, or when Auth0 can't be reached or refuses; that is
 * logged without anything of the person. The client follows no redirect, so the token goes
 * to the tenant and nowhere else.
 */
class Auth0UserInfoClient(
    private val httpClient: HttpClient,
    private val domain: String?,
) {
    private val logger = LoggerFactory.getLogger(Auth0UserInfoClient::class.java)

    suspend fun userInfo(accessToken: String?): Auth0UserInfo? {
        val host = domain?.trim()?.removePrefix("https://")?.trimEnd('/')?.takeIf { it.isNotEmpty() }
            ?: return failed("unconfigured")
        if (accessToken.isNullOrBlank()) return failed("no_token")
        return try {
            val response = httpClient.get("https://$host/userinfo") {
                bearerAuth(accessToken)
                accept(ContentType.Application.Json)
            }
            if (!response.status.isSuccess()) return failed("status_${response.status.value}")
            parse(response.bodyAsText())?.also { outcome("ok") } ?: failed("unreadable")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failed(e.javaClass.simpleName)
        }
    }

    private fun parse(text: String): Auth0UserInfo? {
        val body = runCatching { Json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
        fun string(name: String): String? =
            (body[name] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }
        val sub = string("sub") ?: return null
        val verified = (body["email_verified"] as? JsonPrimitive)?.booleanOrNull == true
        val email = string("email")?.takeIf { verified && it.length <= MAX_EMAIL_CHARS && '@' in it }
        return Auth0UserInfo(sub = sub, verifiedEmail = email, name = string("name"), picture = string("picture"))
    }

    private fun failed(reason: String): Auth0UserInfo? {
        outcome("failed")
        logger.warn("Auth0 userinfo not read: {}", reason)
        return null
    }

    private fun outcome(status: String) = Metrics.count("auth0_userinfo_total", 1.0, "status" to status)

    companion object {
        /** The longest valid email address (RFC 5321). */
        private const val MAX_EMAIL_CHARS = 254
        private const val TIMEOUT_MILLIS = 5_000L

        /** A client of its own: short timeouts, no retries, no redirects and no headers of other calls. */
        fun forDomain(domain: String?): Auth0UserInfoClient = Auth0UserInfoClient(HttpClient(CIO) { userInfoDefaults() }, domain)

        fun HttpClientConfig<*>.userInfoDefaults() {
            followRedirects = false
            expectSuccess = false
            install(HttpTimeout) {
                requestTimeoutMillis = TIMEOUT_MILLIS
                connectTimeoutMillis = TIMEOUT_MILLIS
                socketTimeoutMillis = TIMEOUT_MILLIS
            }
        }
    }
}
