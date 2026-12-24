package com.genflowly.activity

import com.genflowly.activity.sync.MAX_SYNC_PUSH_BYTES
import com.genflowly.activity.sync.registerBuildSyncRoutes
import com.genflowly.di.AppScope
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Space
import com.genflowly.models.SyncKind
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
import io.mockk.slot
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

/**
 * The Build sync routes over a mocked BuildSyncService: the sign-in, the size caps, the body
 * checks, the reply passed through, and the Mac app's minimum version (426 before anything
 * else). What a push does to the rows is BuildSyncServiceTest.
 */
class BuildSyncRoutesTest {

    private val sync = mockk<BuildSyncService>()
    private val store = mockk<S3Provider>()
    private val scope = AppScope()
    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val conversation = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a6b"
    private val chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36"
    private fun mac(version: String) = "$chrome GenflowlyDesktop/$version runner/$runner"

    init {
        coEvery { store.getText("releases.json") } returns """{"currentRelease":"0.2.1","minimumVersion":"0.2.0","releases":[
            {"version":"0.2.1","build":"57","pubDate":"2026-12-22T10:00:00Z","notes":"","zip":"0.2.1/a.zip","dmg":"0.2.1/a.dmg"}]}"""
    }

    @AfterTest
    fun tearDown() = scope.shutdown()

