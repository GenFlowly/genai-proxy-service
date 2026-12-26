package com.genflowly.config

import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.options
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The web app calls api.genflowly.com cross-origin, so every API call it makes is gated on a
 * preflight. Only the configured origins (F-37, UA-721) get one answered, with their own origin
 * echoed and no credentials. A preflight that names a header we didn't list used to be a 403,
 * and the browser then dropped the call: a whole session's sidebar, models and agents came back
 * empty, so any request header passes.
 */
class CorsTest {
    private val web = "https://genflowly.com"

    @Test
    fun `the web app's own headers pass the preflight`() = testApplication {
        application { configureCors(allowedOrigins = setOf(web)) }
        val response = client.options("/api/v1/conversations/pinned") {
            header(HttpHeaders.Origin, web)
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization,content-type,sentry-trace,baggage")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(web, response.headers[HttpHeaders.AccessControlAllowOrigin])
        assertNull(response.headers[HttpHeaders.AccessControlAllowCredentials])
    }

    @Test
    fun `a disallowed origin gets no CORS headers, preflight and call alike`() = testApplication {
        install(ContentNegotiation) { json() }
        application { configureCors(allowedOrigins = setOf(web)) }
        routing { get("/api/v1/conversations") { call.respondText("ok") } }
        val preflight = client.options("/api/v1/conversations") {
            header(HttpHeaders.Origin, "https://evil.example")
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization")
        }
        val call = client.get("/api/v1/conversations") { header(HttpHeaders.Origin, "https://genflowly.com.evil.example") }
        listOf(preflight, call).forEach { response ->
            assertEquals(HttpStatusCode.Forbidden, response.status)
            assertNull(response.headers[HttpHeaders.AccessControlAllowOrigin])
            assertNull(response.headers[HttpHeaders.AccessControlAllowCredentials])
        }
        assertEquals("ok", client.get("/api/v1/conversations").bodyAsText(), "a caller without an Origin is not a browser page")
    }

    @Test
    fun `a header added by something other than the app still passes the preflight`() = testApplication {
        application { configureCors(allowedOrigins = setOf(web)) }
        val response = client.options("/api/v1/conversations/pinned") {
            header(HttpHeaders.Origin, web)
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization,x-client-extension")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(web, response.headers[HttpHeaders.AccessControlAllowOrigin])
        assertTrue("x-client-extension" in response.headers[HttpHeaders.AccessControlAllowHeaders].orEmpty().lowercase())
        assertNull(response.headers[HttpHeaders.AccessControlAllowCredentials])
    }

    @Test
    fun `a header added by something other than the app does not open another origin`() = testApplication {
        application { configureCors(allowedOrigins = setOf(web)) }
        val response = client.options("/api/v1/conversations/pinned") {
            header(HttpHeaders.Origin, "https://evil.example")
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization,x-client-extension")
        }
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertNull(response.headers[HttpHeaders.AccessControlAllowOrigin])
    }

    @Test
    fun `an origin is matched exactly, with its scheme and port`() = testApplication {
        application { configureCors(allowedOrigins = setOf("http://localhost:3000")) }
        suspend fun allowOrigin(origin: String) = client.options("/api/v1/models") {
            header(HttpHeaders.Origin, origin)
            header(HttpHeaders.AccessControlRequestMethod, "GET")
        }.headers[HttpHeaders.AccessControlAllowOrigin]
        assertEquals("http://localhost:3000", allowOrigin("http://localhost:3000"))
        assertNull(allowOrigin("https://localhost:3000"))
        assertNull(allowOrigin("http://localhost:3001"))
        assertNull(allowOrigin("null"))
    }

    private val panel = "https://admin.genflowly.com"

    private fun ApplicationTestBuilder.adminApp(origins: Set<String> = setOf(panel)) {
        install(ContentNegotiation) { json() }
        application { configureCors(origins, setOf(web)) }
        routing {
            get("/api/v1/admin/system-api-keys") { call.respondText("ok") }
            get("/api/v1/conversations") { call.respondText("ok") }
        }
    }

    private suspend fun ApplicationTestBuilder.preflight(path: String, origin: String) = client.options(path) {
        header(HttpHeaders.Origin, origin)
        header(HttpHeaders.AccessControlRequestMethod, "GET")
        header(HttpHeaders.AccessControlRequestHeaders, "authorization")
    }

    private fun HttpResponse.exposed(): Set<String> =
        headers[HttpHeaders.AccessControlExposeHeaders].orEmpty().lowercase().split(',').map { it.trim() }.toSet()

    @Test
    fun `the admin panel's origin may send If-None-Match and read ETag, X-Request-Id and Retry-After`() = testApplication {
        adminApp()
        val preflight = client.options("/api/v1/admin/system-api-keys") {
            header(HttpHeaders.Origin, panel)
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization,if-none-match")
        }
        assertEquals(HttpStatusCode.OK, preflight.status)
        assertEquals(panel, preflight.headers[HttpHeaders.AccessControlAllowOrigin])
        val allowed = preflight.headers[HttpHeaders.AccessControlAllowHeaders].orEmpty().lowercase()
        assertTrue("if-none-match" in allowed, "Access-Control-Allow-Headers was: $allowed")

        val call = client.get("/api/v1/admin/system-api-keys") { header(HttpHeaders.Origin, panel) }
        assertEquals(HttpStatusCode.OK, call.status)
        assertEquals(panel, call.headers[HttpHeaders.AccessControlAllowOrigin])
        assertTrue(call.exposed().containsAll(setOf("etag", "x-request-id", "retry-after")), "exposed: ${call.exposed()}")
    }

    @Test
    fun `any other site is refused on admin routes, preflight and call alike`() = testApplication {
        adminApp()
        val preflight = preflight("/api/v1/admin/system-api-keys", "https://genflowly.com")
        val call = client.get("/api/v1/admin/system-api-keys") { header(HttpHeaders.Origin, "https://evil.example") }
        val encoded = client.get("/api/v1/%61dmin/system-api-keys") { header(HttpHeaders.Origin, "https://evil.example") }

        listOf(preflight, call, encoded).forEach { response ->
            assertEquals(HttpStatusCode.Forbidden, response.status)
            assertNull(response.headers[HttpHeaders.AccessControlAllowOrigin])
            assertNull(response.headers[HttpHeaders.AccessControlExposeHeaders])
            assertTrue(response.bodyAsText().contains("ADMIN_ORIGIN_NOT_ALLOWED"), response.bodyAsText())
        }
    }

    @Test
    fun `no ADMIN_PANEL_ORIGINS refuses every browser call to an admin route`() = testApplication {
        adminApp(origins = emptySet())
        assertEquals(HttpStatusCode.Forbidden, preflight("/api/v1/admin/system-api-keys", panel).status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/admin/system-api-keys").status)
    }

    @Test
    fun `customer routes accept the admin panel and the configured origins, nothing else`() = testApplication {
        install(ContentNegotiation) { json() }
        application { configureCors(setOf(panel), setOf(web)) }
        routing { get("/api/v1/conversations") { call.respondText("ok") } }
        listOf(web, panel).forEach { origin ->
            val response = client.get("/api/v1/conversations") { header(HttpHeaders.Origin, origin) }
            assertEquals(HttpStatusCode.OK, response.status)
            assertEquals(origin, response.headers[HttpHeaders.AccessControlAllowOrigin])
            assertTrue(response.exposed().containsAll(setOf("x-conversation-id", "x-request-id", "etag")), "exposed: ${response.exposed()}")
        }
        assertEquals(HttpStatusCode.Forbidden, client.get("/api/v1/conversations") { header(HttpHeaders.Origin, "https://evil.example") }.status)
    }

    private fun preflightWarnings(block: suspend ApplicationTestBuilder.() -> Unit): List<String> {
        val root = org.slf4j.LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as ch.qos.logback.classic.Logger
        val appender = ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent>().apply { start() }
        root.addAppender(appender)
        try {
            testApplication { block() }
        } finally {
            root.detachAppender(appender)
        }
        return appender.list.map { it.formattedMessage }.filter { "unlisted request headers" in it }
    }

    @Test
    fun `an unlisted header is logged for our own origins only, and once a minute`() {
        val logged = preflightWarnings {
            application { configureCors(allowedOrigins = setOf(web)) }
            repeat(3) {
                client.options("/api/v1/models") {
                    header(HttpHeaders.Origin, "https://evil.example")
                    header(HttpHeaders.AccessControlRequestMethod, "GET")
                    header(HttpHeaders.AccessControlRequestHeaders, "x-flood-$it")
                }
            }
            repeat(3) {
                client.options("/api/v1/models") {
                    header(HttpHeaders.Origin, web)
                    header(HttpHeaders.AccessControlRequestMethod, "GET")
                    header(HttpHeaders.AccessControlRequestHeaders, "authorization,x-client-extension")
                }
            }
        }
        assertEquals(1, logged.size, "$logged")
        assertTrue("x-client-extension" in logged.single() && "evil" !in logged.single(), logged.single())
    }

    @Test
    fun `the unlisted-header log remembers a bounded set of names`() {
        var now = 0L
        val log = UnlistedHeaderLog(maxNames = 2, intervalNanos = 1_000, nanoTime = { now })
        assertTrue(log.due("a"))
        assertFalse(log.due("a"))
        assertTrue(log.due("b"))
        assertFalse(log.due("c"))
        now += 1_000
        assertTrue(log.due("c"))
        assertTrue(log.due("a"))
    }
}
