package com.genflowly.activity

import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.activity.sync.registerBuildSyncRoutes
import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Space
import com.genflowly.models.SyncKind
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.providers.S3Provider
import com.genflowly.service.BuildSyncService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.DesktopReleaseService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.confirmVerified
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/**
 * The compatibility window (UA-640): a Mac app of the two releases before this one keeps speaking
 * the sync and runner routes as it learned them, and hears today's answers, until the release
 * feed's minimumVersion moves past it. Then every one of those routes answers 426 with the version
 * to update to, before anything is read.
 *
 * The matrix: the two older versions × (a push in the old shape, a pull without `spaces` or
 * `kinds`, the runner's register, heartbeat and next job) × (the minimum at or below them, the
 * minimum above them).
 */
class CompatibilityWindowTest {

    private val sync = mockk<BuildSyncService>()
    private val codingJobs = mockk<CodingJobsClient>()
    private val store = mockk<S3Provider>()
    private val scope = AppScope()
    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val conversation = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a6b"
    private val chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36"
    private fun mac(version: String) = "$chrome GenflowlyDesktop/$version runner/$runner"

    /** The current release and the two before it: the ones the window keeps. */
    private val current = "0.4.2"
    private val older = listOf("0.4.0", "0.4.1")

    /** What a 0.4.x app pushes: rows without `space`, no memory operations and no usage. */
    private val oldPush = """{"conversations":[{"id":"$conversation","title":"Old shape","updatedAt":"2026-12-22T10:00:00Z"}],
        "messages":[],"pins":[],"tombstones":[],"jobs":[]}"""

    private var manifestText: String = manifest(minimum = "0.2.0")

    init {
        coEvery { store.getText("releases.json") } coAnswers { manifestText }
    }

    @AfterTest
    fun tearDown() = scope.shutdown()

    private fun manifest(minimum: String): String =
        """{"currentRelease":"$current","minimumVersion":"$minimum","releases":[
            {"version":"$current","build":"90","pubDate":"2026-12-24T10:00:00Z","notes":"","zip":"$current/a.zip","dmg":"$current/a.dmg"}]}"""

