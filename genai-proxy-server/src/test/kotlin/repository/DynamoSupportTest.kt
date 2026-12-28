package com.genflowly.repository

import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import io.mockk.every
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.ProvisionedThroughputExceededException
import software.amazon.awssdk.services.dynamodb.model.QueryRequest
import software.amazon.awssdk.services.dynamodb.model.QueryResponse
import software.amazon.awssdk.services.dynamodb.model.ReturnConsumedCapacity
import software.amazon.awssdk.services.dynamodb.model.Select
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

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
}
