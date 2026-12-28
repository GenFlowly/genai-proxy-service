package com.genflowly.activity

import com.genflowly.activity.desktop.MAX_MCP_CALLS_PER_JOB
import com.genflowly.activity.desktop.MAX_MCP_RESULT_CHARS
import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.CodingJobRecord
import com.genflowly.service.CustomerProfileService
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.get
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
import io.mockk.coVerifyOrder
import io.mockk.mockk
import io.mockk.slot
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The MCP bridge's runner routes (McpBridgeActivity) over a mocked retrieval server and audit
 * record: the checks, the limits, what the runner gets back, and that every call is kept.
 * Bodies match the runner API contract fixtures, which the Mac app's fake server serves too.
 */
class McpBridgeRoutesTest {

    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val jobId = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"
    private val base = "/api/v1/desktop/runners/$runner/jobs/$jobId/mcp"
    private val url = "https://api.githubcopilot.com/mcp/"
    private val key = "ghp_STORED_KEY_1234567890"
    private val codingJobs = mockk<CodingJobsClient>()
    private val audit = mockk<CodingAuditRepository>(relaxed = true)
    private val kept = mutableListOf<Pair<Int, JsonObject>>()
    private var calls = 0

    private fun fixture(name: String): String =
        javaClass.getResourceAsStream("/runner-api/$name")!!.bufferedReader().readText()

    private val githubAndLinear = """[{"kind":"connector","id":"mcp-github","name":"GitHub"},{"kind":"connector","id":"mcp-linear","name":"Linear"},
        {"kind":"local","id":"lms_1","name":"Browser","command":"npx","args":[],"secretNames":[]}]"""

    /** The contract's job, running, allowed to use GitHub and Linear (and a local server). */
    private fun job(status: String = "running", lastSeq: Int = 4, servers: String = githubAndLinear): String {
        val job = Json.parseToJsonElement(fixture("job.response.json")).jsonObject
        val preferences = JsonObject(job["preferences"]!!.jsonObject + ("mcpServers" to Json.parseToJsonElement(servers)))
        return JsonObject(job + mapOf("status" to JsonPrimitive(status), "lastSeq" to JsonPrimitive(lastSeq), "preferences" to preferences)).toString()
    }

    /** What the retrieval server answers for a call: the result, the run event, and whatever else it sends. */
    private fun answered(content: String, status: String = "used", extra: Map<String, String> = emptyMap()) = buildJsonObject {
        put("content", content)
        put("isError", false)
        put("chars", content.length)
        put("durationMs", 412)
        put("event", buildJsonObject { put("seq", 4.001); put("type", "tool"); put("tool", "mcp__GitHub__search_code"); put("status", status) })
        extra.forEach { (k, v) -> put(k, v) }
    }.toString()

    private fun ApplicationTestBuilder.setUp(jobReply: CodingReply = CodingReply(200, job())) {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        coEvery { codingJobs.job(any(), any(), any()) } returns CodingReply(404, """{"detail":{"error":"job not found"}}""")
        coEvery { codingJobs.job("CU-A", runner, jobId) } returns jobReply
        coEvery { audit.reserveMcpCall("CU-A", jobId, MAX_MCP_CALLS_PER_JOB) } answers { if (calls < MAX_MCP_CALLS_PER_JOB) ++calls else null }
        val record = slot<JsonObject>()
        val number = slot<Int>()
        coEvery { audit.putMcpCall("CU-A", jobId, capture(number), capture(record)) } answers { kept.add(number.captured to record.captured) }
        routing { registerDesktopRunnerRoutes(codingJobs, mockk<CustomerProfileService>(relaxed = true), audit) }
    }

    private suspend fun ApplicationTestBuilder.callTool(body: String = fixture("mcp-call.request.json"), customer: String = "CU-A"): HttpResponse =
        client.post("$base/call") { bearerAuth(customer); contentType(ContentType.Application.Json); setBody(body) }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private fun JsonObject.text(key: String) = this[key]?.jsonPrimitive?.content

