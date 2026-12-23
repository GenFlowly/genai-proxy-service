package com.genflowly.activity

import com.auth0.jwt.JWT
import com.auth0.jwt.algorithms.Algorithm
import com.genflowly.activity.part.registerPartRoutes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.ForbiddenException
import com.genflowly.messages.PartMessage
import com.genflowly.models.PartScope
import com.genflowly.models.PartVisibility
import com.genflowly.models.ShareRole
import com.genflowly.models.VersionedType
import com.genflowly.models.api.DraftResponse
import com.genflowly.models.api.PartFollowerEntry
import com.genflowly.models.api.PartFollowersResponse
import com.genflowly.models.api.PartListResponse
import com.genflowly.models.api.PartResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import com.genflowly.service.PartService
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
        coEvery { parts.createPart("CU-1", "Citations", "Cite.", "INS-1") } returns part

        val response = create()

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("PRT-1", Json.parseToJsonElement(response.bodyAsText()).jsonObject["id"]?.jsonPrimitive?.content)
    }

    @Test
    fun `create without the AI-data consent is refused and makes nothing`() = testApplication {
        setUp(consent = false)

        assertEquals(428, create().status.value)
        coVerify(exactly = 0) { parts.createPart(any(), any(), any(), any()) }
    }

    @Test
    fun `every route needs a sign-in`() = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerPartRoutes(parts, versioning, instructions, profiles) }

        listOf("/api/v1/parts", "/api/v1/parts/PRT-1", "/api/v1/parts/PRT-1/version?version=1").forEach {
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
}
