package com.genflowly.repository

import com.genflowly.models.api.SavedTestRun
import com.genflowly.models.api.SavedTestRunDetail
import com.genflowly.providers.S3Provider
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.coVerifyOrder
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import io.mockk.verify
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.DeleteItemRequest
import software.amazon.awssdk.services.dynamodb.model.DeleteItemResponse
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.paginators.QueryIterable
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Saved test runs: the list row in AgentTestRuns and the record (response
 * and activity) in the attachments bucket under the customer's prefix. A
 * deleted run's coding records go by a deletion job, recorded first.
 */
class AgentTestRunRepositoryTest {

    private val client = mockk<DynamoDbClient>()
    private val s3 = mockk<S3Provider>(relaxed = true).also { every { it.isConfigured } returns true }
    private val repo = AgentTestRunRepository(client, s3, KotlinLogging.logger {})
    private val json = Json { encodeDefaults = true }

    private val run = SavedTestRun(
        id = "2026-12-08T09:30:00Z#test_CU1_abc", graphId = "GRP1", question = "When was the UN founded?",
        version = 4, draft = true, vendor = "OPENAI", model = "gpt-5.4-nano", startedAt = "2026-12-08T09:30:00Z",
        durationMs = 4900, status = "done", inputTokens = 300, outputTokens = 174, costUsd = 0.0002,
    )
    private val detail = SavedTestRunDetail(run, response = "24 October 1945.", activity = listOf(JsonPrimitive("event")))

    private fun row(saved: SavedTestRun) = mapOf(
        "customerId" to AttributeValue.builder().s("CU1").build(),
        "runKey" to AttributeValue.builder().s("${saved.graphId}#${saved.id}").build(),
        "run" to AttributeValue.builder().s(json.encodeToString(SavedTestRun.serializer(), saved)).build(),
    )

    @Test
    fun `a run's record goes to the customer's prefix first, then its row under the agent`() = runTest {
        val put = slot<PutItemRequest>()
        every { client.putItem(capture(put)) } returns PutItemResponse.builder().build()

        repo.save("CU1", detail)

        coVerifyOrder {
            s3.putText("customers/CU1/agent-runs/GRP1/test_CU1_abc.json", match { it.contains("24 October 1945.") }, any())
            client.putItem(any<PutItemRequest>())
        }
        assertEquals("AgentTestRuns", put.captured.tableName())
        assertEquals("GRP1#2026-12-08T09:30:00Z#test_CU1_abc", put.captured.item()["runKey"]!!.s())
    }

    @Test
    fun `an agent's runs list newest first, from its own key range`() = runTest {
        val query = slot<QueryRequest>()
        every { client.queryPaginator(capture(query)) } answers { QueryIterable(client, firstArg()) }
        every { client.query(any<QueryRequest>()) } returns QueryResponse.builder().items(row(run), row(run.copy(id = "2026-12-08T09:00:00Z#test_CU1_old"))).build()

        val runs = repo.list("CU1", "GRP1")

        assertEquals(listOf(run.id, "2026-12-08T09:00:00Z#test_CU1_old"), runs.map { it.id })
        assertEquals(false, query.captured.scanIndexForward())
        assertEquals("GRP1#", query.captured.expressionAttributeValues()[":p"]!!.s())
    }

    @Test
    fun `a run opens with its record, and one that isn't the customer's is not found`() = runTest {
        every { client.getItem(any<GetItemRequest>()) } answers {
            val key = firstArg<GetItemRequest>().key()["runKey"]!!.s()
            GetItemResponse.builder().item(if (key == "GRP1#${run.id}") row(run) else emptyMap()).build()
        }
        coEvery { s3.getText("customers/CU1/agent-runs/GRP1/test_CU1_abc.json") } returns json.encodeToString(SavedTestRunDetail.serializer(), detail)

        assertEquals(detail, repo.get("CU1", "GRP1", run.id))
        assertNull(repo.get("CU1", "GRP1", "2026-12-08T09:30:00Z#test_CU2_xyz"))
    }

