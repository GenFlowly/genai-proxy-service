package com.genflowly.activity

import com.genflowly.activity.sync.MAX_SYNC_PUSH_BYTES
import com.genflowly.activity.sync.registerBuildSyncRoutes
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.SyncMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.service.BuildSyncService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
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
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The Build sync routes over a mocked BuildSyncService: the sign-in, the size caps, the body
 * checks and the reply passed through. What a push does to the rows is BuildSyncServiceTest.
 */
class BuildSyncRoutesTest {

    private val sync = mockk<BuildSyncService>()
    private val conversation = "6f0a3c7e-2b1d-4e8f-9a0b-1c2d3e4f5a6b"
    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerBuildSyncRoutes(sync, mockk<CustomerProfileService>(relaxed = true)) }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.push(body: String, signedIn: Boolean = true) =
        client.post("/api/v1/sync/build") {
            if (signedIn) bearerAuth("CU-A")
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
        coEvery { sync.push("CU-A", capture(body)) } returns BuildSyncService.PushResult(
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
    fun `an id that isn't a UUID refuses the whole push`() = testApplication {
        setUp()
        coEvery { sync.push("CU-A", any()) } throws InvalidInputException(SyncMessage.SYNC_BAD_ID, mapOf("id" to "../etc", "table" to "conversations"))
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
    fun `a cursor that isn't this account's is refused`() = testApplication {
        setUp()
        coEvery { sync.pull("CU-A", "theirs", any()) } throws InvalidInputException(SyncMessage.SYNC_CURSOR_INVALID)
        val response = client.get("/api/v1/sync/build?since=theirs") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.BadRequest, response.status)
        assertEquals("SYNC_CURSOR_INVALID", response.code())
    }
}
