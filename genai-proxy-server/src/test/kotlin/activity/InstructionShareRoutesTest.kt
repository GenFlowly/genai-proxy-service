package com.genflowly.activity

import com.genflowly.activity.instruction.registerCreateInstructionShareRoutes
import com.genflowly.messages.InstructionMessage
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.ShareRole
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionForbiddenException
import com.genflowly.service.InstructionService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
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
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** The instruction share routes refuse a caller who may not change the shares with a coded 403. */
class InstructionShareRoutesTest {

    private val instructions = mockk<InstructionService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val refusal = InstructionForbiddenException(InstructionMessage.INSTRUCTION_SHARE_FORBIDDEN)

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal("CU-VIEWER") } }
            bearer("apiKey") { authenticate { null } }
        }
        routing { registerCreateInstructionShareRoutes(instructions, profiles) }
    }

    private suspend fun codeOf(response: HttpResponse) =
        response.status to Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `removing someone else's share without the creator or EDIT answers 403 with the code`() = testApplication {
        setUp()
        coEvery { instructions.unshareInstruction("INS-1", "CU-OTHER", "CU-VIEWER") } throws refusal

        val response = client.delete("/api/v1/instruction/share?instructionId=INS-1&targetCustomerId=CU-OTHER") { bearerAuth("k") }

        assertEquals(HttpStatusCode.Forbidden to "INSTRUCTION_SHARE_FORBIDDEN", codeOf(response))
    }

    @Test
    fun `taking yourself off still succeeds`() = testApplication {
        setUp()
        coEvery { instructions.unshareInstruction("INS-1", "CU-VIEWER", "CU-VIEWER") } returns Unit

        val response = client.delete("/api/v1/instruction/share?instructionId=INS-1&targetCustomerId=CU-VIEWER") { bearerAuth("k") }

        assertEquals(HttpStatusCode.OK, response.status)
        coVerify { instructions.unshareInstruction("INS-1", "CU-VIEWER", "CU-VIEWER") }
    }

    @Test
    fun `sharing without the creator or EDIT answers 403 with the code`() = testApplication {
        setUp()
        coEvery { instructions.shareInstruction("INS-1", "CU-OTHER", "CU-VIEWER", ShareRole.VIEW) } throws refusal

        val response = client.post("/api/v1/instruction/share") {
            bearerAuth("k")
            contentType(ContentType.Application.Json)
            setBody("""{"instructionId":"INS-1","targetCustomerId":"CU-OTHER","role":"VIEW"}""")
        }

        assertEquals(HttpStatusCode.Forbidden to "INSTRUCTION_SHARE_FORBIDDEN", codeOf(response))
    }
}
