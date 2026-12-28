package com.genflowly.activity

import com.genflowly.activity.admin.AdminGuard
import com.genflowly.activity.agent.registerCustomerRequestAgentRoutes
import com.genflowly.activity.agent.registerDeleteAgentRoutes
import com.genflowly.activity.agent.registerForkAgentRoutes
import com.genflowly.activity.agent.registerGetAgentRoutes
import com.genflowly.activity.agent.registerUpdateAgentRoutes
import com.genflowly.activity.instruction.registerCreateInstructionRoutes
import com.genflowly.activity.instruction.registerDeleteInstructionRoutes
import com.genflowly.activity.instruction.registerGetInstructionSharedUsersRoutes
import com.genflowly.config.AppConfig
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.Instruction
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.repository.InstructionRepository
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.ContentFilter
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.CustomerRequestAgentMapService
import com.genflowly.service.InstructionService
import com.genflowly.service.SharedUsersResolver
import com.genflowly.service.answersFrom
import com.genflowly.service.answersRoles
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/** Every route that takes the id of an agent or an instruction answers CU-2's as one that doesn't exist (UA-813). */
class ForeignItemRoutesTest {

    private val agents = AgentSpecFixture()
    private val theirAgent = runBlocking {
        agents.graphService.createGraphAgent("CU-2", CreateGraphAgentRequest(
            name = "Their agent", maxIterations = 5, entryPoint = "a", edges = """{"edges":[{"from":"a","to":"__end__"}]}""",
            nodes = listOf(NewAgentNode("a", "GENERATION", "Answer", """{"output_key":"generated_response"}""")),
        )).graphId
    }
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true).also {
        it.answersFrom { listOf(Instruction(id = "INS-THEIRS", creator = "CU-2", name = "Their plan", instructions = "secret", version = 1)) }
    }
    private val instructions = InstructionService(
        instructionRepo, mockk(relaxed = true), mockk(relaxed = true), mockk<SharedUsersResolver>(relaxed = true).also { it.answersRoles { emptyList() } },
        mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true), mockk(relaxed = true),
        mockk(relaxed = true), mockk(relaxed = true), ContentFilter(emptyList()),
    )
    private val profiles = mockk<CustomerProfileService>(relaxed = true)
    private val appConfig = AppConfig(
        awsRegion = "us-east-1", retrievalServerUrl = "", encodingServerUrl = null, kmsKeyId = "",
        attachmentsBucket = "", adminEmails = emptySet(), adminCustomerIds = emptySet(),
        auth0Domain = null, auth0Audience = null, reactAppAuth0ClientIds = emptySet(),
        adminPanelAuth0ClientIds = emptySet(), adminEmailDomain = "", environment = "development",
    )

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal("CU-1") } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal("CU-1") } }
        }
        routing {
            registerGetAgentRoutes(agents.graphService, profiles)
            registerUpdateAgentRoutes(agents.graphService, profiles, AdminGuard(profiles, appConfig))
            registerForkAgentRoutes(agents.graphService, profiles)
            registerDeleteAgentRoutes(agents.graphService, profiles)
            registerCustomerRequestAgentRoutes(
                CustomerRequestAgentMapService(mockk(relaxed = true), agents.graphRepo, mockk(relaxed = true), mockk(relaxed = true)), profiles,
            )
            registerCreateInstructionRoutes(instructions, profiles, mockk())
            registerGetInstructionSharedUsersRoutes(instructions, profiles)
            registerDeleteInstructionRoutes(instructions, profiles)
        }
    }

    /** The status and body of each call made with [id], the id itself and any new one taken out. */
    private suspend fun ApplicationTestBuilder.answers(calls: List<Triple<HttpMethod, String, String?>>, id: String) = calls.map { (verb, path, body) ->
        val response = client.request("/api/v1" + path.replace("{id}", id)) {
            method = verb
            bearerAuth("t")
            body?.let {
                contentType(ContentType.Application.Json)
                setBody(it.replace("{id}", id))
            }
        }
        Triple("${verb.value} $path", response.status, response.bodyAsText().replace(id, "ID").replace(Regex("INS-[0-9a-f-]{36}"), "NEW").replace(Regex("\"createdAt\":\"[^\"]*\""), ""))
    }

    @Test
    fun `an agent of another customer`() = testApplication {
        setUp()
        val calls = listOf(
            Triple(HttpMethod.Get, "/agents/{id}", null),
            Triple(HttpMethod.Put, "/agents/{id}", """{"name":"Mine"}"""),
            Triple(HttpMethod.Post, "/agents/{id}/fork", null),
            Triple(HttpMethod.Delete, "/agents/{id}", null),
            Triple(HttpMethod.Put, "/request-agents/CONVERSATION_TITLE", """{"graphId":"{id}"}"""),
        )

        val theirs = answers(calls, theirAgent)

        assertEquals(answers(calls, "GRP-NOWHERE"), theirs)
        assertEquals(List(4) { HttpStatusCode.NotFound } + HttpStatusCode.BadRequest, theirs.map { it.second })
        assertEquals("Their agent", agents.graphService.getAgent("CU-2", theirAgent).name)
    }

    @Test
    fun `an instruction of another customer`() = testApplication {
        setUp()
        val calls = listOf(
            Triple(HttpMethod.Get, "/instruction/shared?instructionId={id}", null),
            Triple(HttpMethod.Delete, "/instruction/{id}", null),
            Triple(HttpMethod.Post, "/instruction", """{"instruction":"Be brief.","existingInstructionId":"{id}"}"""),
        )

        val theirs = answers(calls, "INS-THEIRS")

        assertEquals(answers(calls, "INS-NOWHERE"), theirs)
        assertEquals(List(3) { HttpStatusCode.OK }, theirs.map { it.second })
        assertFalse(theirs.any { "Their" in it.third || "secret" in it.third }, theirs.toString())
        coVerify(exactly = 0) { instructionRepo.deleteInstruction(any()) }
    }
}
