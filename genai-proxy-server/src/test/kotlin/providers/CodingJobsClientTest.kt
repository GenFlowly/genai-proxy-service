package com.genflowly.providers

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mu.KotlinLogging
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse

class CodingJobsClientTest {
    private fun body(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun `the heartbeat passes on the job the runner holds, null included`() {
        assertEquals("job_1", CodingJobsClient.runnerBody("CU-A", "R1", body("""{"jobId":"job_1"}"""))["job_id"]?.toString()?.trim('"'))
        assertEquals(JsonNull, CodingJobsClient.runnerBody("CU-A", "R1", body("""{"jobId":null}"""))["job_id"])
    }

    @Test
    fun `a heartbeat that doesn't say leaves the job out`() {
        val sent = CodingJobsClient.runnerBody("CU-A", "R1", body("""{"adapters":[]}"""))
        assertFalse("job_id" in sent)
        assertEquals(setOf("customer_id", "runner_id", "adapters"), sent.keys)
    }

    /** The deletions the purges make, as the retrieval server receives them. */
    private val sent = mutableListOf<Pair<String, JsonObject>>()

    private fun client(status: HttpStatusCode = HttpStatusCode.OK, reply: (String) -> String) = CodingJobsClient(
        KotlinLogging.logger("CodingJobsClientTest"),
        Json { ignoreUnknownKeys = true },
        HttpClient(MockEngine { request ->
            val path = request.url.encodedPath
            sent += path to body(String(request.body.toByteArray()))
            respond(reply(path), status, headersOf(HttpHeaders.ContentType, "application/json"))
        }),
        "http://retrieval-server:5001",
    )

    @Test
    fun `a chat's jobs are deleted by its id, in batches the retrieval server accepts`() = runTest {
        val ids = (1..CodingJobsClient.MAX_IDS_PER_DELETE + 1).map { "C$it" }

        assertEquals(4, client { """{"deleted":2}""" }.deleteConversationJobs("CU-1", ids + "C1"))

        assertEquals(listOf("/coding/delete-conversation-jobs", "/coding/delete-conversation-jobs"), sent.map { it.first })
        assertEquals("CU-1", sent[0].second["customer_id"]!!.jsonPrimitive.content)
        assertEquals(ids, sent.flatMap { (_, body) -> body["conversation_ids"]!!.jsonArray.map { it.jsonPrimitive.content } })
    }

    @Test
    fun `nothing named sends nothing`() = runTest {
        val client = client { """{"deleted":0}""" }

        assertEquals(0, client.deleteConversationJobs("CU-1", emptyList()))
        assertEquals(0, client.deleteRunJobs("CU-1", emptyList()))

        assertEquals(emptyList(), sent)
    }

    @Test
    fun `a test run's jobs and an account's jobs and runners are deleted`() = runTest {
        val client = client { path -> if (path.endsWith("delete-customer")) """{"jobs":3,"runners":1}""" else """{"deleted":1}""" }

        assertEquals(1, client.deleteRunJobs("CU-1", listOf("test_CU-1_a")))
        assertEquals(CodingDeletion(jobs = 3, runners = 1), client.deleteCustomer("CU-1"))

        assertEquals(listOf("/coding/delete-run-jobs", "/coding/delete-customer"), sent.map { it.first })
        assertEquals(listOf("test_CU-1_a"), sent[0].second["run_ids"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(setOf("customer_id"), sent[1].second.keys)
    }

    @Test
    fun `a deletion the retrieval server could not finish throws, so the purge retries`() = runTest {
        for (status in listOf(HttpStatusCode.ServiceUnavailable, HttpStatusCode.InternalServerError)) {
            val client = client(status) { "{}" }
            assertFailsWith<IllegalStateException> { client.deleteConversationJobs("CU-1", listOf("C1")) }
            assertFailsWith<IllegalStateException> { client.deleteRunJobs("CU-1", listOf("r")) }
            assertFailsWith<IllegalStateException> { client.deleteCustomer("CU-1") }
        }
    }

    @Test
    fun `every call names the account, and a runner's calls name the runner, as the signed headers`() = runTest {
        val seen = mutableListOf<io.ktor.client.request.HttpRequestData>()
        val client = CodingJobsClient(
            KotlinLogging.logger("CodingJobsClientTest"),
            Json { ignoreUnknownKeys = true },
            HttpClient(MockEngine { request ->
                seen += request
                respond("""{"deleted":0,"jobs":0,"runners":0}""", HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
            }),
            "http://retrieval-server:5001",
        )
        client.registerRunner("CU-1", "R1", body("{}"))
        client.heartbeat("CU-1", "R1", body("{}"))
        client.nextJob("CU-1", "R1", 0)
        client.job("CU-1", "R1", "job_1")
        client.events("CU-1", "R1", "job_1", JsonArray(emptyList()))
        client.finish("CU-1", "R1", "job_1", body("{}"))
        client.fail("CU-1", "R1", "job_1", "X", null)
        client.start("CU-1", "R1", "job_1")
        client.askQuestion("CU-1", "R1", "job_1", body("{}"))
        client.questionAnswer("CU-1", "R1", "job_1", "q1", 0)
        client.allowServers("CU-1", "R1", "job_1", emptyList())
        client.mcpCall("CU-1", "R1", "job_1", body("{}"))
        val runnerCalls = seen.size
        client.mcpTools("CU-1", listOf("c"))
        client.deleteConversationJobs("CU-1", listOf("C1"))
        client.deleteRunJobs("CU-1", listOf("r"))
        client.deleteCustomer("CU-1")
        seen.forEach { assertEquals("CU-1", it.headers["X-Customer-Id"], it.url.encodedPath) }
        seen.take(runnerCalls).forEach { assertEquals("R1", it.headers["X-Runner-Id"], it.url.encodedPath) }
        seen.drop(runnerCalls).forEach { assertEquals(null, it.headers["X-Runner-Id"], it.url.encodedPath) }
    }
}