    @Test
    fun `deleting one run removes its row and record, and all of them the agent's prefix`() = runTest {
        every { client.deleteItem(any<DeleteItemRequest>()) } returns DeleteItemResponse.builder().attributes(row(run)).build()
        every { client.queryPaginator(any<QueryRequest>()) } answers { QueryIterable(client, firstArg()) }
        every { client.query(any<QueryRequest>()) } returns QueryResponse.builder().items(row(run)).build()
        coEvery { s3.listKeys("customers/CU1/agent-runs/GRP1/") } returns listOf("customers/CU1/agent-runs/GRP1/test_CU1_abc.json")

        assertTrue(repo.delete("CU1", "GRP1", run.id))
        assertEquals(1, repo.deleteAll("CU1", "GRP1"))

        coVerify(exactly = 2) { s3.deleteObjects(listOf("customers/CU1/agent-runs/GRP1/test_CU1_abc.json")) }
        every { client.deleteItem(any<DeleteItemRequest>()) } returns DeleteItemResponse.builder().build()
        assertFalse(repo.delete("CU1", "GRP1", run.id))
    }

    private val requested = mutableListOf<Pair<String, String>>()
    private var codingDeletionFails = false
    private val withCoding = AgentTestRunRepository(client, s3, KotlinLogging.logger {}) { customerId, runId ->
        check(!codingDeletionFails) { "PurgeJobs unavailable" }
        requested += customerId to runId
    }

    private fun runIsListed(listed: Boolean) {
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(if (listed) row(run) else emptyMap()).build()
    }

    @Test
    fun `deleting a run first asks for its coding records to be deleted`() = runTest {
        runIsListed(true)
        every { client.deleteItem(any<DeleteItemRequest>()) } returns DeleteItemResponse.builder().attributes(row(run)).build()

        assertTrue(withCoding.delete("CU1", "GRP1", run.id))

        assertEquals(listOf("CU1" to "test_CU1_abc"), requested)
    }

    @Test
    fun `when the coding records' deletion can't be recorded, the run stays to delete again`() = runTest {
        runIsListed(true)
        codingDeletionFails = true

        assertFailsWith<IllegalStateException> { withCoding.delete("CU1", "GRP1", run.id) }
        assertFailsWith<IllegalStateException> {
            every { client.queryPaginator(any<QueryRequest>()) } answers { QueryIterable(client, firstArg()) }
            every { client.query(any<QueryRequest>()) } returns QueryResponse.builder().items(row(run)).build()
            withCoding.deleteAll("CU1", "GRP1")
        }

        verify(exactly = 0) { client.deleteItem(any<DeleteItemRequest>()) }
        coVerify(exactly = 0) { s3.deleteObjects(any()) }
    }

    @Test
    fun `a run that isn't there asks for nothing`() = runTest {
        runIsListed(false)
        every { client.deleteItem(any<DeleteItemRequest>()) } returns DeleteItemResponse.builder().build()

        assertFalse(withCoding.delete("CU1", "GRP1", "2026-12-08T09:30:00Z#test_CU1_gone"))

        assertEquals(emptyList(), requested)
    }

    @Test
    fun `deleting an agent's runs asks for each run's coding records`() = runTest {
        every { client.deleteItem(any<DeleteItemRequest>()) } returns DeleteItemResponse.builder().build()
        every { client.queryPaginator(any<QueryRequest>()) } answers { QueryIterable(client, firstArg()) }
        every { client.query(any<QueryRequest>()) } returns QueryResponse.builder()
            .items(row(run), row(run.copy(id = "2026-12-08T09:00:00Z#test_CU1_old"))).build()

        assertEquals(2, withCoding.deleteAll("CU1", "GRP1"))

        assertEquals(listOf("CU1" to "test_CU1_abc", "CU1" to "test_CU1_old"), requested)
    }
}
