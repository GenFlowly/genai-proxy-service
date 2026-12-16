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
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The web app calls api.genflowly.com cross-origin, so every API call it makes
 * is gated on a preflight. A preflight that names a header we didn't list used
 * to be a 403, and the browser then dropped the call: a whole session's sidebar,
 * models and agents came back empty.
 */
class CorsTest {

    @Test
    fun `the web app's own headers pass the preflight`() = testApplication {
        application { configureCors() }
        val response = client.options("/api/v1/conversations/pinned") {
            header(HttpHeaders.Origin, "https://genflowly.com")
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization,content-type")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("https://genflowly.com", response.headers[HttpHeaders.AccessControlAllowOrigin])
    }

    @Test
    fun `a header added by something other than the app still passes the preflight`() = testApplication {
        application { configureCors() }
        val response = client.options("/api/v1/conversations/pinned") {
            header(HttpHeaders.Origin, "https://genflowly.com")
            header(HttpHeaders.AccessControlRequestMethod, "GET")
            header(HttpHeaders.AccessControlRequestHeaders, "authorization,x-client-extension")
        }
        assertEquals(HttpStatusCode.OK, response.status)
        val allowed = response.headers[HttpHeaders.AccessControlAllowHeaders].orEmpty().lowercase()
        assertTrue("x-client-extension" in allowed, "Access-Control-Allow-Headers was: $allowed")
    }

    private val panel = "https://admin.genflowly.com"

    private fun ApplicationTestBuilder.adminApp(origins: Set<String> = setOf(panel)) {
        install(ContentNegotiation) { json() }
        application { configureCors(origins) }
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
    fun `customer routes keep accepting any origin`() = testApplication {
        adminApp()
        val response = client.get("/api/v1/conversations") { header(HttpHeaders.Origin, "https://genflowly.com") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("https://genflowly.com", response.headers[HttpHeaders.AccessControlAllowOrigin])
        assertTrue(response.exposed().containsAll(setOf("x-conversation-id", "x-request-id", "etag")), "exposed: ${response.exposed()}")
    }
}
