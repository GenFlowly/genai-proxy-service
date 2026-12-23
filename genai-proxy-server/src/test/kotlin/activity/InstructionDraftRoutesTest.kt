package com.genflowly.activity

import com.genflowly.activity.instruction.registerCreateInstructionRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionedType
import com.genflowly.models.api.DraftResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import com.genflowly.service.InstructionSnapshot
import com.genflowly.service.VersioningService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import io.mockk.slot
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** POST /instruction/draft: a new instruction starts as its author's draft, with no version and no persona call. */
class InstructionDraftRoutesTest {

    private val instructions = mockk<InstructionService>()
    private val versioning = mockk<VersioningService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    @Test
    fun `starting an instruction mints its id and saves the draft, and nothing else`() = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing { registerCreateInstructionRoutes(instructions, profiles, versioning) }
        coEvery { instructions.newId() } returns "INS-new"
        val snapshot = slot<JsonElement>()
        coEvery { versioning.startDraft("CU-1", VersionedType.INSTRUCTION, "INS-new", capture(snapshot)) } returns DraftResponse(publishedVersion = 0)

        val response = client.post("/api/v1/instruction/draft") {
            bearerAuth("key")
            contentType(ContentType.Application.Json)
            setBody("""{"name":"Analyst","blocks":[{"type":"text","text":"One line."}]}""")
        }

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals("INS-new", Json.parseToJsonElement(response.bodyAsText()).jsonObject["id"]?.jsonPrimitive?.content)
        assertEquals(listOf(TextBlock("One line.")), InstructionSnapshot.from(snapshot.captured).blocks)
        coVerify(exactly = 0) { instructions.createInstructionWithGeneratedPersona(any(), any(), any(), any(), any(), any()) }
    }
}
