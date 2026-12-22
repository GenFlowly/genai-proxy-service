package com.genflowly.activity

import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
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
import io.mockk.mockk
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The Mac app runner's routes over a mocked CodingJobsClient. Bodies come from the shared
 * contract fixtures (src/test/resources/runner-api), which the retrieval server's tests and the
 * Mac app's fake server read too. The bearer token names the account.
 */
class DesktopRunnerRoutesTest {

    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val job = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"
    private val codingJobs = mockk<CodingJobsClient>()

    private fun fixture(name: String): String =
        javaClass.getResourceAsStream("/runner-api/$name")!!.bufferedReader().readText()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        routing { registerDesktopRunnerRoutes(codingJobs, mockk<CustomerProfileService>(relaxed = true)) }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject
    private suspend fun HttpResponse.code(): String? = json()["code"]?.jsonPrimitive?.content

    @Test
    fun `every route needs a sign-in`() = testApplication {
        setUp()
        val base = "/api/v1/desktop/runners/$runner"
        assertEquals(HttpStatusCode.Unauthorized, client.post("/api/v1/desktop/runners").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("$base/heartbeat").status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("$base/jobs/next").status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("$base/jobs/$job").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("$base/jobs/$job/events").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("$base/jobs/$job/finish").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("$base/jobs/$job/fail").status)
        assertEquals(HttpStatusCode.Unauthorized, client.post("$base/jobs/$job/questions").status)
        assertEquals(HttpStatusCode.Unauthorized, client.get("$base/jobs/$job/questions/cq_1").status)
    }