    private fun ApplicationTestBuilder.setUp(releases: DesktopReleaseService? = null) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerBuildSyncRoutes(sync, mockk<CustomerProfileService>(relaxed = true), releases) }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.push(body: String, userAgent: String? = null, signedIn: Boolean = true) =
        client.post("/api/v1/sync/build") {
            if (signedIn) bearerAuth("CU-A")
            userAgent?.let { header(HttpHeaders.UserAgent, it) }
            contentType(ContentType.Application.Json)
            setBody(body)
        }

    @Test
    fun `both routes need a sign-in`() = testApplication {
        setUp()
        assertEquals(HttpStatusCode.Unauthorized, push("{}", signedIn = false).status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/sync/build").status)
    }

    @Test
    fun `a push passes the body to the account and answers the cursor, the id map, the refusals and the clamps`() = testApplication {
        setUp()
        val body = slot<JsonObject>()
        coEvery { sync.push("CU-A", capture(body), "CU-A", null) } returns BuildSyncService.PushResult(
            cursor = "c1",
            agentIds = mapOf("1f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a6b" to "GRP0123456789AB"),
            rejected = listOf(BuildSyncService.Rejected("messages", "m1", SyncMessage.SYNC_UNKNOWN_PARENT)),
            clamped = listOf(BuildSyncService.Clamped("conversations", conversation, "2026-12-22T10:00:00Z")),
        )
        val response = push("""{"conversations":[{"id":"$conversation","updatedAt":"2026-12-22T10:00:00Z"}]}""")
        assertEquals(HttpStatusCode.OK, response.status)
        val reply = response.json()
        assertEquals("c1", reply["cursor"]!!.jsonPrimitive.content)
        assertEquals("GRP0123456789AB", reply["agentIds"]!!.jsonObject["1f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a6b"]!!.jsonPrimitive.content)
        val rejected = reply["rejected"]!!.jsonArray.single().jsonObject
        assertEquals(mapOf("table" to "messages", "id" to "m1", "code" to "SYNC_UNKNOWN_PARENT"), rejected.mapValues { it.value.jsonPrimitive.content })
        val clamped = reply["clamped"]!!.jsonArray.single().jsonObject
        assertEquals("2026-12-22T10:00:00Z", clamped["updatedAt"]!!.jsonPrimitive.content)
        assertEquals(conversation, body.captured["conversations"]!!.jsonArray.single().jsonObject["id"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a push answers the part and instruction id maps beside the agents', and a refused instruction with its code`() = testApplication {
        setUp()
        coEvery { sync.push("CU-A", any(), any(), any()) } returns BuildSyncService.PushResult(
            cursor = "c1",
            agentIds = emptyMap(),
            rejected = listOf(BuildSyncService.Rejected("instructions", "7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b01", SyncMessage.SYNC_UNKNOWN_PART, mapOf("partId" to "p"))),
            clamped = emptyList(),
            partIds = mapOf("7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01" to "PRT-1"),
            instructionIds = mapOf("7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b02" to "INS-2"),
        )

        val reply = push("""{"parts":[],"instructions":[]}""").json()

        assertEquals("PRT-1", reply["partIds"]!!.jsonObject["7a0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a01"]!!.jsonPrimitive.content)
        assertEquals("INS-2", reply["instructionIds"]!!.jsonObject["7b0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5b02"]!!.jsonPrimitive.content)
        assertEquals("SYNC_UNKNOWN_PART", reply["rejected"]!!.jsonArray.single().jsonObject["code"]!!.jsonPrimitive.content)
    }

    @Test
    fun `more than 500 parts or instructions in one push is too large`() = testApplication {
        setUp()
        val rows = (1..501).joinToString(",") { """{"id":"$conversation","updatedAt":"2026-12-22T10:00:00Z"}""" }

        assertEquals(HttpStatusCode.PayloadTooLarge, push("""{"parts":[$rows]}""").status)
        assertEquals(HttpStatusCode.PayloadTooLarge, push("""{"instructions":[$rows]}""").status)
        confirmVerified(sync)
    }

    @Test
    fun `an id that isn't a UUID refuses the whole push`() = testApplication {
        setUp()
        coEvery { sync.push("CU-A", any(), any(), any()) } throws InvalidInputException(SyncMessage.SYNC_BAD_ID, mapOf("id" to "../etc", "table" to "conversations"))
        val response = push("""{"conversations":[{"id":"../etc"}]}""")
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("SYNC_BAD_ID", response.code())
        assertEquals("../etc", response.json()["params"]!!.jsonObject["id"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a body that isn't JSON is refused`() = testApplication {
        setUp()
        val response = push("not json")
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("INVALID_REQUEST_BODY", response.code())
        confirmVerified(sync)
    }

    @Test
    fun `more than 500 rows in one table, or more than 5 MB, is too large`() = testApplication {
        setUp()
        val rows = (1..501).joinToString(",") { """{"id":"$conversation","updatedAt":"2026-12-22T10:00:00Z"}""" }
        val tooMany = push("""{"pins":[$rows]}""")
        assertEquals(HttpStatusCode.PayloadTooLarge, tooMany.status)
        assertEquals("SYNC_TOO_LARGE", tooMany.code())
        assertEquals(mapOf("maxRows" to "500", "maxBytes" to "5"), tooMany.json()["params"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content })
        val tooBig = push("""{"messages":[{"id":"$conversation","text":"${"x".repeat(MAX_SYNC_PUSH_BYTES)}"}]}""")
        assertEquals(HttpStatusCode.PayloadTooLarge, tooBig.status)
        assertEquals("SYNC_TOO_LARGE", tooBig.code())
        confirmVerified(sync)
    }

    @Test
    fun `a pull passes the cursor and the limit and answers the page`() = testApplication {
        setUp()
        coEvery { sync.pull("CU-A", "c1", 20) } returns buildJsonObject { put("cursor", "c2"); put("hasMore", false) }
        coEvery { sync.pull("CU-A", null, 50) } returns buildJsonObject { put("cursor", "c0"); put("hasMore", true) }
        val page = client.get("/api/v1/sync/build?since=c1&limit=20") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, page.status)
        assertEquals("c2", page.json()["cursor"]!!.jsonPrimitive.content)
        val first = client.get("/api/v1/sync/build") { bearerAuth("CU-A") }
        assertEquals("c0", first.json()["cursor"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a pull asks for the Build space alone unless spaces names Chat too, and an unknown space is refused`() = testApplication {
        setUp()
        coEvery { sync.pull("CU-A", null, 50, null, setOf(Space.BUILD, Space.CHAT)) } returns buildJsonObject { put("cursor", "both"); put("hasMore", false) }
        coEvery { sync.pull("CU-A", null, 50, null, setOf(Space.BUILD)) } returns buildJsonObject { put("cursor", "build"); put("hasMore", false) }
        assertEquals("both", client.get("/api/v1/sync/build?spaces=build,chat") { bearerAuth("CU-A") }.json()["cursor"]!!.jsonPrimitive.content)
        assertEquals("build", client.get("/api/v1/sync/build?spaces=build") { bearerAuth("CU-A") }.json()["cursor"]!!.jsonPrimitive.content)
        assertEquals("build", client.get("/api/v1/sync/build?spaces=") { bearerAuth("CU-A") }.json()["cursor"]!!.jsonPrimitive.content)
        val unknown = client.get("/api/v1/sync/build?spaces=build,attic") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.BadRequest, unknown.status)
        assertEquals("SPACE_INVALID", unknown.code())
    }

    @Test
    fun `a pull answers memory operations only when kinds names them, and an unknown kind is refused`() = testApplication {
        setUp()
        coEvery { sync.pull("CU-A", null, 50, null, setOf(Space.BUILD), setOf(SyncKind.MEMORY_OPS, SyncKind.USAGE)) } returns buildJsonObject { put("cursor", "kinds"); put("hasMore", false) }
        coEvery { sync.pull("CU-A", null, 50, null, setOf(Space.BUILD), emptySet()) } returns buildJsonObject { put("cursor", "none"); put("hasMore", false) }
        assertEquals("kinds", client.get("/api/v1/sync/build?kinds=memoryOps,usage") { bearerAuth("CU-A") }.json()["cursor"]!!.jsonPrimitive.content)
        assertEquals("none", client.get("/api/v1/sync/build") { bearerAuth("CU-A") }.json()["cursor"]!!.jsonPrimitive.content)
        assertEquals("none", client.get("/api/v1/sync/build?kinds=") { bearerAuth("CU-A") }.json()["cursor"]!!.jsonPrimitive.content)
        val unknown = client.get("/api/v1/sync/build?kinds=memoryOps,attic") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.BadRequest, unknown.status)
        assertEquals("SYNC_KIND_INVALID", unknown.code())
        assertEquals("attic", unknown.json()["params"]!!.jsonObject["kind"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a push names the Mac by the runner id in its user agent, and answers the usage number the cloud has`() = testApplication {
        setUp()
        coEvery { sync.push("CU-A", any(), "CU-A", runner) } returns BuildSyncService.PushResult("c1", emptyMap(), emptyList(), emptyList(), usageSeq = 12)
        coEvery { sync.push("CU-A", any(), "CU-A", null) } returns BuildSyncService.PushResult("c1", emptyMap(), emptyList(), emptyList())
        assertEquals("12", push("""{"usage":[]}""", userAgent = mac("0.2.1")).json()["usageSeq"]!!.jsonPrimitive.content)
        assertEquals(null, push("""{"usage":[]}""").json()["usageSeq"])
    }

    @Test
    fun `a cursor that isn't this account's is refused`() = testApplication {
        setUp()
        coEvery { sync.pull("CU-A", "theirs", any()) } throws InvalidInputException(SyncMessage.SYNC_CURSOR_INVALID)
        val response = client.get("/api/v1/sync/build?since=theirs") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("SYNC_CURSOR_INVALID", response.code())
    }

    @Test
    fun `a Mac app below the minimum version hears 426 on both routes before anything else, a current one syncs`() = testApplication {
        setUp(DesktopReleaseService(store, scope))
        coEvery { sync.push("CU-A", any(), any(), any()) } returns BuildSyncService.PushResult("c1", emptyMap(), emptyList(), emptyList())
        coEvery { sync.pull("CU-A", null, 50) } returns buildJsonObject { put("cursor", "c1"); put("hasMore", false) }

        val outdatedPush = push("{}", userAgent = mac("0.1.9"))
        assertEquals(HttpStatusCode.UpgradeRequired, outdatedPush.status)
        assertEquals("DESKTOP_UPDATE_REQUIRED", outdatedPush.code())
        assertEquals("0.2.0", outdatedPush.json()["params"]!!.jsonObject["minimumVersion"]!!.jsonPrimitive.content)
        val outdatedPull = client.get("/api/v1/sync/build") { bearerAuth("CU-A"); header(HttpHeaders.UserAgent, mac("0.1.9")) }
        assertEquals(HttpStatusCode.UpgradeRequired, outdatedPull.status)
        assertEquals("DESKTOP_UPDATE_REQUIRED", outdatedPull.code())
        val signedOut = push("{}", userAgent = mac("0.1.9"), signedIn = false)
        assertEquals(HttpStatusCode.UpgradeRequired, signedOut.status)
        coVerify(exactly = 0) { sync.push(any(), any(), any(), any()) }
        coVerify(exactly = 0) { sync.pull(any(), any(), any()) }

        assertEquals(HttpStatusCode.OK, push("{}", userAgent = mac("0.2.1")).status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/sync/build") { bearerAuth("CU-A"); header(HttpHeaders.UserAgent, mac("0.2.0")) }.status)
    }
}