    @Test
    fun `the tools are the allowed connectors', with their names, as the contract has them`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpTools("CU-A", listOf("mcp-github", "mcp-linear")) } returns CodingReply(200, """
            {"tools":[{"connector":"mcp-github","name":"search_code","description":"Search code across GitHub repositories.",
                       "inputSchema":{"type":"object","properties":{"q":{"type":"string"}}}}],
             "unavailable":[{"connector":"mcp-linear","code":"CODING_MCP_CONNECTOR_NOT_ACTIVE"}]}""")
        val response = client.get("$base/tools") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(Json.parseToJsonElement(fixture("mcp-tools.response.json")), response.json())
    }

    @Test
    fun `a job that allows no connector lists none, without asking the retrieval server`() = testApplication {
        setUp(CodingReply(200, job(servers = """[{"kind":"local","id":"lms_1","name":"Browser","command":"npx"}]""")))
        assertEquals("""{"tools":[],"unavailable":[]}""", client.get("$base/tools") { bearerAuth("CU-A") }.bodyAsText())
        coVerify(exactly = 0) { codingJobs.mcpTools(any(), any()) }
    }

    @Test
    fun `a call is counted and kept before it's made, then kept with how it went, and answers the contract`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(200, answered("3 results in src/agentPath.ts"))
        val response = callTool()
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(Json.parseToJsonElement(fixture("mcp-call.response.json")), response.json())
        coVerifyOrder {
            audit.reserveMcpCall("CU-A", jobId, MAX_MCP_CALLS_PER_JOB)
            audit.putMcpCall("CU-A", jobId, 1, match { it.text("status") == "calling" })
            codingJobs.mcpCall("CU-A", runner, jobId, match {
                it.text("connector") == "mcp-github" && it.text("server") == "GitHub" && it.text("tool") == "search_code" &&
                    it.text("seq") == "4.001" && it["refused_code"] == null && it["arguments"]?.jsonObject?.get("q")?.jsonPrimitive?.content == "agentPath"
            })
            audit.putMcpCall("CU-A", jobId, 1, any())
        }
        val (number, record) = kept.last()
        assertEquals(1, number)
        assertEquals(
            mapOf("status" to "used", "server" to "GitHub", "tool" to "search_code", "arguments" to """{"q":"agentPath"}""",
                "excerpt" to "3 results in src/agentPath.ts", "durationMs" to "412"),
            listOf("status", "server", "tool", "arguments", "excerpt", "durationMs").associateWith { record.text(it) },
        )
    }

    @Test
    fun `every call writes one event to the audit record and one into the run`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(200, answered("ok"))
        repeat(3) { callTool() }
        coVerify(exactly = 3) { codingJobs.mcpCall("CU-A", runner, jobId, any()) }
        assertEquals(listOf(1, 2, 3), kept.filter { it.second.text("status") == "used" }.map { it.first })
        assertEquals(listOf("4.001", "4.002", "4.003"), kept.filter { it.second.text("status") == "used" }.map { it.second.text("seq") })
    }

    @Test
    fun `the response never carries the connector's key or URL, whatever the retrieval server sends`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns
            CodingReply(200, answered("ok", extra = mapOf("url" to url, "authorization" to "Bearer $key")))
        coEvery { codingJobs.mcpTools(any(), any()) } returns CodingReply(200, """{"tools":[],"unavailable":[]}""")
        val bodies = listOf(callTool().bodyAsText(), client.get("$base/tools") { bearerAuth("CU-A") }.bodyAsText())
        for (body in bodies) {
            assertFalse(key in body, body)
            assertFalse("githubcopilot" in body, body)
        }
    }

    @Test
    fun `a connector the job may not use is refused, and the refusal is kept and shown`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(200, """
            {"code":"CODING_MCP_CONNECTOR_NOT_ALLOWED","params":{"connector":"mcp-slack","tool":"post"},"durationMs":0,
             "event":{"seq":4.001,"type":"tool","tool":"mcp__mcp-slack__post","status":"refused"}}""")
        val response = callTool("""{"connector":"mcp-slack","tool":"post","arguments":{}}""")
        assertEquals(HttpStatusCode.Forbidden, response.status)
        assertEquals("CODING_MCP_CONNECTOR_NOT_ALLOWED", response.json().text("code"))
        coVerify { codingJobs.mcpCall("CU-A", runner, jobId, match { it.text("refused_code") == "CODING_MCP_CONNECTOR_NOT_ALLOWED" }) }
        assertEquals(listOf("refused", "refused"), kept.map { it.second.text("status") })
    }

    @Test
    fun `a local server isn't a connector the bridge calls`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall(any(), any(), any(), any()) } returns CodingReply(200, """{"code":"CODING_MCP_CONNECTOR_NOT_ALLOWED","durationMs":0}""")
        assertEquals(HttpStatusCode.Forbidden, callTool("""{"connector":"lms_1","tool":"browser_navigate"}""").status)
    }

    @Test
    fun `a job that isn't running, another account's job and another runner's job are refused, and nothing is counted or called`() = testApplication {
        setUp(CodingReply(200, job(status = "finished")))
        val ended = callTool()
        assertEquals(HttpStatusCode.Conflict, ended.status)
        assertEquals("DESKTOP_JOB_NOT_RUNNING", ended.json().text("code"))
        val theirs = callTool(customer = "CU-B")
        assertEquals(HttpStatusCode.NotFound, theirs.status)
        assertEquals("DESKTOP_JOB_NOT_FOUND", theirs.json().text("code"))
        val otherRunner = client.post("/api/v1/desktop/runners/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d/jobs/$jobId/mcp/call") {
            bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("mcp-call.request.json"))
        }
        assertEquals(HttpStatusCode.NotFound, otherRunner.status)
        assertEquals(HttpStatusCode.Conflict, client.get("$base/tools") { bearerAuth("CU-A") }.status)
        coVerify(exactly = 0) { audit.reserveMcpCall(any(), any(), any()) }
        coVerify(exactly = 0) { codingJobs.mcpCall(any(), any(), any(), any()) }
        coVerify(exactly = 0) { codingJobs.mcpTools(any(), any()) }
    }

    @Test
    fun `a call of a job whose record was deleted isn't made`() = testApplication {
        setUp()
        val deleted: suspend () -> Unit = {
            val response = callTool()
            assertEquals(HttpStatusCode.NotFound, response.status)
            assertEquals("DESKTOP_JOB_NOT_FOUND", response.json().text("code"))
            coVerify(exactly = 0) { codingJobs.mcpCall(any(), any(), any(), any()) }
        }
        coEvery { audit.putMcpCall(any(), any(), any(), any()) } returns false
        deleted()
        coEvery { audit.reserveMcpCall(any(), any(), any()) } returns null
        coEvery { audit.getJob("CU-A", jobId) } returns null
        deleted()
    }

    @Test
    fun `the calls-per-job cap refuses the call after it`() = testApplication {
        setUp()
        coEvery { audit.getJob("CU-A", jobId) } returns CodingJobRecord(emptyMap())
        calls = MAX_MCP_CALLS_PER_JOB - 1
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(200, answered("ok"))
        assertEquals(HttpStatusCode.OK, callTool().status)
        val over = callTool()
        assertEquals(HttpStatusCode.TooManyRequests, over.status)
        assertEquals("CODING_MCP_CALL_LIMIT", over.json().text("code"))
        assertEquals("$MAX_MCP_CALLS_PER_JOB", over.json()["params"]?.jsonObject?.text("max"))
        coVerify(exactly = 1) { codingJobs.mcpCall(any(), any(), any(), any()) }
    }

    @Test
    fun `the result cap cuts a large result and says so`() = testApplication {
        setUp()
        val big = "x".repeat(MAX_MCP_RESULT_CHARS + 50_000)
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(200, answered(big))
        val answer = callTool().json()
        val content = answer.text("content")!!
        assertEquals("true", answer.text("truncated"))
        assertEquals("${big.length}", answer.text("chars"))
        assertTrue(content.startsWith("x".repeat(MAX_MCP_RESULT_CHARS)))
        assertTrue(content.endsWith("[Cut at $MAX_MCP_RESULT_CHARS of ${big.length} characters.]"))
        assertEquals(2_000, kept.last().second.text("excerpt")!!.length)
    }

    @Test
    fun `a call that got no answer is a coded error named after the connector, and kept as failed`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(200, """
            {"code":"CODING_MCP_TIMEOUT","params":{"connector":"mcp-github","tool":"search_code","seconds":"30"},"durationMs":30004,
             "event":{"seq":4.001,"type":"tool","tool":"mcp__GitHub__search_code","status":"failed"}}""")
        val response = callTool()
        assertEquals(HttpStatusCode.GatewayTimeout, response.status)
        val body = response.json()
        assertEquals("CODING_MCP_TIMEOUT", body.text("code"))
        assertEquals("The connector 'GitHub' didn't answer within 30 seconds.", body.text("error"))
        assertEquals(mapOf("status" to "failed", "code" to "CODING_MCP_TIMEOUT"), kept.last().second.let { mapOf("status" to it.text("status"), "code" to it.text("code")) })
    }

    @Test
    fun `a call the record can't keep isn't made`() = testApplication {
        setUp()
        coEvery { audit.putMcpCall(any(), any(), any(), any()) } throws RuntimeException("DynamoDB down")
        val response = callTool()
        assertEquals(HttpStatusCode.ServiceUnavailable, response.status)
        coVerify(exactly = 0) { codingJobs.mcpCall(any(), any(), any(), any()) }
    }

    @Test
    fun `a call without its connector or tool, or with arguments that aren't an object or are too large, is refused`() = testApplication {
        setUp()
        for (body in listOf("""{"tool":"search_code"}""", """{"connector":"mcp-github"}""", """{"connector":"mcp-github","tool":"t","arguments":[1]}""", "not json")) {
            val response = callTool(body)
            assertEquals(HttpStatusCode.BadRequest, response.status, body)
            assertEquals("CODING_MCP_CALL_INVALID", response.json().text("code"), body)
        }
        val large = callTool("""{"connector":"mcp-github","tool":"t","arguments":{"q":"${"y".repeat(100_001)}"}}""")
        assertEquals(HttpStatusCode.PayloadTooLarge, large.status)
        coVerify(exactly = 0) { audit.reserveMcpCall(any(), any(), any()) }
    }

    @Test
    fun `a job the run ended between the check and the call is answered as ended`() = testApplication {
        setUp()
        coEvery { codingJobs.mcpCall("CU-A", runner, jobId, any()) } returns CodingReply(409, """{"detail":{"error":"job not running","status":"stopped"}}""")
        val response = callTool()
        assertEquals(HttpStatusCode.Conflict, response.status)
        assertEquals("DESKTOP_JOB_NOT_RUNNING", response.json().text("code"))
    }
}
