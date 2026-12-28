package com.genflowly.activity

import com.genflowly.activity.coding.registerCodingJobRecordRoutes
import com.genflowly.activity.desktop.registerDesktopRunnerRoutes
import com.genflowly.models.ApiKeyPrincipal
import com.genflowly.providers.CodingJobsClient
import com.genflowly.providers.CodingReply
import com.genflowly.repository.CodingAuditRepository
import com.genflowly.repository.CodingEventPage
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The coding audit record follows the runner's calls (DesktopRunnerActivity), and only its owner
 * reads it (CodingJobRecordActivity). The audit repository is mocked; its DynamoDB side is
 * CodingAuditRepositoryTest.
 */
class CodingAuditRoutesTest {

    private val runner = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private val job = "job_5b1d0c7e2a6f4e0f9d3c8b7a6e5f4d3c"
    private val codingJobs = mockk<CodingJobsClient>()
    private val audit = mockk<CodingAuditRepository>(relaxed = true)
    private val base = "/api/v1/desktop/runners/$runner"

    private fun fixture(name: String): String =
        javaClass.getResourceAsStream("/runner-api/$name")!!.bufferedReader().readText()

    private fun ApplicationTestBuilder.setUp() {
        install(ContentNegotiation) { json() }
        install(Authentication) {
            bearer("auth0") { authenticate { ApiKeyPrincipal(it.token) } }
            bearer("apiKey") { authenticate { ApiKeyPrincipal(it.token) } }
        }
        val profiles = mockk<CustomerProfileService>(relaxed = true)
        coEvery { codingJobs.start(any(), any(), any()) } returns CodingReply(204, "")
        routing {
            registerDesktopRunnerRoutes(codingJobs, profiles, audit)
            registerCodingJobRecordRoutes(audit, profiles)
        }
    }

    private suspend fun HttpResponse.json(): JsonObject = Json.parseToJsonElement(bodyAsText()).jsonObject

    @Test
    fun `taking a job writes its record`() = testApplication {
        setUp()
        coEvery { codingJobs.nextJob("CU-A", runner, any()) } returns CodingReply(200, fixture("job.response.json"))
        assertEquals(HttpStatusCode.OK, client.get("$base/jobs/next?wait=1") { bearerAuth("CU-A") }.status)
        coVerify { audit.recordClaim("CU-A", runner, match { it["jobId"]?.jsonPrimitive?.content == job }) }
    }

    @Test
    fun `no job, no record`() = testApplication {
        setUp()
        coEvery { codingJobs.nextJob("CU-A", runner, any()) } returns CodingReply(204, "")
        client.get("$base/jobs/next?wait=1") { bearerAuth("CU-A") }
        coVerify(exactly = 0) { audit.recordClaim(any(), any(), any()) }
    }

