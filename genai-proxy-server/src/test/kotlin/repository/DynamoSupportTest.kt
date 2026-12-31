package com.genflowly.repository

import com.genflowly.messages.DatabaseBusyException
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.awscore.exception.AwsErrorDetails
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchGetItemResponse
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemRequest
import software.amazon.awssdk.services.dynamodb.model.BatchWriteItemResponse
import software.amazon.awssdk.services.dynamodb.model.CancellationReason
import software.amazon.awssdk.services.dynamodb.model.DynamoDbException
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.ReturnConsumedCapacity
import software.amazon.awssdk.services.dynamodb.model.Select
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException
import software.amazon.awssdk.services.dynamodb.model.WriteRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DynamoSupportTest {

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()

    @Test
    fun `preferredModels round-trip keeps thinkingLevel and maxTokens`() {
        val configs = listOf(
            AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5", thinkingLevel = "high"),
            AIConfig(aiVendor = AIVendor.CLAUDE, model = "claude-fable-5", maxTokens = 4096),
            AIConfig(aiVendor = AIVendor.GEMINI, model = "gemini-3-pro")
        )

        val roundTripped = attributeValueToAiConfig(aiConfigToAttributeValue(configs))

        assertEquals(configs, roundTripped)
    }

    @Test
    fun `blank thinkingLevel is not stored`() {
        val stored = aiConfigToAttributeValue(
            listOf(AIConfig(aiVendor = AIVendor.OPENAI, model = "gpt-5", thinkingLevel = " "))
        )

        assertNull(stored.l().single().m()["thinkingLevel"])
        assertNull(attributeValueToAiConfig(stored).single().thinkingLevel)
    }

    @Test
    fun `legacy items without thinkingLevel still deserialize`() {
        val legacy = AttributeValue.builder()
            .l(
                AttributeValue.builder()
                    .m(mapOf("aiVendor" to s("OPENAI"), "model" to s("gpt-5")))
                    .build()
            )
            .build()

        val parsed = attributeValueToAiConfig(legacy).single()

        assertEquals(AIVendor.OPENAI, parsed.aiVendor)
        assertEquals("gpt-5", parsed.model)
        assertNull(parsed.thinkingLevel)
        assertNull(parsed.maxTokens)
    }

    // ─── Batches ──────────────────────────────────────────────────────────────

    @Test
    fun `a batch read that never gets one of its keys fails instead of answering without it`() = runTest {
        val client = mockk<DynamoDbClient>()
        every { client.batchGetItem(any<BatchGetItemRequest>()) } answers {
            val asked = firstArg<BatchGetItemRequest>().requestItems().getValue("T")
            BatchGetItemResponse.builder().responses(mapOf("T" to asked.keys().filter { it != mapOf("id" to s("b")) }))
                .unprocessedKeys(mapOf("T" to asked.toBuilder().keys(mapOf("id" to s("b"))).build())).build()
        }

        assertFailsWith<DatabaseBusyException> { client.batchGetWithRetry("T", listOf(mapOf("id" to s("a")), mapOf("id" to s("b")))) }
        verify(exactly = 4) { client.batchGetItem(any<BatchGetItemRequest>()) }
    }

    @Test
    fun `a batch write that leaves a row out fails, and one that stores it later doesn't`() = runTest {
        val client = mockk<DynamoDbClient>()
        val row = mapOf("T" to listOf(WriteRequest.builder().putRequest { it.item(mapOf("id" to s("a"))) }.build()))
        val left = BatchWriteItemResponse.builder().unprocessedItems(row).build()
        every { client.batchWriteItem(any<BatchWriteItemRequest>()) } returns left
        assertFailsWith<DatabaseBusyException> { client.batchWriteWithRetry(row) }

        every { client.batchWriteItem(any<BatchWriteItemRequest>()) } returnsMany listOf(left, left, left, BatchWriteItemResponse.builder().build())
        client.batchWriteWithRetry(row)
        verify(exactly = 8) { client.batchWriteItem(any<BatchWriteItemRequest>()) }
    }

    // ─── queryAll ─────────────────────────────────────────────────────────────

    private val client = mockk<DynamoDbClient>()
    private val requests = mutableListOf<QueryRequest>()

    private fun row(id: String) = mapOf("id" to s(id))

    private fun page(vararg ids: String, next: Map<String, AttributeValue>? = null): QueryResponse =
        QueryResponse.builder().items(ids.map(::row)).apply { next?.let { lastEvaluatedKey(it) } }.build()

    private val query = QueryRequest.builder()
        .tableName("T")
        .keyConditionExpression("#id = :id")
        .expressionAttributeNames(mapOf("#id" to "id"))
        .expressionAttributeValues(mapOf(":id" to s("1")))
        .build()

    @Test
    fun `queryAll sends a one-page query once, unchanged`() {
        every { client.query(capture(requests)) } returns page("1", "2")

        assertEquals(listOf(row("1"), row("2")), client.queryAll(query))
        assertEquals(listOf(query), requests)
    }

    @Test
    fun `queryAll reads three pages in order, each from where the last one stopped`() {
        every { client.query(capture(requests)) } returnsMany
            listOf(page("1", "2", next = row("2")), page("3", next = row("3")), page("4", "5"))

        assertEquals(listOf("1", "2", "3", "4", "5").map(::row), client.queryAll(query))
        assertEquals(listOf(emptyMap(), row("2"), row("3")), requests.map { it.exclusiveStartKey() })
    }

    @Test
    fun `queryAll reads on past a page whose rows were all filtered out`() {
        every { client.query(capture(requests)) } returnsMany
            listOf(page("1", next = row("1")), page(next = row("7")), page("8"))

        assertEquals(listOf(row("1"), row("8")), client.queryAll(query))
        assertEquals(row("7"), requests.last().exclusiveStartKey())
    }

    @Test
    fun `queryAll takes an empty key as the end`() {
        every { client.query(capture(requests)) } returns page("1", next = emptyMap())

        assertEquals(listOf(row("1")), client.queryAll(query))
        assertEquals(1, requests.size)
    }

    @Test
    fun `queryAll keeps every other field of the request on every page`() {
        val full = query.toBuilder()
            .indexName("I")
            .filterExpression("attribute_not_exists(#d)")
            .projectionExpression("#id, #d")
            .expressionAttributeNames(mapOf("#id" to "id", "#d" to "deletedAt"))
            .scanIndexForward(false)
            .consistentRead(true)
            .limit(2)
            .select(Select.SPECIFIC_ATTRIBUTES)
            .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL)
            .build()
        every { client.query(capture(requests)) } returnsMany
            listOf(page("3", next = row("3")), page("2", next = row("2")), page("1"))

        client.queryAll(full)

        assertEquals(
            listOf(full, full.toBuilder().exclusiveStartKey(row("3")).build(), full.toBuilder().exclusiveStartKey(row("2")).build()),
            requests
        )
    }

    @Test
    fun `queryAll throws when a later page fails instead of answering with the first ones`() {
        every { client.query(any<QueryRequest>()) } returns page("1", next = row("1")) andThenThrows
            ProvisionedThroughputExceededException.builder().message("slow down").build()

        assertFailsWith<ProvisionedThroughputExceededException> { client.queryAll(query) }
    }

    // ─── queryFirst ───────────────────────────────────────────────────────────

    @Test
    fun `queryFirst asks each page for only the rows still missing and stops at the count`() {
        every { client.query(capture(requests)) } returnsMany
            listOf(page("1", "2", next = row("2")), page("3", next = row("3")), page("4", next = row("4")))

        assertEquals(listOf("1", "2", "3", "4").map(::row), client.queryFirst(query, 4))
        assertEquals(
            listOf(
                query.toBuilder().limit(4).build(),
                query.toBuilder().limit(2).exclusiveStartKey(row("2")).build(),
                query.toBuilder().limit(1).exclusiveStartKey(row("3")).build(),
            ),
            requests
        )
    }

    @Test
    fun `queryFirst answers with fewer rows only when no more match`() {
        every { client.query(capture(requests)) } returnsMany listOf(page("1", next = row("1")), page(next = emptyMap()))

        assertEquals(listOf(row("1")), client.queryFirst(query, 5))
        assertEquals(2, requests.size)
    }

    @Test
    fun `queryFirst sets no limit under a filter, and never answers with more rows than asked`() {
        val filtered = query.toBuilder().filterExpression("attribute_exists(#id)").build()
        every { client.query(capture(requests)) } returnsMany listOf(page(next = row("9")), page("10", "11", "12", next = row("12")))

        assertEquals(listOf(row("10"), row("11")), client.queryFirst(filtered, 2))
        assertEquals(listOf(filtered, filtered.toBuilder().exclusiveStartKey(row("9")).build()), requests)
    }

    @Test
    fun `queryFirst throws when a later page fails instead of answering with the first ones`() {
        every { client.query(any<QueryRequest>()) } returns page("1", next = row("1")) andThenThrows
            ProvisionedThroughputExceededException.builder().message("slow down").build()

        assertFailsWith<ProvisionedThroughputExceededException> { client.queryFirst(query, 2) }
    }

    private fun refusal(code: String, message: String?): DynamoDbException =
        DynamoDbException.builder().awsErrorDetails(AwsErrorDetails.builder().errorCode(code).errorMessage(message).build()).build() as DynamoDbException

    private fun cancelled(vararg reasons: Pair<String, String?>) = TransactionCanceledException.builder()
        .cancellationReasons(reasons.map { (code, message) -> CancellationReason.builder().code(code).message(message).build() }).build()

    @Test
    fun `every way DynamoDB says a write is too large is told from its other refusals`() {
        listOf(
            "Item size has exceeded the maximum allowed size",
            "Item size to update has exceeded the maximum allowed size",
            "Transaction payload size cannot exceed 4MB. Payload Size: 4500000",
            "One or more parameter values were invalid: Size limit exceeded",
        ).forEach {
            assertTrue(refusal("ValidationException", it).isTooLargeForDynamoDb(), it)
            assertTrue(cancelled("None" to null, "ValidationError" to it).isTooLargeForDynamoDb(), it)
            assertFalse(refusal("ThrottlingException", it).isTooLargeForDynamoDb(), it)
        }
        listOf(
            "One or more parameter values were invalid: Size of hashkey has exceeded the maximum size limit of2048 bytes",
            "Hash primary key values must be under 2048 bytes, and range primary key values must be under 1024 bytes",
            "Invalid UpdateExpression: Expression size has exceeded the maximum allowed size; expression size: 5000",
            "1 validation error detected: Value 'Item size has exceeded the maximum allowed size' at 'key' failed to satisfy constraint",
            "The provided key element does not match the schema",
            "One or more parameter values were invalid: Type mismatch for key id expected: S actual: N",
            "1 validation error detected: Value at 'transactItems' failed to satisfy constraint: Member must have length less than or equal to 100",
            "Number overflow. Attempting to store a number with magnitude larger than supported range",
            null,
        ).forEach {
            assertFalse(refusal("ValidationException", it).isTooLargeForDynamoDb(), it)
            assertFalse(cancelled("ValidationError" to it).isTooLargeForDynamoDb(), it)
            assertEquals(it?.contains("ash") == true, refusal("ValidationException", it).hasTooLongKeyForDynamoDb(), it)
        }
        assertFalse(refusal("ValidationException", "Item size has exceeded the maximum allowed size").hasTooLongKeyForDynamoDb())
        assertFalse(cancelled("ConditionalCheckFailed" to "The conditional request failed").isTooLargeForDynamoDb())
        assertFalse(IllegalStateException("Item size has exceeded the maximum allowed size").isTooLargeForDynamoDb())
    }

    @Test
    fun `a number is stored with the digits DynamoDB keeps, and one it can't hold isn't a number`() {
        assertEquals(listOf("0", "0", "12", "-0.25", "1E+125", "1E-130"), listOf("0", "0e999999999", "12", "-0.25", "1e125", "1e-130").map { dynamoNumber(it).toString() })
        assertEquals("1.2345678901234567890123456789012345679E+39", dynamoNumber("1234567890123456789012345678901234567890").toString())
        listOf("1e126", "1e-131", "1e400", "1e999999999", "-1e999999999", "9".repeat(126) + "9", "1" + "0".repeat(5_000_000), "NaN", "Infinity", "0x1p3", "1d", "", "ten").forEach {
            assertNull(dynamoNumber(it), it.take(20))
        }
    }
}
