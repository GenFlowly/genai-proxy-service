package com.genflowly.activity

import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.messages.CodingMessage
import com.genflowly.messages.NotFoundException
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.models.api.McpServerRef
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.service.CodingPreferenceService
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The job start call with the servers ticked in the Mac app's run dialog (UA-137): checked as
 * the account's, kept on the job for this run (so the MCP bridge allows them), and answered as
 * the job carries them.
 */
class RunDialogServersRoutesTest {

    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val jobId = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"
    private val start = "/api/v1/desktop/runners/$runner/jobs/$jobId/start"
    private val codingJobs = mockk<CodingJobsClient>()
    private val preferences = mockk<CodingPreferenceService>()
    private val audit = mockk<CodingAuditRepository>(relaxed = true)
    private val deepwiki = buildJsonObject { put("kind", "connector"); put("id", "deepwiki"); put("name", "mcp.deepwiki.com") }

    private fun fixture(name: String): String =
        javaClass.getResourceAsStream("/runner-api/$name")!!.bufferedReader().readText()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        coEvery { codingJobs.job("CU-A", runner, jobId) } returns CodingReply(200, fixture("job.response.json"))
        coEvery { codingJobs.start("CU-A", runner, jobId) } returns CodingReply(204, "")
        routing { registerDesktopRunnerRoutes(codingJobs, mockk<CustomerProfileService>(relaxed = true), audit, preferences) }
    }

    private fun body(servers: String) = JsonObject(Json.parseToJsonElement(fixture("start.request.json")).jsonObject +
        ("mcpServers" to Json.parseToJsonElement(servers))).toString()

    private suspend fun ApplicationTestBuilder.startWith(servers: String): HttpResponse =
        client.post(start) { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(body(servers)) }

    @Test
    fun `the ticked servers are checked, kept on the job, and answered as the job carries them`() = testApplication {
        setUp()
        coEvery { preferences.jobServers("CU-A", listOf(McpServerRef("connector", "deepwiki"))) } returns listOf(deepwiki)
        coEvery { codingJobs.allowServers("CU-A", runner, jobId, listOf(deepwiki)) } returns CodingReply(200, fixture("job.response.json"))
        val response = startWith("""[{"kind":"connector","id":"deepwiki"}]""")
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(listOf(deepwiki), Json.parseToJsonElement(response.bodyAsText()).jsonObject["mcpServers"]!!.jsonArray.map { it.jsonObject })
        coVerify { audit.recordStart("CU-A", runner, jobId, any()) }
    }

    @Test
    fun `no servers ticked is the plain start, as before`() = testApplication {
        setUp()
        val response = startWith("[]")
        assertEquals(HttpStatusCode.NoContent, response.status)
        coVerify(exactly = 0) { codingJobs.allowServers(any(), any(), any(), any()) }
    }

    @Test
    fun `a server that isn't the account's is 404, and nothing is kept`() = testApplication {
        setUp()
        coEvery { preferences.jobServers("CU-A", any()) } throws NotFoundException(CodingMessage.CODING_MCP_SERVER_NOT_FOUND, mapOf("id" to "theirs"))
        val response = startWith("""[{"kind":"local","id":"theirs"}]""")
        assertEquals(HttpStatusCode.NotFound, response.status)
        assertEquals("CODING_MCP_SERVER_NOT_FOUND", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]!!.jsonPrimitive.content)
        coVerify(exactly = 0) { codingJobs.allowServers(any(), any(), any(), any()) }
    }

    @Test
    fun `a job whose servers came from a saved preference keeps them`() = testApplication {
        setUp()
        coEvery { preferences.jobServers("CU-A", any()) } returns listOf(deepwiki)
        coEvery { codingJobs.allowServers(any(), any(), any(), any()) } returns CodingReply(409, """{"detail":{"error":"servers already saved"}}""")
        val response = startWith("""[{"kind":"connector","id":"deepwiki"}]""")
        assertEquals(HttpStatusCode.Conflict, response.status)
        assertEquals("CODING_MCP_SERVERS_ALREADY_SAVED", Json.parseToJsonElement(response.bodyAsText()).jsonObject["code"]!!.jsonPrimitive.content)
    }
}