    @Test
    fun `events are kept before they go on to the run`() = testApplication {
        setUp()
        coEvery { codingJobs.events("CU-A", runner, job, any()) } returns CodingReply(200, fixture("events.response.json"))
        val response = client.post("$base/jobs/$job/events") {
            bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("events.request.json"))
        }
        assertEquals(HttpStatusCode.OK, response.status)
        coVerifyOrder {
            audit.putEvents("CU-A", runner, job, match { it.size == 2 && it[0]["seq"]?.jsonPrimitive?.content == "1" })
            codingJobs.events("CU-A", runner, job, any())
        }
    }

    @Test
    fun `another account's events keep nothing and go on to the run, which doesn't find the job`() = testApplication {
        setUp()
        coEvery { audit.putEvents("CU-A", runner, job, any()) } returns null
        coEvery { codingJobs.events("CU-A", runner, job, any()) } returns CodingReply(404, """{"detail":"job not found"}""")
        val response = client.post("$base/jobs/$job/events") {
            bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("events.request.json"))
        }
        assertEquals(HttpStatusCode.NotFound, response.status)
        coVerify { audit.putEvents("CU-A", runner, job, any()) }
    }

    @Test
    fun `too many events, or one too large, are refused before anything is kept`() = testApplication {
        setUp()
        val tooMany = (1..501).joinToString(",", "{\"events\":[", "]}") { """{"seq":$it,"type":"message","text":"x"}""" }
        val tooLarge = """{"events":[{"seq":1,"type":"message","text":"${"x".repeat(300_001)}"}]}"""
        for ((body, code) in listOf(tooMany to "DESKTOP_EVENTS_TOO_MANY", tooLarge to "DESKTOP_EVENT_TOO_LARGE")) {
            val response = client.post("$base/jobs/$job/events") {
                bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(body)
            }
            assertEquals(HttpStatusCode.PayloadTooLarge, response.status, code)
            assertEquals(code, response.json()["code"]?.jsonPrimitive?.content)
        }
        coVerify(exactly = 0) { audit.putEvents(any(), any(), any(), any()) }
        coVerify(exactly = 0) { codingJobs.events(any(), any(), any(), any()) }
    }

    @Test
    fun `when the record can't be written, the runner is told to send the batch again`() = testApplication {
        setUp()
        coEvery { audit.putEvents(any(), any(), any(), any()) } throws RuntimeException("DynamoDB down")
        val response = client.post("$base/jobs/$job/events") {
            bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("events.request.json"))
        }
        assertEquals(HttpStatusCode.ServiceUnavailable, response.status)
        assertEquals("DESKTOP_UNAVAILABLE", response.json()["code"]?.jsonPrimitive?.content)
        coVerify(exactly = 0) { codingJobs.events(any(), any(), any(), any()) }
    }

    @Test
    fun `finish and fail complete the record once the run took them`() = testApplication {
        setUp()
        coEvery { codingJobs.finish("CU-A", runner, job, any()) } returns CodingReply(200, fixture("job.response.json"))
        coEvery { codingJobs.fail("CU-A", runner, "job_2", any(), any()) } returns CodingReply(200, fixture("job.response.json"))
        client.post("$base/jobs/$job/finish") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("finish.request.json")) }
        client.post("$base/jobs/job_2/fail") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("fail.request.json")) }
        coVerify { audit.recordEnd("CU-A", job, "finished", match { it["finalAnswer"] != null && it["diff"] != null }, null, null) }
        coVerify { audit.recordEnd("CU-A", "job_2", "failed", null, "CODING_AGENT_CLI_MISSING", any()) }
    }

    @Test
    fun `a finish the run refused (the job was stopped) leaves the record alone`() = testApplication {
        setUp()
        coEvery { codingJobs.finish("CU-A", runner, job, any()) } returns
            CodingReply(409, """{"detail":{"error":"job not running","status":"stopped"}}""")
        val response = client.post("$base/jobs/$job/finish") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("finish.request.json")) }
        assertEquals(HttpStatusCode.Conflict, response.status)
        coVerify(exactly = 0) { audit.recordEnd(any(), any(), any(), any(), any(), any()) }
    }

    @Test
    fun `a record that can't be completed doesn't fail the runner's finish`() = testApplication {
        setUp()
        coEvery { codingJobs.finish("CU-A", runner, job, any()) } returns CodingReply(200, fixture("job.response.json"))
        coEvery { audit.recordEnd(any(), any(), any(), any(), any(), any()) } throws RuntimeException("DynamoDB down")
        val response = client.post("$base/jobs/$job/finish") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("finish.request.json")) }
        assertEquals(HttpStatusCode.OK, response.status)
    }

    @Test
    fun `the jobs a heartbeat tells the runner to stop end their record as stopped`() = testApplication {
        setUp()
        coEvery { codingJobs.heartbeat("CU-A", runner, any()) } returns CodingReply(200, fixture("heartbeat.response.json"))
        client.post("$base/heartbeat") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody("{}") }
        coVerify { audit.recordEnd("CU-A", job, "stopped", null, null, null) }
    }

    @Test
    fun `start keeps the local folder, CLI version and approval, for the runner's own job`() = testApplication {
        setUp()
        coEvery { codingJobs.job("CU-A", runner, job) } returns CodingReply(200, fixture("job.response.json"))
        coEvery { codingJobs.job("CU-A", runner, "job_gone") } returns CodingReply(404, """{"detail":"not found"}""")
        val started = client.post("$base/jobs/$job/start") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("start.request.json")) }
        assertEquals(HttpStatusCode.NoContent, started.status)
        coVerify { audit.recordStart("CU-A", runner, job, match { it["folder"]?.jsonPrimitive?.content == "/Users/dev/workplace/genai-proxy-service" }) }
        val gone = client.post("$base/jobs/job_gone/start") { bearerAuth("CU-A"); contentType(ContentType.Application.Json); setBody(fixture("start.request.json")) }
        assertEquals(HttpStatusCode.NotFound, gone.status)
        coVerify(exactly = 0) { audit.recordStart(any(), any(), "job_gone", any()) }
    }

    @Test
    fun `the owner reads the record, its events and the diff`() = testApplication {
        setUp()
        val stored = CodingJobRecord(mapOf(
            "jobId" to AttributeValue.fromS(job), "status" to AttributeValue.fromS("finished"),
            "folder" to AttributeValue.fromS("/Users/dev/site"), "exitStatus" to AttributeValue.fromN("0"),
            "git" to AttributeValue.fromS("""{"branch":"main"}"""), "diffTruncated" to AttributeValue.fromBool(false),
        ))
        coEvery { audit.getJob("CU-A", job) } returns stored
        coEvery { audit.events(stored, 0, 500) } returns CodingEventPage(listOf("""{"seq":1,"type":"message","text":"Hi"}"""), null)
        coEvery { audit.events(stored, 10, 2) } returns CodingEventPage(listOf("""{"seq":11}""", """{"seq":12}"""), 12)
        coEvery { audit.diff(stored) } returns "-old\n+new\n"
        val record = client.get("/api/v1/coding-jobs/$job") { bearerAuth("CU-A") }
        assertEquals(HttpStatusCode.OK, record.status)
        val body = record.json()
        assertEquals("/Users/dev/site", body["job"]!!.jsonObject["folder"]!!.jsonPrimitive.content)
        assertEquals("main", body["job"]!!.jsonObject["git"]!!.jsonObject["branch"]!!.jsonPrimitive.content)
        assertEquals("0", body["job"]!!.jsonObject["exitStatus"]!!.jsonPrimitive.content)
        assertEquals(1, body["events"]!!.jsonArray.size)
        val page = client.get("/api/v1/coding-jobs/$job?after=10&limit=2") { bearerAuth("CU-A") }.json()
        assertEquals("12", page["nextAfter"]!!.jsonPrimitive.content)
        assertEquals("-old\n+new\n", client.get("/api/v1/coding-jobs/$job/diff") { bearerAuth("CU-A") }.bodyAsText())
    }

    @Test
    fun `anyone else gets 404, a shared chat's viewer included`() = testApplication {
        setUp()
        coEvery { audit.getJob("CU-VIEWER", job) } returns null
        for (path in listOf("/api/v1/coding-jobs/$job", "/api/v1/coding-jobs/$job/diff")) {
            val response = client.get(path) { bearerAuth("CU-VIEWER") }
            assertEquals(HttpStatusCode.NotFound, response.status)
            assertEquals("CODING_JOB_NOT_FOUND", response.json()["code"]?.jsonPrimitive?.content)
        }
        coVerify(exactly = 0) { audit.events(any(), any(), any()) }
        coVerify(exactly = 0) { audit.diff(any()) }
    }
}
