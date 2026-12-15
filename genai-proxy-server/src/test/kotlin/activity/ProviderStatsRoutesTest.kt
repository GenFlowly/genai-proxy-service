package com.genflowly.activity

import com.genflowly.activity.agent.registerProviderStatsRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.ProviderClaimCounts
import com.genflowly.repository.ProviderStatsRepository
import com.genflowly.repository.ProviderStatsRow
import com.genflowly.service.AgentSpecFixture
import com.genflowly.service.CustomerProfileService
import com.genflowly.service.ProviderStatsService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
import io.ktor.client.statement.HttpResponse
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
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * GET /agents/{graphId}/provider-stats over HTTP, with the real service, the
 * agent store of AgentSpecFixture and rows kept the way the table keys them
 * (account and agent, then time). The bearer token names the account.
 */
class ProviderStatsRoutesTest {

    private val f = AgentSpecFixture()
    private val stored = mutableListOf<Triple<String, String, ProviderStatsRow>>()
    private val repository = mockk<ProviderStatsRepository>().also { repo ->
        coEvery { repo.rows(any(), any(), anyNullable(), anyNullable()) } answers {
            val (customer, graph, from, to) = listOf(firstArg<String>(), secondArg<String>(), thirdArg<String?>(), arg<String?>(3))
            stored.filter { (c, g, row) ->
                val key = "${row.recordedAt}#${row.runId}#${row.counts.vendor}#${row.counts.model}"
                c == customer && g == graph && (from == null || key >= from) && (to == null || key <= to)
            }.map { it.third }
        }
    }
    private val service = ProviderStatsService(repository, f.graphService, KotlinLogging.logger("test"))

    private val agentId: String = runBlocking {
        f.specService.import("A", """
            specVersion: 1
            name: Compare
            steps:
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query}" }
            routes:
              - { from: START, to: agent }
              - { from: agent, to: END }
        """.trimIndent(), "yaml", null).agent.graphId
    }

    private fun row(customer: String, run: String, at: String, vendor: String, claims: Int) =
        stored.add(Triple(customer, agentId, ProviderStatsRow(run, at, ProviderClaimCounts(vendor, "m", claims = claims, agreed = 1))))

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerProviderStatsRoutes(service, mockk<CustomerProfileService>(relaxed = true)) }
    }

    @Test
    fun `the caller's runs add up, and the date range filters them`() = testApplication {
        setUp()
        row("A", "run_1", "2026-11-30T23:59:00Z", "openai", 3)
        row("A", "run_2", "2026-12-01T08:00:00Z", "openai", 4)
        row("A", "run_2", "2026-12-01T08:00:00Z", "xai", 2)
        row("A", "run_3", "2026-12-02T00:00:01Z", "openai", 5)
        row("B", "run_9", "2026-12-01T09:00:00Z", "openai", 100)

        val all = Json.parseToJsonElement(client.get("/api/v1/agents/$agentId/provider-stats") { bearerAuth("A") }.bodyAsText()).jsonObject
        assertEquals(3, all["runs"]!!.jsonPrimitive.int)
        assertEquals(12, all["providers"]!!.jsonArray.first { it.jsonObject["vendor"]!!.jsonPrimitive.content == "openai" }
            .jsonObject["claims"]!!.jsonPrimitive.int)

        val day = client.get("/api/v1/agents/$agentId/provider-stats?from=2026-12-01&to=2026-12-01") { bearerAuth("A") }
        assertEquals(HttpStatusCode.OK, day.status)
        val counted = Json.parseToJsonElement(day.bodyAsText()).jsonObject
        assertEquals(1, counted["runs"]!!.jsonPrimitive.int)
        assertEquals(listOf("openai" to 4, "xai" to 2), counted["providers"]!!.jsonArray.map {
            it.jsonObject["vendor"]!!.jsonPrimitive.content to it.jsonObject["claims"]!!.jsonPrimitive.int
        })
    }

    @Test
    fun `another account can't read an agent it doesn't see, and dates are checked`() = testApplication {
        setUp()
        row("A", "run_1", "2026-12-01T08:00:00Z", "openai", 3)

        val foreign = client.get("/api/v1/agents/$agentId/provider-stats") { bearerAuth("B") }
        assertEquals(HttpStatusCode.NotFound, foreign.status)
        assertEquals("AGENT_GRAPH_NOT_FOUND", codeOf(foreign))
        val badDate = client.get("/api/v1/agents/$agentId/provider-stats?from=yesterday") { bearerAuth("A") }
        assertEquals(HttpStatusCode.BadRequest, badDate.status)
        assertEquals("STATS_DATE_INVALID", codeOf(badDate))
        val body = Json.parseToJsonElement(badDate.bodyAsText()).jsonObject
        assertEquals("Dates are YYYY-MM-DD (UTC); got 'yesterday'.", body["error"]!!.jsonPrimitive.content)
        assertEquals("yesterday", body["params"]!!.jsonObject["value"]!!.jsonPrimitive.content)
        val reversed = client.get("/api/v1/agents/$agentId/provider-stats?from=2026-12-02&to=2026-12-01") { bearerAuth("A") }
        assertEquals(HttpStatusCode.BadRequest, reversed.status)
        assertEquals("STATS_FROM_AFTER_TO", codeOf(reversed))
    }

    private suspend fun codeOf(response: HttpResponse): String =
        Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]!!.jsonPrimitive.content
}
