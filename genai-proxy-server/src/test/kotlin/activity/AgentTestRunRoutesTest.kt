package com.genflowly.activity

import com.genflowly.Routes
import com.genflowly.activity.agent.registerAgentTestRunRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.SavedTestRun
import com.genflowly.repository.AgentTestRunRepository
import com.genflowly.service.CustomerProfileService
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
import io.mockk.coVerify
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The saved-run routes answer for the caller's own runs only, and refuse what can't be an id. */
class AgentTestRunRoutesTest {

    private val runs = mockk<AgentTestRunRepository>(relaxed = true)
    private val runId = "2026-12-08T09:30:00Z#test_CU1_abc"

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerAgentTestRunRoutes(runs, mockk<CustomerProfileService>(relaxed = true)) }
    }

    private fun path(graphId: String, run: String? = null) =
        Routes.AGENT_TEST_RUNS.replace("{graphId}", graphId) + (run?.let { "/" + java.net.URLEncoder.encode(it, "UTF-8") } ?: "")

    @Test
    fun `the caller's runs of an agent list, and one deletes`() = testApplication {
        setUp()
        coEvery { runs.list("CU1", "GRP1") } returns listOf(
            SavedTestRun(runId, "GRP1", "Q?", 3, false, "OPENAI", "gpt-5.4-nano", "2026-12-08T09:30:00Z", 1200, "done"),
        )
        coEvery { runs.delete("CU1", "GRP1", runId) } returns true

        val list = client.get(path("GRP1")) { bearerAuth("CU1") }
        val deleted = client.delete(path("GRP1", runId)) { bearerAuth("CU1") }

        assertEquals(HttpStatusCode.OK, list.status)
        assertTrue(list.bodyAsText().contains("\"question\":\"Q?\""))
        assertEquals(HttpStatusCode.NoContent, deleted.status)
    }

    @Test
    fun `an id that can't be a run is not found, and the store isn't asked`() = testApplication {
        setUp()

        val response = client.delete(path("GRP1", "x#../../CU2/secret")) { bearerAuth("CU1") }

        assertEquals(HttpStatusCode.NotFound, response.status)
        coVerify(exactly = 0) { runs.delete(any(), any(), any()) }
    }
}
