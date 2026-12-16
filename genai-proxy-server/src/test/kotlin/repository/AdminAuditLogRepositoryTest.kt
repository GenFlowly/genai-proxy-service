package com.genflowly.repository

import com.genflowly.messages.InvalidInputException
import com.genflowly.models.api.AdminAuditEntry
import com.genflowly.utils.PageCursor
import io.mockk.every
import io.mockk.mockk
import io.mockk.slot
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The AdminAuditLog rows and queries, in the key schema the CDK table has. */
class AdminAuditLogRepositoryTest {

    private val client = mockk<DynamoDbClient>()
    private val repository = AdminAuditLogRepository(client)
    private val queries = mutableListOf<QueryRequest>()

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()

    private val entry = AdminAuditEntry(
        adminCustomerId = "CU-ADMIN", ts = "2026-12-16T08:30:00.123Z", requestId = "req-1",
        route = "/api/v1/admin/system-api-keys", method = "POST", targetId = "OPENAI",
        bodySha256 = "ab12", status = 200, outcome = "ok",
    )

    private val row = mapOf(
        "adminCustomerId" to s("CU-ADMIN"), "ts" to s("2026-12-16T08:30:00.123Z"), "requestId" to s("req-1"),
        "route" to s("/api/v1/admin/system-api-keys"), "method" to s("POST"), "targetId" to s("OPENAI"),
        "bodySha256" to s("ab12"), "status" to AttributeValue.builder().n("200").build(), "outcome" to s("ok"),
    )

    private fun answer(lastKey: Map<String, AttributeValue>? = null) {
        every { client.query(capture(queries)) } answers {
            QueryResponse.builder().items(listOf(row)).apply { lastKey?.let { lastEvaluatedKey(it) } }.build()
        }
    }

    /** Every #name and :value a request declares is used by one of its expressions, as DynamoDB requires. */
    private fun assertNoUnusedPlaceholders(request: QueryRequest) {
        val text = listOfNotNull(
            request.keyConditionExpression(), request.filterExpression(), request.projectionExpression()
        ).joinToString(" ")
        request.expressionAttributeNames().keys.forEach { assertTrue(Regex("$it\\b").containsMatchIn(text), "unused $it") }
        request.expressionAttributeValues().keys.forEach { assertTrue(Regex("$it\\b").containsMatchIn(text), "unused $it") }
    }

    @Test
    fun `a row is keyed by admin and ts#requestId, expires, and names its target for the index`() = runTest {
        val put = slot<PutItemRequest>()
        every { client.putItem(capture(put)) } returns PutItemResponse.builder().build()

        repository.put(entry, expiresAtEpochSeconds = 1_800_000_000)

        val item = put.captured.item()
        assertEquals("AdminAuditLog", put.captured.tableName())
        assertEquals("CU-ADMIN", item["adminCustomerId"]?.s())
        assertEquals("2026-12-16T08:30:00.123Z#req-1", item["sk"]?.s())
        assertEquals("2026-12-16T08:30:00.123Z", item["ts"]?.s())
        assertEquals("OPENAI", item["targetId"]?.s())
        assertEquals("1800000000", item["expiresAt"]?.n())
        assertEquals("200", item["status"]?.n())
    }

    @Test
    fun `a row without a target stays out of the sparse index`() = runTest {
        val put = slot<PutItemRequest>()
        every { client.putItem(capture(put)) } returns PutItemResponse.builder().build()

        repository.put(entry.copy(targetId = null, bodySha256 = null), expiresAtEpochSeconds = 1)

        assertFalse("targetId" in put.captured.item())
        assertFalse("bodySha256" in put.captured.item())
    }

    @Test
    fun `by target is one Query on targetIndex over a window, newest first`() = runTest {
        answer()

        val page = repository.queryByTarget("OPENAI", "2026-12-01T00:00:00.000Z", "2026-12-31T23:59:59.999Z", 50, null)

        val request = queries.single()
        assertEquals("targetIndex", request.indexName())
        assertEquals("#pk = :pk AND #rk BETWEEN :from AND :to", request.keyConditionExpression())
        assertEquals("targetId", request.expressionAttributeNames()["#pk"])
        assertEquals("ts", request.expressionAttributeNames()["#rk"])
        assertEquals("OPENAI", request.expressionAttributeValues()[":pk"]?.s())
        assertEquals(false, request.scanIndexForward())
        assertEquals(50, request.limit())
        assertNull(request.filterExpression())
        assertNoUnusedPlaceholders(request)
        assertEquals(listOf(entry), page.entries)
        assertNull(page.nextCursor)
    }

    @Test
    fun `by target and admin filters the target's rows to that admin`() = runTest {
        answer()
        repository.queryByTarget("OPENAI", null, null, 50, null, adminCustomerId = "CU-ADMIN")

        val request = queries.single()
        assertEquals("#pk = :pk", request.keyConditionExpression())
        assertEquals("#admin = :admin", request.filterExpression())
        assertEquals("CU-ADMIN", request.expressionAttributeValues()[":admin"]?.s())
        assertNoUnusedPlaceholders(request)
    }

    @Test
    fun `by admin is one Query on the table key, the end of the window covering its last millisecond`() = runTest {
        answer()
        repository.queryByAdmin("CU-ADMIN", null, "2026-12-15T23:59:59.999Z", 20, null)

        val request = queries.single()
        assertNull(request.indexName())
        assertEquals("#pk = :pk AND #rk <= :to", request.keyConditionExpression())
        assertEquals("adminCustomerId", request.expressionAttributeNames()["#pk"])
        assertEquals("sk", request.expressionAttributeNames()["#rk"])
        assertEquals("2026-12-15T23:59:59.999Z~", request.expressionAttributeValues()[":to"]?.s())
        assertNoUnusedPlaceholders(request)
    }

    @Test
    fun `the next page starts where the last one ended, and only for the same partition`() = runTest {
        val lastKey = mapOf("adminCustomerId" to s("CU-ADMIN"), "sk" to s("2026-12-16T08:30:00.123Z#req-1"))
        answer(lastKey)

        val first = repository.queryByAdmin("CU-ADMIN", null, null, 1, null)
        repository.queryByAdmin("CU-ADMIN", null, null, 1, first.nextCursor)

        assertEquals(lastKey, queries[1].exclusiveStartKey())
        assertFailsWith<InvalidInputException> { repository.queryByAdmin("CU-OTHER", null, null, 1, first.nextCursor) }
        assertFailsWith<InvalidInputException> { repository.queryByTarget("OPENAI", null, null, 1, "not-a-cursor") }
        assertEquals(PageCursor.encode(lastKey), first.nextCursor)
    }
}
