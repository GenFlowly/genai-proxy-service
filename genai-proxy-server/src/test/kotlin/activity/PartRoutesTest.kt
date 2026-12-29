package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.part.registerPartRoutes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.ModerationMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.PartMessage
import com.genflowly.messages.VersionMessage
import com.genflowly.models.PartScope
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import com.genflowly.models.api.DraftResponse
import com.genflowly.models.api.PartFollowerEntry
import com.genflowly.models.api.PartFollowersResponse
import com.genflowly.models.api.PartListResponse
import com.genflowly.models.api.PartResponse
import com.genflowly.models.api.PartSearchResponse
import com.genflowly.providers.SearchNotConfiguredException
import com.genflowly.providers.SearchSetupReason
import com.genflowly.providers.SearchUnavailableException
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import com.genflowly.service.ContentBlockedException
import com.genflowly.service.PartService
import com.genflowly.service.UserBlockedException
import com.genflowly.service.PartSnapshot
import com.genflowly.service.VersioningService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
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
import io.ktor.server.auth.jwt.JWTPrincipal
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** The part routes: each one's answer and refusals, sign-in, and the AI-data consent on create. */
class PartRoutesTest {

    private val sub = "auth0|abc"
    private val azp = "client-1"
    private val parts = mockk<PartService>()
    private val versioning = mockk<VersioningService>()
    private val instructions = mockk<InstructionService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    private val part = PartResponse(
        id = "PRT-1", version = 1, name = "Citations", text = "Cite.", role = ShareRole.OWNER,
        creatorId = "CU-1", creatorName = "maria", visibility = PartVisibility.PRIVATE,
    )

