package com.genflowly.service

import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.NewAgentNode
import com.genflowly.models.api.UpdateAgentRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A new step's temp id is swapped for its real id only where a step is
 * named (an edge's ends, a route's target, the entry point, a layout
 * position), never in a route's label or a condition key that happens to
 * read the same.
 */
class AgentTempIdRemapTest {

    private val fixture = AgentSpecFixture()

    private fun obj(json: String) = Json.parseToJsonElement(json).jsonObject
    private fun JsonObject.str(key: String) = getValue(key).jsonPrimitive.content

    @Test
    fun `creating an agent keeps a route label and a condition key that equal a temp id`() = runTest {
        val agent = fixture.graphService.createGraphAgent(
            "CU1",
            CreateGraphAgentRequest(
                name = "Router", maxIterations = 5, entryPoint = "topic",
                edges = """{"edges":[{"from":"billing","to":"__end__"},{"from":"other","to":"__end__"}],
                    "conditional_edges":[{"from":"topic","condition_key":"topic","condition_type":"value",
                    "routes":{"billing":"billing","__default__":"other"}}]}""",
                layout = """{"positions":{"topic":{"x":0,"y":0},"billing":{"x":1,"y":1},"other":{"x":2,"y":2},"__end__":{"x":3,"y":3}}}""",
                nodes = listOf(
                    NewAgentNode(tempId = "topic", nodeType = "QUERY_ANALYZER", name = "Classify", config = """{"output_key":"topic"}"""),
                    NewAgentNode(tempId = "billing", nodeType = "RESPONSE_GENERATOR", name = "Billing",
                        config = """{"output_key":"generated_response","input_template":"{topic}"}"""),
                    NewAgentNode(tempId = "other", nodeType = "RESPONSE_GENERATOR", name = "Other",
                        config = """{"output_key":"generated_response","input_template":"{topic}"}"""),
                ),
            ),
        )
        val idOf = agent.nodes.associate { it.name to it.nodeId }
        val (topic, billing, other) = listOf("Classify", "Billing", "Other").map(idOf::getValue)
        assertTrue(listOf(topic, billing, other).all { it.startsWith("NOD") }, idOf.toString())

        val edges = obj(agent.edges)
        val route = edges.getValue("conditional_edges").jsonArray.single().jsonObject
        assertEquals(topic, route.str("from"))
        assertEquals("topic", route.str("condition_key"))
        assertEquals(mapOf("billing" to billing, "__default__" to other),
            route.getValue("routes").jsonObject.mapValues { it.value.jsonPrimitive.content })
        assertEquals(listOf(billing to "__end__", other to "__end__"),
            edges.getValue("edges").jsonArray.map { it.jsonObject.str("from") to it.jsonObject.str("to") })
        assertEquals(topic, agent.entryPoint)
        assertEquals(setOf(topic, billing, other, "__end__"), obj(agent.layout!!).getValue("positions").jsonObject.keys)
    }

    @Test
    fun `adding steps in an update keeps a route label and a condition key that equal a temp id`() = runTest {
        val agent = fixture.graphService.createGraphAgent(
            "CU1",
            CreateGraphAgentRequest(
                name = "Router", maxIterations = 5, entryPoint = "a",
                edges = """{"edges":[{"from":"a","to":"b"},{"from":"b","to":"__end__"}]}""",
                nodes = listOf(
                    NewAgentNode(tempId = "a", nodeType = "QUERY_ANALYZER", name = "Classify", config = """{"output_key":"billing"}"""),
                    NewAgentNode(tempId = "b", nodeType = "RESPONSE_GENERATOR", name = "Other",
                        config = """{"output_key":"generated_response","input_template":"{billing}"}"""),
                ),
            ),
        )
        val (classify, otherStep) = agent.nodes.map { it.nodeId }

        val updated = fixture.graphService.updateAgent(
            "CU1", agent.graphId,
            UpdateAgentRequest(
                edges = """{"edges":[{"from":"billing","to":"__end__"},{"from":"$otherStep","to":"__end__"}],
                    "conditional_edges":[{"from":"$classify","condition_key":"billing","condition_type":"value",
                    "routes":{"billing":"billing","__default__":"$otherStep"}}]}""",
                layout = """{"positions":{"$classify":{"x":0,"y":0},"billing":{"x":1,"y":1}}}""",
                addNodes = listOf(
                    NewAgentNode(tempId = "billing", nodeType = "RESPONSE_GENERATOR", name = "Billing",
                        config = """{"output_key":"generated_response","input_template":"{billing}"}"""),
                ),
            ),
        )
        val billing = updated.nodes.single { it.name == "Billing" }.nodeId
        assertTrue(billing.startsWith("NOD"), billing)

        val route = obj(updated.edges).getValue("conditional_edges").jsonArray.single().jsonObject
        assertEquals(classify, route.str("from"))
        assertEquals("billing", route.str("condition_key"))
        assertEquals(mapOf("billing" to billing, "__default__" to otherStep),
            route.getValue("routes").jsonObject.mapValues { it.value.jsonPrimitive.content })
        assertEquals(setOf(classify, billing), obj(updated.layout!!).getValue("positions").jsonObject.keys)
    }
}
