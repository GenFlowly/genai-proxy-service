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

/**
 * The request headers the web app, the admin panel and the Mac app's live-site page send (the
 * admin panel's If-None-Match revalidates a cached list), the tracing headers of the browser SDKs,
 * and X-Requested-With, which some HTTP libraries add. A preflight naming any other header is
 * still answered, and logged with the headers it named.
 */
private val clientRequestHeaders = listOf(
    HttpHeaders.Authorization,
    HttpHeaders.ContentType,
    HttpHeaders.Accept,
    HttpHeaders.AcceptLanguage,
    HttpHeaders.IfNoneMatch,
    HttpHeaders.XRequestId,
    "X-Requested-With",
    "sentry-trace",
    "baggage",
    "traceparent",
    "tracestate",
)

private const val ADMIN_PATH = "/api/v1/admin"

/**
 * When an unlisted preflight header was last logged: each name at most once a minute, and no more
 * than [maxNames] names remembered, past which nothing more is logged until a minute has passed.
 */
internal class UnlistedHeaderLog(
    private val maxNames: Int = 1000,
    private val intervalNanos: Long = 60_000_000_000L,
    private val nanoTime: () -> Long = System::nanoTime,
) {
    private val lastLogged = java.util.concurrent.ConcurrentHashMap<String, Long>()

    /** Whether [header] may be logged now; true at most once an interval per name. */
    fun due(header: String): Boolean {
        val now = nanoTime()
        if (lastLogged.size >= maxNames) lastLogged.entries.removeIf { now - it.value >= intervalNanos }
        if (lastLogged.size >= maxNames && !lastLogged.containsKey(header)) return false
        var due = false
        lastLogged.compute(header) { _, last ->
            if (last == null || now - last >= intervalNanos) {
                due = true
                now
            } else last
        }
        return due
    }
}

/** Whether [path] (raw, as on the request line) names an admin route. */
fun isAdminPath(path: String): Boolean {
    val decoded = runCatching { path.decodeURLPart() }.getOrDefault(path).lowercase()
    return decoded == ADMIN_PATH || decoded.startsWith("$ADMIN_PATH/")
}

/** Whether a browser on [origin] may call the admin routes. [allowed] holds lowercase origins without a trailing slash. */
fun allowsAdminOrigin(origin: String, allowed: Set<String>): Boolean = normalizeOrigin(origin) in allowed

/** [origin] as the allow-list holds it: trimmed, lowercase, no trailing slash. */
fun normalizeOrigin(origin: String): String = origin.trim().trimEnd('/').lowercase()

/**
 * CORS for every route: a browser page on one of [allowedOrigins] (CORS_ALLOWED_ORIGINS) or
 * [adminPanelOrigins] (ADMIN_PANEL_ORIGINS) may call the API, and gets its origin echoed back,
 * never a wildcard and never Access-Control-Allow-Credentials: the API authenticates with bearer
 * tokens, not cookies. A call or preflight from any other origin is refused with 403 and no
 * Access-Control-Allow-Origin; callers that send no Origin (the iOS app, the Mac app's own calls,
 * servers) are not affected. A preflight may name any request header; one naming a header
 * outside [clientRequestHeaders] is logged with the headers it named.
 *
 * One narrowing on top: a browser call to /api/v1/admin from an origin outside
 * [adminPanelOrigins] is refused with 403 ADMIN_ORIGIN_NOT_ALLOWED, preflight included. Empty
 * [adminPanelOrigins] refuses every cross-origin admin call. Calls without an Origin header are
 * left to the admin guard.
 */
fun Application.configureCors(
    adminPanelOrigins: Set<String> = emptySet(),
    allowedOrigins: Set<String> = emptySet(),
) {
    val origins = (allowedOrigins + adminPanelOrigins).map(::normalizeOrigin).toSet()
    val headersLowercase = clientRequestHeaders.map { it.lowercase() }.toSet()
    if (origins.isEmpty()) logger.warn { "CORS_ALLOWED_ORIGINS is empty: browser pages on other origins can't call the API" }

    intercept(ApplicationCallPipeline.Plugins) {
        val origin = call.request.header(HttpHeaders.Origin) ?: return@intercept
        if (isAdminPath(call.request.path()) && !allowsAdminOrigin(origin, adminPanelOrigins)) {
            logger.warn { "Admin call to ${call.request.path()} from origin ${origin.take(200)} refused" }
            call.respondMessage(HttpStatusCode.Forbidden, AdminMessage.ADMIN_ORIGIN_NOT_ALLOWED)
            finish()
        }
    }

    // Names an unlisted header a preflight from one of our origins asks for, once a minute per
    // header: it was added outside our clients, and production keeps no other record of what added
    // it. Other origins are refused unlogged, so a stranger can't fill the log.
    // Registered before CORS so it runs before the preflight is answered.
    val preflightLog = UnlistedHeaderLog()
    intercept(ApplicationCallPipeline.Plugins) {
        val requested = call.request.header(HttpHeaders.AccessControlRequestHeaders)
        val origin = call.request.header(HttpHeaders.Origin)
        if (call.request.httpMethod == HttpMethod.Options && requested != null && origin != null && normalizeOrigin(origin) in origins) {
            val unlisted = requested.split(',')
                .map { it.trim().lowercase() }
                .filter { it.isNotEmpty() && it !in headersLowercase }
                .filter { preflightLog.due(it) }
            if (unlisted.isNotEmpty()) {
                logger.warn {
                    "CORS preflight for ${call.request.path()} from ${origin.take(200)} " +
                        "names unlisted request headers ${unlisted.take(20).map { it.take(60) }}: allowed"
                }
            }
        }
    }

    install(CORS) {
        allowOrigins { normalizeOrigin(it) in origins }

        allowMethod(HttpMethod.Options)
        allowMethod(HttpMethod.Get)
        allowMethod(HttpMethod.Post)
        allowMethod(HttpMethod.Put)
        allowMethod(HttpMethod.Delete)
        allowMethod(HttpMethod.Patch)

        clientRequestHeaders.forEach { allowHeader(it) }
        // Any request header passes: a browser extension or security agent may add one of its
        // own to every call, and refusing it drops the page's calls. Tokens are bearer, no
        // credentials header is sent, and the origin allow-list is the control.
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

        allowCredentials = false
        allowNonSimpleContentTypes = true
    }
}
