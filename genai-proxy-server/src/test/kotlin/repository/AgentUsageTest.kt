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
import kotlin.test.assertNull

/** Agent usage: an atomic count per chat turn, on the customer's own row in CustomerAgentUsage. */
class AgentUsageTest {

    private val client = mockk<DynamoDbClient>()
    private val repository = GraphRepository(client, mockk<KLogger>(relaxed = true))

    private fun s(v: String): AttributeValue = AttributeValue.builder().s(v).build()
    private fun n(v: Long): AttributeValue = AttributeValue.builder().n(v.toString()).build()

    @Test
    fun `a turn adds one atomically and sets the last-used time, on the customer's own row`() = runTest {
        val updates = mutableListOf<UpdateItemRequest>()
        every { client.updateItem(capture(updates)) } returns UpdateItemResponse.builder().build()
        val at = Instant.parse("2026-11-30T23:30:00Z")

        repository.recordAgentUse("CU1", "GRP1", at)

        val update = updates.single()
        assertEquals(DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE, update.tableName())
        assertEquals(mapOf(DynamoDBConstants.CUSTOMER_ID_KEY to s("CU1"), DynamoDBConstants.GRAPH_ID_KEY to s("GRP1")), update.key())
        assertEquals("ADD #count :one SET #last = :at", update.updateExpression())
        assertEquals(mapOf(":one" to n(1), ":at" to s("2026-11-30T23:30:00Z")), update.expressionAttributeValues())
        assertEquals(mapOf("#count" to "usageCount", "#last" to "lastUsedAt"), update.expressionAttributeNames())
    }

    @Test
    fun `ten concurrent turns are ten adds`() = runTest {
        val updates = java.util.concurrent.ConcurrentLinkedQueue<UpdateItemRequest>()
        every { client.updateItem(any<UpdateItemRequest>()) } answers { updates += firstArg<UpdateItemRequest>(); UpdateItemResponse.builder().build() }

        (1..10).map { async { repository.recordAgentUse("CU1", "GRP1") } }.awaitAll()

        assertEquals(10, updates.size)
        assertEquals(setOf("ADD #count :one SET #last = :at"), updates.map { it.updateExpression() }.toSet())
    }

    @Test
    fun `one agent's usage is read from the customer's row, and none when they never ran it`() = runTest {
        val gets = mutableListOf<GetItemRequest>()
        every { client.getItem(capture(gets)) } returnsMany listOf(
            GetItemResponse.builder().item(mapOf(
                DynamoDBConstants.CUSTOMER_ID_KEY to s("CU1"), DynamoDBConstants.GRAPH_ID_KEY to s("GRP1"),
                "usageCount" to n(42), "lastUsedAt" to s("2026-11-29T10:00:00Z"),
            )).build(),
            GetItemResponse.builder().build(),
        )

        assertEquals(GraphRepository.AgentUsage(42, "2026-11-29T10:00:00Z"), repository.agentUsage("CU1", "GRP1"))
        assertNull(repository.agentUsage("CU2", "GRP1"))
        assertEquals(DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE, gets.first().tableName())
        assertEquals(mapOf(DynamoDBConstants.CUSTOMER_ID_KEY to s("CU2"), DynamoDBConstants.GRAPH_ID_KEY to s("GRP1")), gets.last().key())
    }

    @Test
    fun `editing an agent writes no usage onto its record`() = runTest {
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(mapOf(
            DynamoDBConstants.GRAPH_ID_KEY to s("GRP1"), DynamoDBConstants.CUSTOMER_ID_KEY to s("CU1"),
            DynamoDBConstants.LATEST_VERSION_KEY to n(3),
        )).build()
        val puts = mutableListOf<PutItemRequest>()
        every { client.putItem(capture(puts)) } returns PutItemResponse.builder().build()

        repository.updateCustomerGraph("GRP1", "Renamed", false, listOf("N1"), "{}", "N1", 10)

        puts.map { it.item() }.forEach { item ->
            assertFalse(item.containsKey("usageCount"))
            assertFalse(item.containsKey("lastUsedAt"))
        }
    }

    @Test
    fun `an edit or a rollback keeps a template's mark on the live record`() = runTest {
        every { client.getItem(any<GetItemRequest>()) } returns GetItemResponse.builder().item(mapOf(
            DynamoDBConstants.GRAPH_ID_KEY to s("GRP1"), DynamoDBConstants.CUSTOMER_ID_KEY to s("System"),
            DynamoDBConstants.LATEST_VERSION_KEY to n(3), DynamoDBConstants.GRAPH_TEMPLATE_KEY to s("claim-comparison.agent.yaml"),
        )).build()
        val puts = mutableListOf<PutItemRequest>()
        every { client.putItem(capture(puts)) } returns PutItemResponse.builder().build()

        repository.updateCustomerGraph("GRP1", "Claim comparison", false, listOf("N1"), "{}", "N1", 10)

        val (history, live) = puts.map { it.item() }
        assertEquals("claim-comparison.agent.yaml", live[DynamoDBConstants.GRAPH_TEMPLATE_KEY]?.s())
        assertFalse(history.containsKey(DynamoDBConstants.GRAPH_TEMPLATE_KEY))
    }
}
