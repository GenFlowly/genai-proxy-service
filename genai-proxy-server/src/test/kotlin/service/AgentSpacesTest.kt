package com.genflowly.service

import com.genflowly.DynamoDBConstants.GRAPH_CATEGORY_KEY
import com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.models.Space
import com.genflowly.repository.GraphRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A Code agent (stored CODE, or with a Coding agent step) runs in build,
 * every other agent and no agent in chat. A chat turn pays no read for it
 * once a graph's steps are known.
 */
class AgentSpacesTest {

    private val graphs = mockk<GraphRepository>()
    private var now = 0L
    private val spaces = AgentSpaces(graphs, ttl = Duration.ofSeconds(60), nanoTime = { now })

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    private fun graph(category: String?, vararg nodeIds: String): Map<String, AttributeValue> = buildMap {
        put("graphId", s("GRP1"))
        category?.let { put(GRAPH_CATEGORY_KEY, s(it)) }
        put(GRAPH_NODE_IDS_KEY, AttributeValue.builder().l(nodeIds.map(::s)).build())
    }

    private fun steps(vararg types: Pair<String, String>) {
        coEvery { graphs.getCustomerGraphNodes(any()) } answers {
            val wanted = firstArg<Collection<String>>().toSet()
            types.filter { it.first in wanted }.map { (id, type) -> mapOf(NODE_ID_KEY to s(id), NODE_TYPE_KEY to s(type)) }
        }
    }

    @Test
    fun `no agent is chat`() = runTest {
        assertEquals(Space.CHAT, spaces.spaceOf(null))
    }

    @Test
    fun `an agent stored as CODE is build without reading its steps`() = runTest {
        assertEquals(Space.BUILD, spaces.spaceOf(graph("CODE", "N1")))
        coVerify(exactly = 0) { graphs.getCustomerGraphNodes(any()) }
    }

    @Test
    fun `an agent saved before the CODE category is build when it has a Coding agent step`() = runTest {
        steps("N1" to "GENERATION", "N2" to "CODING_AGENT")

        assertEquals(Space.BUILD, spaces.spaceOf(graph("CONVERSATION", "N1", "N2")))
    }

    @Test
    fun `an agent without a Coding agent step is chat`() = runTest {
        steps("N1" to "GENERATION", "N2" to "TOOL_EXECUTOR")

        assertEquals(Space.CHAT, spaces.spaceOf(graph("CONVERSATION", "N1", "N2")))
        assertEquals(Space.CHAT, spaces.spaceOf(graph(null, "N1")))
    }

    @Test
    fun `the steps are read once per step set until the entry expires`() = runTest {
        steps("N1" to "GENERATION", "N2" to "CODING_AGENT")
        val agent = graph("CONVERSATION", "N1", "N2")

        repeat(5) { assertEquals(Space.BUILD, spaces.spaceOf(agent)) }
        coVerify(exactly = 1) { graphs.getCustomerGraphNodes(any()) }

        now += Duration.ofSeconds(61).toNanos()
        assertEquals(Space.BUILD, spaces.spaceOf(agent))
        coVerify(exactly = 2) { graphs.getCustomerGraphNodes(any()) }
    }

    @Test
    fun `a commit that changes the steps is answered from its new steps at once`() = runTest {
        steps("N1" to "GENERATION", "N3" to "CODING_AGENT")

        assertEquals(Space.CHAT, spaces.spaceOf(graph("CONVERSATION", "N1")))
        assertEquals(Space.BUILD, spaces.spaceOf(graph("CONVERSATION", "N1", "N3")))
        coVerify(exactly = 2) { graphs.getCustomerGraphNodes(any()) }
    }

    @Test
    fun `an agent with no steps is chat without a read`() = runTest {
        assertEquals(Space.CHAT, spaces.spaceOf(graph("CONVERSATION")))
        coVerify(exactly = 0) { graphs.getCustomerGraphNodes(any()) }
    }
}
