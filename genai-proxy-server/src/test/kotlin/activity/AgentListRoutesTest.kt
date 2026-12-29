package com.genflowly.activity

import com.genflowly.activity.agent.registerAgentSpecRoutes
import com.genflowly.activity.agent.registerDeleteAgentRoutes
import com.genflowly.activity.agent.registerGetCustomerAgentsRoutes
import com.genflowly.config.ConversationReads
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.NotFoundException
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.GetCustomerAgentsResponse
import com.genflowly.service.AgentSpecService
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.GraphService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpStatusCode
import io.ktor.serialization.kotlinx.json.json
import io.ktor.server.auth.Authentication
import io.ktor.server.auth.bearer
import io.ktor.server.plugins.contentnegotiation.ContentNegotiation
import io.ktor.server.routing.routing
import io.ktor.server.testing.ApplicationTestBuilder
import io.ktor.server.testing.testApplication
import io.mockk.coEvery
import io.mockk.every
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/** GET /agents and an agent's export hold what they read until it is answered, and say so when it is too much. */
class AgentListRoutesTest {
    private val reads = ConversationReads()
    private val agents = mockk<GraphService>()
    private val specs = mockk<AgentSpecService>()
    private val held = mutableListOf<Long>()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) { listOf("auth0", "apiKey").forEach { bearer(it) { authenticate { token -> ApiKeyPrincipal(token.token) } } } }
        routing {
            registerGetCustomerAgentsRoutes(agents, mockk<CustomerProfileService>(relaxed = true), reads)
            registerDeleteAgentRoutes(agents, mockk<CustomerProfileService>(relaxed = true))
            registerAgentSpecRoutes(specs, mockk<CustomerProfileService>(relaxed = true), reads)
        }
    }

    private fun code(body: String) = Json.parseToJsonElement(body).jsonObject["code"]?.jsonPrimitive?.content

    @Test
    fun `both run under the caller's lease and give it back`() = testApplication {
        setUp()
        coEvery { agents.getCustomerAgents("CU-1") } coAnswers { reads.current()?.add(1_000); held += reads.inUse; GetCustomerAgentsResponse(emptyList()) }
        coEvery { specs.export("CU-1", "GRP-1") } coAnswers { reads.current()?.add(2_000); JsonObject(emptyMap()) }
        every { specs.render(any(), any()) } answers { held += reads.inUse; "{}" }

        assertEquals(HttpStatusCode.OK, client.get("/api/v1/agents") { bearerAuth("CU-1") }.status)
        assertEquals(HttpStatusCode.OK, client.get("/api/v1/agents/GRP-1/export?format=json") { bearerAuth("CU-1") }.status)

        assertEquals(listOf(1_000L, 2_000L), held)
        assertEquals(0, reads.inUse)
    }

    @Test
    fun `too much of either is 413 with its code`() = testApplication {
        setUp()
        coEvery { agents.getCustomerAgents(any()) } throws ListRefusedException(AgentMessage.AGENTS_TOO_LARGE)
        coEvery { specs.export(any(), any()) } throws ListRefusedException(AgentMessage.AGENT_EXPORT_TOO_LARGE)

        val list = client.get("/api/v1/agents") { bearerAuth("CU-1") }
        assertEquals(HttpStatusCode.PayloadTooLarge to "AGENTS_TOO_LARGE", list.status to code(list.bodyAsText()))
        val export = client.get("/api/v1/agents/GRP-1/export") { bearerAuth("CU-1") }
        assertEquals(HttpStatusCode.PayloadTooLarge to "AGENT_EXPORT_TOO_LARGE", export.status to code(export.bodyAsText()))
    }

    @Test
    fun `a deletion that failed never says there is no such agent`() = testApplication {
        setUp()
        coEvery { agents.deleteAgent("CU-1", "GRP-none") } throws NotFoundException(AgentMessage.AGENT_GRAPH_NOT_FOUND, mapOf("graphId" to "GRP-none"))
        coEvery { agents.deleteAgent("CU-1", "GRP-busy") } throws IllegalStateException("contended")

        assertEquals(HttpStatusCode.NotFound, client.delete("/api/v1/agents/GRP-none") { bearerAuth("CU-1") }.status)
        assertEquals(HttpStatusCode.InternalServerError, client.delete("/api/v1/agents/GRP-busy") { bearerAuth("CU-1") }.status)
    }
}
