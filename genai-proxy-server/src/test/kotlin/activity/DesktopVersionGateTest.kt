package com.genflowly.activity

import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.di.AppScope
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.providers.S3Provider
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.plugin
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.HttpMethodRouteSelector
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.RoutingRoot
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.confirmVerified
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.time.Duration
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The minimum Mac app version on the runner's routes (DesktopRunnerActivity and McpBridgeActivity):
 * below the manifest's minimumVersion every route answers 426 before the sign-in, the body or the
 * retrieval server; at or above it, or for any other client, nothing changes.
 */
class DesktopVersionGateTest {

    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val jobId = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"
    private val chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36"
    private fun mac(version: String) = "$chrome GenflowlyDesktop/$version runner/$runner"

    private val codingJobs = mockk<CodingJobsClient>()
    private val audit = mockk<CodingAuditRepository>()
    private val store = mockk<S3Provider>()
    private val scope = AppScope()
    private var bucket: suspend () -> String? = { manifest() }
    private var routes: List<Pair<HttpMethod, String>> = emptyList()

    init {
        coEvery { store.getText("releases.json") } coAnswers { bucket() }
    }

    @AfterTest
    fun tearDown() = scope.shutdown()

    private fun manifest(current: String = "0.2.1", minimum: String? = "0.2.0"): String =
        """{"currentRelease":"$current",${minimum?.let { "\"minimumVersion\":\"$it\"," }.orEmpty()}"releases":[
            {"version":"$current","build":"57","pubDate":"2026-12-22T10:00:00Z","notes":"","zip":"$current/a.zip","dmg":"$current/a.dmg"}]}"""

    /** Every route the runner's activities registered, with its path parameters filled in. */
    private fun runnerRoutes(node: RoutingNode, path: List<String> = emptyList()): List<Pair<HttpMethod, String>> {
        val segment = when (val selector = node.selector) {
            is PathSegmentConstantRouteSelector -> selector.value
            is PathSegmentParameterRouteSelector -> if (selector.name == "runnerId") runner else jobId
            else -> null
        }
        val here = path + listOfNotNull(segment)
        val own = (node.selector as? HttpMethodRouteSelector)?.let { listOf(it.method to "/" + here.joinToString("/")) }.orEmpty()
        return own + node.children.flatMap { runnerRoutes(it, here) }
    }