    @Test
    fun `register passes the runner to its account and relays the runner back`() = testApplication {
        setUp()
        coEvery { codingJobs.registerRunner("CU-A", runner, any()) } returns CodingReply(200, fixture("runner.response.json"))
        val response = client.post("/api/v1/desktop/runners") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("register.request.json"))
        }
        assertEquals(HttpStatusCode.OK, response.status)
        assertEquals(Json.parseToJsonElement(fixture("runner.response.json")), response.json())
        coVerify { codingJobs.registerRunner("CU-A", runner, match { it["deviceName"]?.jsonPrimitive?.content == "Studio MacBook Pro" }) }
    }

    @Test
    fun `a runner id that isn't one is refused before anything is called`() = testApplication {
        setUp()
        val register = client.post("/api/v1/desktop/runners") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody("""{"runnerId":"../../etc"}""")
        }
        assertEquals(HttpStatusCode.BadRequest, register.status)
        assertEquals("DESKTOP_RUNNER_ID_INVALID", register.code())
        val heartbeat = client.post("/api/v1/desktop/runners/not-a-runner/heartbeat") { bearerAuth("CU-A") }
        assertEquals("DESKTOP_RUNNER_ID_INVALID", heartbeat.code())
        coVerify(exactly = 0) { codingJobs.registerRunner(any(), any(), any()) }
    }

    @Test
    fun `a heartbeat from an unregistered runner says to register again`() = testApplication {
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(404, """{"detail":{"error":"runner not registered"}}""")
        val response = client.post("/api/v1/desktop/runners/$runner/heartbeat") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("heartbeat.request.json"))
        }
        assertEquals(HttpStatusCode.NotFound, response.status)
        assertEquals("DESKTOP_RUNNER_NOT_REGISTERED", response.code())
    }

    @Test
    fun `a heartbeat relays the jobs to stop`() = testApplication {
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, fixture("heartbeat.response.json"))
        val response = client.post("/api/v1/desktop/runners/$runner/heartbeat") { bearerAuth("CU-A") }
        assertEquals(Json.parseToJsonElement(fixture("heartbeat.response.json")), response.json())
    }

    @Test
    fun `the next job is relayed as is, and an empty wait is 204`() = testApplication {
        setUp()
        coEvery { codingJobs.nextJob("CU-A", runner, 25) } returns CodingReply(200, fixture("job.response.json"))
        coEvery { codingJobs.nextJob("CU-A", runner, 2) } returns CodingReply(204, "")
        val found = client.get("/api/v1/desktop/runners/$runner/jobs/next?wait=99") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, found.status)
        assertEquals(Json.parseToJsonElement(fixture("job.response.json")), found.json())
        val empty = client.get("/api/v1/desktop/runners/$runner/jobs/next?wait=2") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.NoContent, empty.status)
    }

    @Test
    fun `waiting as a runner this account never registered says to register again`() = testApplication {
        setUp()
        coEvery { codingJobs.nextJob("CU-B", runner, any()) } returns CodingReply(404, """{"detail":{"error":"runner not registered"}}""")
        val response = client.get("/api/v1/desktop/runners/$runner/jobs/next") { bearerAuth("CU-B") }
        assertEquals(HttpStatusCode.NotFound, response.status)
        assertEquals("DESKTOP_RUNNER_NOT_REGISTERED", response.code())
    }

    @Test
    fun `another account's job is not found`() = testApplication {
        setUp()
        coEvery { codingJobs.job("CU-B", runner, job) } returns CodingReply(404, """{"detail":{"error":"job not found"}}""")
        val response = client.get("/api/v1/desktop/runners/$runner/jobs/$job") { bearerAuth("CU-B") }
        assertEquals(HttpStatusCode.NotFound, response.status)
        assertEquals("DESKTOP_JOB_NOT_FOUND", response.code())
        assertEquals(job, response.json()["params"]!!.jsonObject["jobId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `events are relayed, and a gap names the event to send again from`() = testApplication {
        setUp()
        coEvery { codingJobs.events("CU-A", runner, job, any()) } returnsMany listOf(
            CodingReply(200, fixture("events.response.json")),
            CodingReply(409, """{"detail":{"error":"event gap","expected_seq":3}}"""),
        )
        val ok = client.post("/api/v1/desktop/runners/$runner/jobs/$job/events") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("events.request.json"))
        }
        assertEquals(Json.parseToJsonElement(fixture("events.response.json")), ok.json())
        val gap = client.post("/api/v1/desktop/runners/$runner/jobs/$job/events") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody("""{"events":[{"seq":5}]}""")
        }
        assertEquals(HttpStatusCode.Conflict, gap.status)
        // Error bodies also carry "detail" (null here); the runner reads code and params.
        assertEquals(Json.parseToJsonElement(fixture("gap.response.json")), JsonObject(gap.json() - "detail"))
    }

    @Test
    fun `events without a positive sequence number are refused here`() = testApplication {
        setUp()
        for (body in listOf("""{"events":[{"type":"message"}]}""", """{"events":[{"seq":0}]}""", """{"nothing":1}""")) {
            val response = client.post("/api/v1/desktop/runners/$runner/jobs/$job/events") {
                bearerAuth("CU-A")
                contentType(ContentType.Application.Json)
                setBody(body)
            }
            assertEquals(HttpStatusCode.BadRequest, response.status, body)
            assertEquals("DESKTOP_EVENTS_INVALID", response.code())
        }
        coVerify(exactly = 0) { codingJobs.events(any(), any(), any(), any()) }
    }

    @Test
    fun `finishing an ended job says it has ended`() = testApplication {
        setUp()
        coEvery { codingJobs.finish("CU-A", runner, job, any()) } returns
            CodingReply(409, """{"detail":{"error":"job already ended","status":"stopped"}}""")
        val response = client.post("/api/v1/desktop/runners/$runner/jobs/$job/finish") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("finish.request.json"))
        }
        assertEquals(HttpStatusCode.Conflict, response.status)
        assertEquals("DESKTOP_JOB_ENDED", response.code())
        assertEquals("stopped", response.json()["params"]!!.jsonObject["status"]!!.jsonPrimitive.content)
    }

    @Test
    fun `failing needs a code, and passes it with its params`() = testApplication {
        setUp()
        val missing = client.post("/api/v1/desktop/runners/$runner/jobs/$job/fail") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody("""{"params":{}}""")
        }
        assertEquals("DESKTOP_FAIL_CODE_MISSING", missing.code())
        coEvery { codingJobs.fail("CU-A", runner, job, "CODING_AGENT_CLI_MISSING", any()) } returns
            CodingReply(200, fixture("job.response.json"))
        val failed = client.post("/api/v1/desktop/runners/$runner/jobs/$job/fail") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("fail.request.json"))
        }
        assertEquals(HttpStatusCode.OK, failed.status)
    }

    @Test
    fun `a question is relayed to the chat with its request as sent, and a job that isn't running refuses it`() = testApplication {
        setUp()
        coEvery { codingJobs.askQuestion("CU-A", runner, job, any()) } returnsMany listOf(
            CodingReply(200, fixture("question.response.json")),
            CodingReply(409, """{"detail":{"error":"job not running","status":"stopped"}}"""),
        )
        val asked = client.post("/api/v1/desktop/runners/$runner/jobs/$job/questions") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("question.request.json"))
        }
        assertEquals(HttpStatusCode.OK, asked.status)
        assertEquals(Json.parseToJsonElement(fixture("question.response.json")), asked.json())
        val request = Json.parseToJsonElement(fixture("question.request.json")).jsonObject["request"]
        coVerify { codingJobs.askQuestion("CU-A", runner, job, request!!) }
        val stopped = client.post("/api/v1/desktop/runners/$runner/jobs/$job/questions") {
            bearerAuth("CU-A")
            contentType(ContentType.Application.Json)
            setBody(fixture("question.request.json"))
        }
        assertEquals(HttpStatusCode.Conflict, stopped.status)
        assertEquals("DESKTOP_JOB_NOT_RUNNING", stopped.code())
    }

    @Test
    fun `a question without its type, id or prompt, or with too many options, is refused here`() = testApplication {
        setUp()
        val options = (1..21).joinToString(",") { """{"label":"$it"}""" }
        val bodies = listOf(
            """{"request":{"type":"ask_user","request_id":"t:0","prompt":"Which?"}}""",
            """{"request":{"type":"coding_question","prompt":"Which?"}}""",
            """{"request":{"type":"coding_question","request_id":"t:0","prompt":" "}}""",
            """{"request":{"type":"coding_question","request_id":"t:0","prompt":"${"x".repeat(4001)}"}}""",
            """{"request":{"type":"coding_question","request_id":"t:0","prompt":"Which?","options":[$options]}}""",
            """{"request":{"type":"coding_question","request_id":"t:0","prompt":"Which?","options":["Red"]}}""",
            """{"question":"Which?"}""",
            "not json",
        )
        for (body in bodies) {
            val response = client.post("/api/v1/desktop/runners/$runner/jobs/$job/questions") {
                bearerAuth("CU-A")
                contentType(ContentType.Application.Json)
                setBody(body)
            }
            assertEquals(HttpStatusCode.BadRequest, response.status, body.take(80))
            assertEquals("DESKTOP_QUESTION_INVALID", response.code(), body.take(80))
            assertEquals("4000", response.json()["params"]!!.jsonObject["max"]!!.jsonPrimitive.content)
        }
        coVerify(exactly = 0) { codingJobs.askQuestion(any(), any(), any(), any()) }
    }

    @Test
    fun `waiting for an answer relays it, waits at most 25 s, is 204 without one and 410 once the job no longer waits`() = testApplication {
        setUp()
        val questionId = "cq_3f8a1c9d2e7b4a6f8c1d2e3f4a5b6c7d"
        coEvery { codingJobs.questionAnswer("CU-A", runner, job, questionId, 25) } returns CodingReply(200, fixture("answer.response.json"))
        coEvery { codingJobs.questionAnswer("CU-A", runner, job, questionId, 0) } returns CodingReply(204, "")
        coEvery { codingJobs.questionAnswer("CU-A", runner, job, questionId, 3) } returns CodingReply(410, """{"detail":{"error":"question withdrawn"}}""")
        val answered = client.get("/api/v1/desktop/runners/$runner/jobs/$job/questions/$questionId?wait=99") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, answered.status)
        assertEquals(Json.parseToJsonElement(fixture("answer.response.json")), answered.json())
        val open = client.get("/api/v1/desktop/runners/$runner/jobs/$job/questions/$questionId") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.NoContent, open.status)
        val withdrawn = client.get("/api/v1/desktop/runners/$runner/jobs/$job/questions/$questionId?wait=3") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.Gone, withdrawn.status)
        assertEquals("DESKTOP_QUESTION_WITHDRAWN", withdrawn.code())
        assertEquals(job, withdrawn.json()["params"]!!.jsonObject["jobId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a start tells the server the CLI is starting, and still answers 204 when the server can't be told`() = testApplication {
        setUp()
        coEvery { codingJobs.job("CU-A", runner, job) } returns CodingReply(200, fixture("job.response.json"))
        coEvery { codingJobs.start("CU-A", runner, job) } returnsMany listOf(CodingReply(204, ""), CodingReply(503, ""))
        repeat(2) {
            val started = client.post("/api/v1/desktop/runners/$runner/jobs/$job/start") {
                bearerAuth("CU-A")
                contentType(ContentType.Application.Json)
                setBody(fixture("start.request.json"))
            }
            assertEquals(HttpStatusCode.NoContent, started.status)
        }
        coVerify(exactly = 2) { codingJobs.start("CU-A", runner, job) }
    }

    @Test
    fun `when the coding API is down the runner hears so`() = testApplication {
        setUp()
        coEvery { codingJobs.nextJob(any(), any(), any()) } returns CodingReply(503, "")
        val response = client.get("/api/v1/desktop/runners/$runner/jobs/next") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.ServiceUnavailable, response.status)
        assertEquals("DESKTOP_UNAVAILABLE", response.code())
    }
}