    private fun ApplicationTestBuilder.setUp(consent: Boolean = true) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") {
                authenticate {
                    JWTPrincipal(JWT.decode(JWT.create().withSubject(sub).withClaim("sub", sub).withClaim("azp", azp).sign(Algorithm.none())))
                }
            }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerPartRoutes(parts, versioning, instructions, profiles) }
        coEvery { profiles.getCustomerIdForToken(sub, azp) } returns "CU-1"
        coEvery { profiles.hasAiDataConsent(sub, azp) } returns consent
    }

    private fun code(response: HttpResponse, body: String) =
        response.status to Json.parseToJsonElement(body).jsonObject["code"]?.jsonPrimitive?.content

    private suspend fun ApplicationTestBuilder.create() = client.post("/api/v1/part") {
        bearerAuth("t")
        contentType(ContentType.Application.Json)
        setBody("""{"name":"Citations","text":"Cite.","fromInstructionId":"INS-1"}""")
    }

    @Test
    fun `create answers v1 of the new part`() = testApplication {
        setUp()
        coEvery { parts.createPart("CU-1", "Citations", "Cite.", "INS-1", "t") } returns part

        val response = create()

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("PRT-1", Json.parseToJsonElement(response.bodyAsText()).jsonObject["id"]?.jsonPrimitive?.content)
    }

    @Test
    fun `create without the AI-data consent is refused and makes nothing`() = testApplication {
        setUp(consent = false)

        assertEquals(428, create().status.value)
        coVerify(exactly = 0) { parts.createPart(any(), any(), any(), any(), any()) }
    }

    @Test
    fun `every route needs a sign-in`() = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerPartRoutes(parts, versioning, instructions, profiles) }

        listOf("/api/v1/parts", "/api/v1/parts/search?q=x", "/api/v1/parts/PRT-1", "/api/v1/parts/PRT-1/version?version=1").forEach {
            assertEquals(HttpStatusCode.Unauthorized, client.get(it).status, it)
        }
        assertEquals(HttpStatusCode.Unauthorized, client.post("/api/v1/part").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("/api/v1/part/draft").status)
        assertEquals(HttpStatusCode.Unauthorized, client.delete("/api/v1/parts/PRT-1").status)
    }

    @Test
    fun `the list reads its scope, cursor and limit, and refuses an unknown scope`() = testApplication {
        setUp()
        coEvery { parts.listParts("CU-1", PartScope.LIBRARY, "50", 10) } returns PartListResponse(listOf(part), "60")

        val listed = client.get("/api/v1/parts?scope=library&cursor=50&limit=10") { bearerAuth("t") }
        assertEquals(HttpStatusCode.OK, listed.status)
        assertEquals("60", Json.parseToJsonElement(listed.bodyAsText()).jsonObject["nextCursor"]?.jsonPrimitive?.content)

        val unknown = client.get("/api/v1/parts?scope=everything") { bearerAuth("t") }
        assertEquals(HttpStatusCode.BadRequest to "PART_SCOPE_UNKNOWN", code(unknown, unknown.bodyAsText()))
    }

    @Test
    fun `search reads its query, scope and limit, and is not mistaken for a part id`() = testApplication {
        setUp()
        coEvery { parts.searchParts("CU-1", PartScope.LIBRARY, "cite sources", 10) } returns
            PartSearchResponse(listOf(part), "keyword_only", "SEARCH_KEYWORD_ONLY")
        coEvery { parts.searchParts("CU-1", PartScope.MINE, "", PartService.DEFAULT_PAGE) } returns PartSearchResponse(emptyList())

        val found = client.get("/api/v1/parts/search?q=cite%20sources&scope=library&limit=10") { bearerAuth("t") }
        assertEquals(HttpStatusCode.OK, found.status)
        val body = Json.parseToJsonElement(found.bodyAsText()).jsonObject
        assertEquals("PRT-1", body["parts"]!!.jsonArray.single().jsonObject["id"]?.jsonPrimitive?.content)
        assertEquals("keyword_only" to "SEARCH_KEYWORD_ONLY", body["mode"]?.jsonPrimitive?.content to body["notice"]?.jsonPrimitive?.content)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/parts/search") { bearerAuth("t") }.status)
        coVerify(exactly = 0) { parts.getPart(any(), any()) }

        val unknown = client.get("/api/v1/parts/search?q=x&scope=everything") { bearerAuth("t") }
        assertEquals(HttpStatusCode.BadRequest to "PART_SCOPE_UNKNOWN", code(unknown, unknown.bodyAsText()))
    }

    @Test
    fun `a search that can't run answers 409 naming the missing setting, or 502`() = testApplication {
        setUp()
        coEvery { parts.searchParts("CU-1", any(), "db", any()) } throws SearchNotConfiguredException(SearchSetupReason.VECTOR_DB, "No vector DB")
        coEvery { parts.searchParts("CU-1", any(), "key", any()) } throws SearchNotConfiguredException(SearchSetupReason.EMBEDDING_KEY, "No key")
        coEvery { parts.searchParts("CU-1", any(), "down", any()) } throws SearchUnavailableException(500, "Search failed: 500")

        for ((q, reason) in listOf("db" to "VECTOR_DB_NOT_CONFIGURED", "key" to "EMBEDDING_KEY_MISSING")) {
            val response = client.get("/api/v1/parts/search?q=$q") { bearerAuth("t") }
            val body = Json.parseToJsonElement(response.bodyAsText()).jsonObject
            assertEquals(HttpStatusCode.Conflict, response.status)
            assertEquals("SEARCH_NOT_CONFIGURED" to reason, body["code"]?.jsonPrimitive?.content to body["reason"]?.jsonPrimitive?.content)
        }
        val down = client.get("/api/v1/parts/search?q=down") { bearerAuth("t") }
        assertEquals(HttpStatusCode.BadGateway to "SEARCH_UNAVAILABLE", code(down, down.bodyAsText()))
    }

    @Test
    fun `search without the AI-data consent is refused and searches nothing`() = testApplication {
        setUp(consent = false)

        assertEquals(428, client.get("/api/v1/parts/search?q=x") { bearerAuth("t") }.status.value)
        coVerify(exactly = 0) { parts.searchParts(any(), any(), any(), any()) }
    }

    @Test
    fun `one part, latest or by version, is 404 PART_NOT_FOUND when the caller can't see it`() = testApplication {
        setUp()
        coEvery { parts.getPart("CU-1", "PRT-1") } returns part
        coEvery { parts.getPart("CU-1", "PRT-2") } returns null
        coEvery { parts.getPartVersion("CU-1", "PRT-1", 1) } returns part
        coEvery { parts.getPartVersion("CU-1", "PRT-1", 9) } returns null

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/parts/PRT-1") { bearerAuth("t") }.status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/parts/PRT-1/version?version=1") { bearerAuth("t") }.status)
        val missing = client.get("/api/v1/parts/PRT-2") { bearerAuth("t") }
        assertEquals(HttpStatusCode.NotFound to "PART_NOT_FOUND", code(missing, missing.bodyAsText()))
        val noVersion = client.get("/api/v1/parts/PRT-1/version?version=9") { bearerAuth("t") }
        assertEquals(HttpStatusCode.NotFound to "PART_NOT_FOUND", code(noVersion, noVersion.bodyAsText()))
        val unnumbered = client.get("/api/v1/parts/PRT-1/version") { bearerAuth("t") }
        assertEquals(HttpStatusCode.BadRequest to "MISSING_PARAMETER", code(unnumbered, unnumbered.bodyAsText()))
    }

    @Test
    fun `delete answers 204, 403 for someone else and 409 PART_IN_USE with the names`() = testApplication {
        setUp()
        coEvery { parts.deletePart("CU-1", "PRT-1", true) } returns Unit
        coEvery { parts.deletePart("CU-1", "PRT-2", false) } throws ForbiddenException(PartMessage.PART_DELETE_FORBIDDEN)
        coEvery { parts.deletePart("CU-1", "PRT-3", false) } throws
            ConflictException(PartMessage.PART_IN_USE, mapOf("names" to "Research", "count" to "1"))

        assertEquals(HttpStatusCode.NoContent, client.delete("/api/v1/parts/PRT-1?freezeOwn=true") { bearerAuth("t") }.status)
        val theirs = client.delete("/api/v1/parts/PRT-2") { bearerAuth("t") }
        assertEquals(HttpStatusCode.Forbidden to "PART_DELETE_FORBIDDEN", code(theirs, theirs.bodyAsText()))
        val used = client.delete("/api/v1/parts/PRT-3") { bearerAuth("t") }
        val body = used.bodyAsText()
        assertEquals(HttpStatusCode.Conflict to "PART_IN_USE", code(used, body))
        assertEquals("Research", Json.parseToJsonElement(body).jsonObject["params"]!!.jsonObject["names"]?.jsonPrimitive?.content)
    }

    @Test
    fun `a part whose instruction keeps being changed answers 409 with a message about the part, not about a draft (UA-848)`() = testApplication {
        setUp()
        coEvery { parts.deletePart("CU-1", "PRT-1", true) } throws ConflictException(VersionMessage.VERSION_DRAFT_CHANGED)

        val busy = client.delete("/api/v1/parts/PRT-1?freezeOwn=true") { bearerAuth("t") }

        assertEquals(HttpStatusCode.Conflict to "PART_DELETE_BUSY", code(busy, busy.bodyAsText()))
    }

    @Test
    fun `starting a part as a draft mints its id and saves the draft, with the AI-data consent`() = testApplication {
        setUp()
        coEvery { parts.newId() } returns "PRT-new"
        coEvery { versioning.startDraft("CU-1", VersionedType.PART, "PRT-new", PartSnapshot("Tone", "").toJson()) } returns
            DraftResponse(publishedVersion = 0)

        val response = client.post("/api/v1/part/draft") {
            bearerAuth("t")
            contentType(ContentType.Application.Json)
            setBody("""{"name":"Tone"}""")
        }

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("PRT-new", Json.parseToJsonElement(response.bodyAsText()).jsonObject["id"]?.jsonPrimitive?.content)
        coVerify { versioning.startDraft("CU-1", VersionedType.PART, "PRT-new", any()) }
    }

    @Test
    fun `starting a part without the AI-data consent saves nothing`() = testApplication {
        setUp(consent = false)

        val response = client.post("/api/v1/part/draft") {
            bearerAuth("t")
            contentType(ContentType.Application.Json)
            setBody("""{"name":"Tone"}""")
        }

        assertEquals(428, response.status.value)
        coVerify(exactly = 0) { versioning.startDraft(any(), any(), any(), any()) }
    }

    @Test
    fun `a part's followers answer for a part the caller can see, and 404 otherwise`() = testApplication {
        setUp()
        coEvery { instructions.partFollowers("CU-1", "PRT-1") } returns
            PartFollowersResponse(listOf(PartFollowerEntry("INS-1", "Research", "pinned", 2)), hidden = 3, failed = emptyList())
        coEvery { instructions.partFollowers("CU-1", "PRT-2") } returns null

        val seen = client.get("/api/v1/parts/PRT-1/followers") { bearerAuth("t") }
        assertEquals(HttpStatusCode.OK, seen.status)
        val body = Json.parseToJsonElement(seen.bodyAsText()).jsonObject
        assertEquals("3", body["hidden"]?.jsonPrimitive?.content)
        val missing = client.get("/api/v1/parts/PRT-2/followers") { bearerAuth("t") }
        assertEquals(HttpStatusCode.NotFound to "PART_NOT_FOUND", code(missing, missing.bodyAsText()))
    }

    @Test
    fun `sharing answers success, 422 on the content rules, 403 on a block or a viewer, 404 on a part the caller can't see`() = testApplication {
        setUp()
        coEvery { parts.sharePart("PRT-1", "CU-2", "CU-1", ShareRole.EDIT) } returns Unit
        coEvery { parts.sharePart("PRT-2", any(), "CU-1", any()) } throws ContentBlockedException(ModerationMessage.CONTENT_BLOCKED)
        coEvery { parts.sharePart("PRT-3", any(), "CU-1", any()) } throws UserBlockedException()
        coEvery { parts.sharePart("PRT-4", any(), "CU-1", any()) } throws ForbiddenException(PartMessage.PART_SHARE_FORBIDDEN)
        coEvery { parts.sharePart("PRT-5", any(), "CU-1", any()) } throws NotFoundException(PartMessage.PART_NOT_FOUND, mapOf("name" to "PRT-5"))

        suspend fun share(id: String, role: String = "EDIT") = client.post("/api/v1/parts/share") {
            bearerAuth("t")
            contentType(ContentType.Application.Json)
            setBody("""{"partId":"$id","targetCustomerId":"CU-2","role":"$role"}""")
        }.let { it.status to (Json.parseToJsonElement(it.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content) }

        assertEquals(HttpStatusCode.OK to null, share("PRT-1"))
        assertEquals(HttpStatusCode.UnprocessableEntity to "CONTENT_BLOCKED", share("PRT-2"))
        assertEquals(HttpStatusCode.Forbidden to "BLOCKED", share("PRT-3"))
        assertEquals(HttpStatusCode.Forbidden to "PART_SHARE_FORBIDDEN", share("PRT-4"))
        assertEquals(HttpStatusCode.NotFound to "PART_NOT_FOUND", share("PRT-5"))
    }

    @Test
    fun `parts too many or too large to list together are 413 with their code`() = testApplication {
        setUp()
        coEvery { parts.listParts(any(), any(), any(), any()) } throws ListRefusedException(PartMessage.PARTS_TOO_LARGE)
        coEvery { parts.searchParts(any(), any(), any(), any()) } throws ListRefusedException(PartMessage.PARTS_TOO_LARGE)

        for (path in listOf("parts", "parts/search?q=a")) {
            val response = client.get("/api/v1/$path") { bearerAuth("t") }
            assertEquals(HttpStatusCode.PayloadTooLarge to "PARTS_TOO_LARGE", code(response, response.bodyAsText()), path)
        }
    }

    @Test
    fun `unsharing needs both ids, and the shared users list is the owner's or an editor's`() = testApplication {
        setUp()
        coEvery { parts.unsharePart("PRT-1", "PUBLIC", "CU-1") } returns Unit
        coEvery { parts.getSharedUsers("CU-1", "PRT-1") } returns listOf(
            com.genflowly.models.CustomerProfile(customerId = "CU-2", sub = "", client = "", username = "sam", role = ShareRole.VIEW)
        )
        coEvery { parts.getSharedUsers("CU-1", "PRT-2") } throws ForbiddenException(PartMessage.PART_SHARE_FORBIDDEN)

        assertEquals(HttpStatusCode.OK, client.delete("/api/v1/parts/share?partId=PRT-1&targetCustomerId=PUBLIC") { bearerAuth("t") }.status)
        val missing = client.delete("/api/v1/parts/share?partId=PRT-1") { bearerAuth("t") }
        assertEquals(HttpStatusCode.BadRequest to "MISSING_PARAMETER", code(missing, missing.bodyAsText()))
        val users = client.get("/api/v1/parts/shared?partId=PRT-1") { bearerAuth("t") }
        assertEquals(HttpStatusCode.OK, users.status)
        assertEquals("sam", Json.parseToJsonElement(users.bodyAsText()).jsonArray.single().jsonObject["username"]?.jsonPrimitive?.content)
        val forbidden = client.get("/api/v1/parts/shared?partId=PRT-2") { bearerAuth("t") }
        assertEquals(HttpStatusCode.Forbidden to "PART_SHARE_FORBIDDEN", code(forbidden, forbidden.bodyAsText()))
        coVerify { parts.unsharePart("PRT-1", "PUBLIC", "CU-1") }
    }
}