    private fun ApplicationTestBuilder.setUp(releases: DesktopReleaseService? = DesktopReleaseService(store, scope)) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        application {
            routing { registerDesktopRunnerRoutes(codingJobs, mockk<CustomerProfileService>(relaxed = true), audit, null, releases) }
            routes = runnerRoutes(plugin(RoutingRoot))
        }
    }

    private suspend fun ApplicationTestBuilder.heartbeat(userAgent: String?, signedIn: Boolean = true): HttpResponse =
        client.post("/api/v1/desktop/runners/$runner/heartbeat") {
            if (signedIn) bearerAuth("CU-A")
            userAgent?.let { header(HttpHeaders.UserAgent, it) }
        }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject

    private suspend fun HttpResponse.assertUpdateRequired(route: String = "") {
        assertEquals(HttpStatusCode.UpgradeRequired, status, route)
        val body = json()
        assertEquals("DESKTOP_UPDATE_REQUIRED", body["code"]?.jsonPrimitive?.content, route)
        assertEquals(
            mapOf("minimumVersion" to "0.2.0", "currentRelease" to "0.2.1"),
            body["params"]?.jsonObject?.mapValues { it.value.jsonPrimitive.content },
            route,
        )
    }

    @Test
    fun `below the minimum, every runner and MCP bridge route answers 426 before anything else`() = testApplication {
        setUp()
        startApplication()
        val names = routes.map { (method, path) -> "${method.value} $path" }.toSet()
        val base = "/api/v1/desktop/runners/$runner"
        assertEquals(
            setOf(
                "POST /api/v1/desktop/runners", "POST $base/heartbeat", "GET $base/jobs/next", "GET $base/jobs/$jobId",
                "POST $base/jobs/$jobId/events", "POST $base/jobs/$jobId/finish", "POST $base/jobs/$jobId/fail",
                "POST $base/jobs/$jobId/start", "GET $base/jobs/$jobId/mcp/tools", "POST $base/jobs/$jobId/mcp/call",
                "POST $base/jobs/$jobId/questions", "GET $base/jobs/$jobId/questions/$jobId",
            ),
            names,
        )
        routes.forEach { (method, path) ->
            val signedIn = client.request(path) {
                this.method = method
                bearerAuth("CU-A")
                header(HttpHeaders.UserAgent, mac("0.1.9"))
                if (method == HttpMethod.Post) {
                    contentType(ContentType.Application.Json)
                    setBody("not json")
                }
            }
            signedIn.assertUpdateRequired("${method.value} $path")
            val signedOut = client.request(path) {
                this.method = method
                header(HttpHeaders.UserAgent, mac("0.1.9"))
            }
            signedOut.assertUpdateRequired("${method.value} $path, signed out")
        }
        confirmVerified(codingJobs, audit)
    }

    @Test
    fun `at or above the minimum the call goes on as before`() = testApplication {
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        listOf("0.2.0", "0.2.1", "0.10.0", "1.0.0").forEach { version ->
            val response = heartbeat(mac(version))
            assertEquals(HttpStatusCode.OK, response.status, version)
        }
        coVerify(exactly = 4) { codingJobs.heartbeat("CU-A", runner, any()) }
    }

    @Test
    fun `two-digit parts compare as numbers`() = testApplication {
        bucket = { manifest(current = "0.10.2", minimum = "0.10.0") }
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        assertEquals(HttpStatusCode.UpgradeRequired, heartbeat(mac("0.9.9")).status)
        assertEquals(HttpStatusCode.OK, heartbeat(mac("0.10.0")).status)
    }

    @Test
    fun `an outdated Mac app hears 426 even signed out, a current one the usual 401`() = testApplication {
        setUp()
        heartbeat(mac("0.1.0"), signedIn = false).assertUpdateRequired()
        assertEquals(HttpStatusCode.Unauthorized, heartbeat(mac("0.2.1"), signedIn = false).status)
        assertEquals(HttpStatusCode.Unauthorized, heartbeat(null, signedIn = false).status)
        confirmVerified(codingJobs)
    }

    @Test
    fun `another client, or a marker without a plain version, passes`() = testApplication {
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        listOf(null, chrome, "AI Wrapper/1.0 CFNetwork/1500 Darwin/24.0.0", mac("0.1.0-beta.1"), mac("dev"), "$chrome GenflowlyDesktop/")
            .forEach { assertEquals(HttpStatusCode.OK, heartbeat(it).status, "$it") }
    }

    @Test
    fun `without a manifest, a minimum, or the bucket, every version passes`() {
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        bucket = { null }
        testApplication {
            setUp()
            assertEquals(HttpStatusCode.OK, heartbeat(mac("0.0.1")).status)
        }
        bucket = { manifest(minimum = null) }
        testApplication {
            setUp()
            assertEquals(HttpStatusCode.OK, heartbeat(mac("0.0.1")).status)
        }
        testApplication {
            setUp(DesktopReleaseService(null, scope))
            assertEquals(HttpStatusCode.OK, heartbeat(mac("0.0.1")).status)
        }
        testApplication {
            setUp(releases = null)
            assertEquals(HttpStatusCode.OK, heartbeat(mac("0.0.1")).status)
        }
    }

    @Test
    fun `a manifest that can't be loaded in time lets runner calls through`() = testApplication {
        val never = CompletableDeferred<String?>()
        bucket = { never.await() }
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        val started = System.nanoTime()
        assertEquals(HttpStatusCode.OK, heartbeat(mac("0.1.0")).status)
        assertTrue(Duration.ofNanos(System.nanoTime() - started) < Duration.ofSeconds(10))
        assertEquals(HttpStatusCode.OK, heartbeat(mac("0.1.0")).status)
    }

    @Test
    fun `a manifest that fails to load lets runner calls through`() = testApplication {
        bucket = { throw RuntimeException("S3 is down") }
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        assertEquals(HttpStatusCode.OK, heartbeat(mac("0.1.0")).status)
        assertEquals(HttpStatusCode.OK, heartbeat(mac("0.1.0")).status)
    }
}