    private fun ApplicationTestBuilder.setUp(minimum: String) {
        manifestText = manifest(minimum)
        val releases = DesktopReleaseService(store, scope)
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing {
            registerBuildSyncRoutes(sync, mockk<CustomerProfileService>(relaxed = true), releases)
            registerDesktopRunnerRoutes(codingJobs, mockk<CustomerProfileService>(relaxed = true), null, null, releases)
        }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.push(version: String, body: String = oldPush) =
        client.post("/api/v1/sync/build") {
            bearerAuth("CU-A")
            header(HttpHeaders.UserAgent, mac(version))
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    private suspend fun ApplicationTestBuilder.pull(version: String, query: String = "") =
        client.get("/api/v1/sync/build$query") {
            bearerAuth("CU-A")
            header(HttpHeaders.UserAgent, mac(version))
        }

    private suspend fun ApplicationTestBuilder.register(version: String) =
        client.post("/api/v1/desktop/runners") {
            bearerAuth("CU-A")
            header(HttpHeaders.UserAgent, mac(version))
            contentType(ContentType.Application.Json)
            setBody("""{"runnerId":"$runner","deviceName":"Old Mac","appVersion":"$version","adapters":[]}""")
        }

    private suspend fun ApplicationTestBuilder.heartbeat(version: String) =
        client.post("/api/v1/desktop/runners/$runner/heartbeat") {
            bearerAuth("CU-A")
            header(HttpHeaders.UserAgent, mac(version))
            contentType(ContentType.Application.Json)
            setBody("""{"adapters":[]}""")
        }

    private suspend fun ApplicationTestBuilder.nextJob(version: String) =
        client.get("/api/v1/desktop/runners/$runner/jobs/next?wait=0") {
            bearerAuth("CU-A")
            header(HttpHeaders.UserAgent, mac(version))
        }

    @Test
    fun `inside the window an older app's push in the old shape gets today's cursor, id map, refusals and clamps`() = testApplication {
        setUp(minimum = "0.2.0")
        val bodies = mutableListOf<JsonObject>()
        coEvery { sync.push("CU-A", capture(bodies), "CU-A", runner) } returns BuildSyncService.PushResult(
            cursor = "c1",
            agentIds = emptyMap(),
            rejected = listOf(BuildSyncService.Rejected("messages", "m1", SyncMessage.SYNC_UNKNOWN_PARENT)),
            clamped = listOf(BuildSyncService.Clamped("conversations", conversation, "2026-12-22T10:00:00Z")),
        )

        for (version in older) {
            val response = push(version)
            assertEquals(HttpStatusCode.OK, response.status, version)
            val reply = response.json()
            assertEquals("c1", reply["cursor"]!!.jsonPrimitive.content, version)
            assertEquals("SYNC_UNKNOWN_PARENT", reply["rejected"]!!.jsonArray.single().jsonObject["code"]!!.jsonPrimitive.content, version)
            assertEquals(conversation, reply["clamped"]!!.jsonArray.single().jsonObject["id"]!!.jsonPrimitive.content, version)
        }
        // The old shape reaches the service as sent: no space is written in for it, the service reads none as Build.
        assertEquals(older.size, bodies.size)
        bodies.forEach { body ->
            val row = body["conversations"]!!.jsonArray.single().jsonObject
            assertFalse("space" in row, "an old row is not rewritten")
            assertFalse("memoryOps" in body || "usage" in body, "the kinds an old app never sends are not invented")
        }
    }

    @Test
    fun `inside the window an older app's pull without spaces or kinds reads the Build space alone, as it always did`() = testApplication {
        setUp(minimum = "0.2.0")
        coEvery { sync.pull("CU-A", null, 50, null, setOf(Space.BUILD), emptySet()) } returns buildJsonObject { put("cursor", "c0"); put("hasMore", false) }
        coEvery { sync.pull("CU-A", "c0", 20, null, setOf(Space.BUILD), emptySet()) } returns buildJsonObject { put("cursor", "c1"); put("hasMore", false) }

        for (version in older) {
            assertEquals("c0", pull(version).json()["cursor"]!!.jsonPrimitive.content, version)
            assertEquals("c1", pull(version, "?since=c0&limit=20").json()["cursor"]!!.jsonPrimitive.content, version)
        }
        coVerify(exactly = 0) { sync.pull(any(), any(), any(), any(), match { Space.CHAT in it }, any()) }
        coVerify(exactly = 0) { sync.pull(any(), any(), any(), any(), any(), match<Set<SyncKind>> { it.isNotEmpty() }) }
    }

    @Test
    fun `inside the window an older app's runner registers, beats and waits for jobs as before`() = testApplication {
        setUp(minimum = "0.2.0")
        coEvery { codingJobs.registerRunner("CU-A", runner, any()) } returns CodingReply(200, """{"runnerId":"$runner","online":true}""")
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, """{"stopJobIds":[]}""")
        coEvery { codingJobs.nextJob("CU-A", runner, 0) } returns CodingReply(204, "")

        for (version in older) {
            assertEquals(HttpStatusCode.OK, register(version).status, version)
            assertEquals(HttpStatusCode.OK, heartbeat(version).status, version)
            assertEquals(HttpStatusCode.NoContent, nextJob(version).status, version)
        }
    }

    @Test
    fun `once the minimum moves past them, every one of those routes answers 426 with the version to update to, and nothing is read`() = testApplication {
        setUp(minimum = current)

        for (version in older) {
            for (response in listOf(push(version), pull(version), register(version), heartbeat(version), nextJob(version))) {
                assertEquals(HttpStatusCode.UpgradeRequired, response.status, version)
                assertEquals("DESKTOP_UPDATE_REQUIRED", response.code(), version)
                val params = response.json()["params"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content }
                assertEquals(mapOf("minimumVersion" to current, "currentRelease" to current), params, version)
            }
        }
        // The current release itself goes on.
        coEvery { sync.pull("CU-A", null, 50, null, setOf(Space.BUILD), emptySet()) } returns buildJsonObject { put("cursor", "c0"); put("hasMore", false) }
        assertEquals(HttpStatusCode.OK, pull(current).status)
        confirmVerified(codingJobs)
        coVerify(exactly = 0) { sync.push(any(), any(), any(), any()) }
    }

    @Test
    fun `a push from an older app that still sends a body the service refuses hears the same code it always did`() = testApplication {
        setUp(minimum = "0.2.0")
        coEvery { sync.push("CU-A", any(), "CU-A", runner) } throws InvalidInputException(SyncMessage.SYNC_BAD_ID, mapOf("id" to "../etc", "table" to "conversations"))
        for (version in older) {
            val response = push(version, """{"conversations":[{"id":"../etc"}]}""")
            assertEquals(HttpStatusCode.BadRequest, response.status, version)
            assertEquals("SYNC_BAD_ID", response.code(), version)
        }
    }
}
