package com.genflowly.activity

import com.genflowly.activity.instruction.registerCreateInstructionRoutes
import com.genflowly.messages.ConflictException
import com.genflowly.messages.InstructionMessage
import com.genflowly.messages.InvalidInputException
import com.genflowly.messages.PartMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Instruction
import com.genflowly.models.PartBlock
import com.genflowly.models.ShareRole
import com.genflowly.models.TextBlock
import com.genflowly.models.VersionedType
import com.genflowly.models.api.InstructionResponse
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
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import io.mockk.slot
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * POST /instruction on an existing instruction: blocks go through to the
 * commit, a text-only save of one with parts is a 409, and a block naming a
 * part the author can't see is a 400 naming the part by name and id.
 */
class InstructionBlocksRoutesTest {

    private val instructions = mockk<InstructionService>()
    private val versioning = mockk<VersioningService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing { registerCreateInstructionRoutes(instructions, profiles, versioning) }
        coEvery { instructions.latestFor("CU-1", "INS-1") } returns (Instruction("INS-1", "CU-1", "Analyst", "text", version = 3) to ShareRole.OWNER)
    }

    private suspend fun ApplicationTestBuilder.save(body: String) = client.post("/api/v1/instruction") {
        bearerAuth("key")
        contentType(ContentType.Application.Json)
        setBody(body)
    }

    @Test
    fun `a text-only save of an instruction with parts answers 409 INSTRUCTION_HAS_PARTS`() = testApplication {
        setUp()
        coEvery { versioning.commitSnapshot("CU-1", VersionedType.INSTRUCTION, "INS-1", any(), any(), any(), any(), any()) } throws
            ConflictException(InstructionMessage.INSTRUCTION_HAS_PARTS)

        val response = save("""{"instruction":"flattened","existingInstructionId":"INS-1"}""")

        assertEquals(HttpStatusCode.Conflict, response.status)
        assertEquals("INSTRUCTION_HAS_PARTS", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content)
    }

    @Test
    fun `a save with blocks commits them and answers the version with its part boxes`() = testApplication {
        setUp()
        val snapshot = slot<JsonElement>()
        coEvery { versioning.commitSnapshot("CU-1", VersionedType.INSTRUCTION, "INS-1", capture(snapshot), any(), any(), any(), any()) } returns 4
        coEvery { instructions.getInstructionVersion("CU-1", "INS-1", 4, true) } returns
            InstructionResponse(id = "INS-1", version = 4, name = "Analyst", instruction = "Hi.\n\nCite.")

        val response = save(
            """{"instructionName":"Analyst","existingInstructionId":"INS-1","blocks":""" +
                """[{"type":"text","text":"Hi."},{"type":"part","partId":"PRT-1","version":null}]}"""
        )

        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(listOf(TextBlock("Hi."), PartBlock("PRT-1", null)), InstructionSnapshot.from(snapshot.captured).blocks)
    }

    @Test
    fun `a block naming a part the author can't see answers 400 PART_NOT_FOUND with the part's name and id`() = testApplication {
        setUp()
        coEvery { versioning.commitSnapshot("CU-1", VersionedType.INSTRUCTION, "INS-1", any(), any(), any(), any(), any()) } throws
            InvalidInputException(PartMessage.PART_NOT_FOUND, mapOf("name" to "Tone", "partId" to "PRT-1"))

        val response = save(
            """{"instructionName":"Analyst","existingInstructionId":"INS-1","blocks":[{"type":"part","partId":"PRT-1","version":null}]}"""
        )

        assertEquals(HttpStatusCode.BadRequest, response.status)
        val body = Json.parseToJsonElement(response.bodyAsText()).jsonObject
        assertEquals("PART_NOT_FOUND", body["code"]?.jsonPrimitive?.content)
        assertEquals(mapOf("name" to "Tone", "partId" to "PRT-1"), body["params"]?.jsonObject?.mapValues { it.value.jsonPrimitive.content })
    }
}
