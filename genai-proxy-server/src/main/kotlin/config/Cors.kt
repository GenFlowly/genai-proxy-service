package com.genflowly.config

import com.genflowly.ResponseHeaders
import com.genflowly.messages.AdminMessage
import com.genflowly.messages.respondMessage
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.decodeURLPart
import io.ktor.server.application.Application
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.plugins.cors.routing.CORS
import io.ktor.server.request.header
import io.ktor.server.request.httpMethod
import io.ktor.server.request.path
import mu.KotlinLogging

private val logger = KotlinLogging.logger {}

// The request headers our own clients send. The admin panel sends
// If-None-Match to revalidate a cached admin list (304 when unchanged).
private val listedRequestHeaders = listOf(
    HttpHeaders.ContentType,
    HttpHeaders.Authorization,
    HttpHeaders.AccessControlAllowOrigin,
    HttpHeaders.AccessControlAllowHeaders,
    HttpHeaders.AccessControlAllowMethods,
    HttpHeaders.IfNoneMatch,
)
private val listedRequestHeadersLowercase = listedRequestHeaders.map { it.lowercase() }.toSet()

private const val ADMIN_PATH = "/api/v1/admin"

/** Whether [path] (raw, as on the request line) names an admin route. */
fun isAdminPath(path: String): Boolean {
    val decoded = runCatching { path.decodeURLPart() }.getOrDefault(path).lowercase()
    return decoded == ADMIN_PATH || decoded.startsWith("$ADMIN_PATH/")
}

/** Whether a browser on [origin] may call the admin routes. [allowed] holds lowercase origins without a trailing slash. */
fun allowsAdminOrigin(origin: String, allowed: Set<String>): Boolean =
    origin.trim().trimEnd('/').lowercase() in allowed

/**
 * CORS for every route, with one narrowing: a browser call to /api/v1/admin
 * from an origin outside [adminPanelOrigins] (ADMIN_PANEL_ORIGINS) is refused
 * with 403, preflight included, so the browser never sends it. Empty
 * [adminPanelOrigins] refuses every cross-origin admin call. Calls without an
 * Origin header (not from a browser page) are left to the admin guard.
 */
fun Application.configureCors(adminPanelOrigins: Set<String> = emptySet()) {
    intercept(ApplicationCallPipeline.Plugins) {
        val origin = call.request.header(HttpHeaders.Origin) ?: return@intercept
        if (isAdminPath(call.request.path()) && !allowsAdminOrigin(origin, adminPanelOrigins)) {
            logger.warn { "Admin call to ${call.request.path()} from origin ${origin.take(200)} refused" }
            call.respondMessage(HttpStatusCode.Forbidden, AdminMessage.ADMIN_ORIGIN_NOT_ALLOWED)
            finish()
        }
    }

    // Name any unlisted header a preflight asks for. It was added outside our
    // clients, and production keeps no other record of what added it.
    // Registered before CORS so it runs before the preflight is answered.
    intercept(ApplicationCallPipeline.Plugins) {
        val requested = call.request.header(HttpHeaders.AccessControlRequestHeaders)
        if (call.request.httpMethod == HttpMethod.Options && requested != null) {
            val unlisted = requested.split(',')
                .map { it.trim().lowercase() }
                .filter { it.isNotEmpty() && it !in listedRequestHeadersLowercase }
            if (unlisted.isNotEmpty()) {
                logger.warn {
                    "CORS preflight for ${call.request.path()} from ${call.request.header(HttpHeaders.Origin)} " +
                        "asks for unlisted request headers $unlisted — allowed"
                }
            }
        }
    }

    install(CORS) {
        // Allow all origins for development
        anyHost()

        allowMethod(HttpMethod.Options)
        allowMethod(HttpMethod.Get)
        allowMethod(HttpMethod.Post)
        allowMethod(HttpMethod.Put)
        allowMethod(HttpMethod.Delete)
        allowMethod(HttpMethod.Patch)

        listedRequestHeaders.forEach { allowHeader(it) }
        // The web app calls api.genflowly.com cross-origin, so each call waits
        // on a preflight, and a browser extension or security agent can add a
        // header of its own. Refusing that header 403'd the preflight, and the
        // browser dropped the call: the session's sidebar, models and agents
        // stayed empty. The API authenticates with a bearer token, so an extra
        // header gets a caller nothing.
        allowHeaders { true }
        exposeHeader(ResponseHeaders.CONVERSATION_ID)
        exposeHeader(ResponseHeaders.MESSAGE_ID)
        exposeHeader(ResponseHeaders.RESPONSE_MESSAGE_ID)
        exposeHeader(ResponseHeaders.AI_VENDOR)
        exposeHeader(ResponseHeaders.INSTRUCTION_ID)
        exposeHeader(ResponseHeaders.INSTRUCTION_VERSION)
        // The admin panel shows the request id on an error, waits out a 429
        // and keeps a list's ETag to send back as If-None-Match.
        exposeHeader(HttpHeaders.XRequestId)
        exposeHeader(HttpHeaders.RetryAfter)
        exposeHeader(HttpHeaders.ETag)

        allowCredentials = true
        allowNonSimpleContentTypes = true

        // For production, replace anyHost() with specific hosts:
        // allowHost("localhost:3000", schemes = listOf("http"))
        // allowHost("your-frontend-domain.com", schemes = listOf("https"))
    }
}
