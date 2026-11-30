package com.genflowly.repository

import com.genflowly.DynamoDBConstants
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import mu.KLogger
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.dynamodb.model.GetItemResponse
import software.amazon.awssdk.services.dynamodb.model.PutItemRequest
import software.amazon.awssdk.services.dynamodb.model.PutItemResponse
import software.amazon.awssdk.services.dynamodb.model.UpdateItemRequest
import software.amazon.awssdk.services.dynamodb.model.UpdateItemResponse
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

/** Agent usage: an atomic count per chat turn, kept when the agent's record is rewritten. */
class AgentUsageTest {

    private val client = mockk<DynamoDbClient>()
    private val repository = GraphRepository(client, mockk<KLogger>(relaxed = true))

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()
    private fun n(v: Long): AttributeValue = AttributeValue.builder().n(v.toString()).build()

    @Test
    fun `a turn adds one atomically and sets the last-used time, on the live record only`() = runTest {
        val updates = mutableListOf<UpdateItemRequest>()
        every { client.updateItem(capture(updates)) } returns UpdateItemResponse.builder().build()
        val at = Instant.parse("2026-11-30T23:30:00Z")

        repository.recordAgentUse("GRP1", at)

        val update = updates.single()
        assertEquals(DynamoDBConstants.CUSTOMER_GRAPHS_TABLE, update.tableName())
        assertEquals(mapOf(DynamoDBConstants.GRAPH_ID_KEY to s("GRP1"), DynamoDBConstants.VERSION_KEY to n(0)), update.key())
        assertEquals("ADD #count :one SET #last = :at", update.updateExpression())
        assertEquals("attribute_exists(#id)", update.conditionExpression())
        assertEquals(mapOf(":one" to n(1), ":at" to s("2026-11-30T23:30:00Z")), update.expressionAttributeValues())
        assertEquals(mapOf("#count" to "usageCount", "#last" to "lastUsedAt", "#id" to "graphId"), update.expressionAttributeNames())
    }

    @Test
    fun `ten concurrent turns are ten adds`() = runTest {
        val updates = java.util.concurrent.ConcurrentLinkedQueue<UpdateItemRequest>()
        every { client.updateItem(any<UpdateItemRequest>()) } answers { updates += firstArg<UpdateItemRequest>(); UpdateItemResponse.builder().build() }

        (1..10).map { async { repository.recordAgentUse("GRP1") } }.awaitAll()

        assertEquals(10, updates.size)
        assertEquals(setOf("ADD #count :one SET #last = :at"), updates.map { it.updateExpression() }.toSet())
    }

    @Test
    fun `editing an agent keeps its usage on the live record, not in its history`() = runTest {
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(mapOf(
            DynamoDBConstants.GRAPH_ID_KEY to s("GRP1"), DynamoDBConstants.CUSTOMER_ID_KEY to s("CU1"),
            DynamoDBConstants.LATEST_VERSION_KEY to n(3), "usageCount" to n(42), "lastUsedAt" to s("2026-11-29T10:00:00Z"),
        )).build()
        val puts = mutableListOf<PutItemRequest>()
        every { client.putItem(capture(puts)) } returns PutItemResponse.builder().build()

        repository.updateCustomerGraph("GRP1", "Renamed", false, listOf("N1"), "{}", "N1", 10)

        val (history, live) = puts.map { it.item() }
        assertEquals("42", live["usageCount"]?.n())
        assertEquals("2026-11-29T10:00:00Z", live["lastUsedAt"]?.s())
        assertFalse(history.containsKey("usageCount"))
        assertFalse(history.containsKey("lastUsedAt"))
    }
}
