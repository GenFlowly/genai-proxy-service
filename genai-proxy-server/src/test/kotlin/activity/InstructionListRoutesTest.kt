package com.genflowly.activity

import com.genflowly.activity.instruction.registerGetCustomerInstructionListRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.GetCustomerInstructionListResponse
import com.genflowly.models.api.InstructionResponse
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.InstructionService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.http.HttpStatusCode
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
import kotlin.test.Test
import kotlin.test.assertEquals

/** GET /instructions answers latest only unless all=true; GET /instructions/templates needs a sign-in. */
class InstructionListRoutesTest {

    private val instructions = mockk<InstructionService>()
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val one = GetCustomerInstructionListResponse(listOf(InstructionResponse(id = "INS-1", version = 2, name = "A", instruction = "a")))

    private fun ApplicationTestBuilder.setUp(signedIn: Boolean = true) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { null } }
            bearer("apiKey") { authenticate { if (signedIn) ApiKeyPrincipal("CU-1") else null } }
        }
        routing { registerGetCustomerInstructionListRoutes(instructions, profiles) }
        coEvery { instructions.listInstructions(any()) } returns one
        coEvery { instructions.getCustomerInstructions(any()) } returns one
        coEvery { instructions.templates(any()) } returns one
    }

    @Test
    fun `the list is latest only, and every version behind all=true`() = testApplication {
        setUp()

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/instructions") { bearerAuth("k") }.status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/instructions?all=true") { bearerAuth("k") }.status)

        coVerify(exactly = 1) { instructions.listInstructions("CU-1") }
        coVerify(exactly = 1) { instructions.getCustomerInstructions("CU-1") }
    }

    @Test
    fun `the templates need a sign-in`() = testApplication {
        setUp(signedIn = false)

        assertEquals(HttpStatusCode.Unauthorized, client.get("/api/v1/instructions/templates").status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/instructions").status)
        coVerify { instructions.listInstructions("PUBLIC") }
    }

    @Test
    fun `the templates answer the caller's`() = testApplication {
        setUp()

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/instructions/templates") { bearerAuth("k") }.status)
        coVerify { instructions.templates("CU-1") }
    }
}
