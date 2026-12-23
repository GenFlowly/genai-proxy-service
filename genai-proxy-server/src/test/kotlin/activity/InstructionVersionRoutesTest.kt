package com.genflowly.activity

import com.genflowly.activity.instruction.registerGetInstructionVersionRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.InstructionPartResponse
import com.genflowly.models.api.InstructionResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.application.install
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** GET /instruction/version: a past version's part boxes say whether each part is hidden from the reader or gone. */
class InstructionVersionRoutesTest {

    private val instructions = mockk<InstructionService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)

    @Test
    fun `a version's boxes carry unavailable, deleted and, for a hidden part, its creator's name`() = testApplication {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing { registerGetInstructionVersionRoutes(instructions, profiles) }
        coEvery { instructions.getInstructionVersion("CU-1", "INS-1", 2, true) } returns InstructionResponse(
            id = "INS-1", version = 2, name = "Analyst", instruction = "Hi.",
            parts = listOf(
                InstructionPartResponse(partId = "PRT-hidden", name = "Tone", creatorName = "sam", unavailable = true, text = "Be kind."),
                InstructionPartResponse(partId = "PRT-gone", name = "Citations", unavailable = true, deleted = true, text = "Cite."),
            ),
        )

        val response = client.get("/api/v1/instruction/version?instructionId=INS-1&version=2") { bearerAuth("key") }

        assertEquals(HttpStatusCode.OK, response.status)
        val (hidden, gone) = Json.parseToJsonElement(response.bodyAsText()).jsonObject["parts"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf(true, false, true, true), listOf(hidden, hidden, gone, gone).zip(listOf("unavailable", "deleted", "unavailable", "deleted")).map { (box, key) -> box[key]!!.jsonPrimitive.boolean })
        assertEquals("sam", hidden["creatorName"]!!.jsonPrimitive.content)
        assertEquals(JsonNull, gone["creatorName"])
        assertEquals(listOf("Tone", "Citations"), listOf(hidden, gone).map { it["name"]!!.jsonPrimitive.content })
    }
}
