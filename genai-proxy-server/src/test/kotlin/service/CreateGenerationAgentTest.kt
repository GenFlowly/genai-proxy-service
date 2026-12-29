package com.genflowly.service

import com.genflowly.GENERATION_NODE_TYPE
import com.genflowly.models.AIConfig
import com.genflowly.models.AIVendor
import com.genflowly.models.Instruction
import com.genflowly.models.api.CreateAgentRequest
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class CreateGenerationAgentTest {

    private val graphRepo = mockk<GraphRepository>(relaxed = true)
    private val instructionRepo = mockk<InstructionRepository>()
    private val requestAgentMapRepo = mockk<com.genflowly.repository.RequestAgentMapRepository>(relaxed = true)
    private val cacheVersions = mockk<CacheVersionService>(relaxed = true)
    private val graphs = mutableMapOf<String, Map<String, AttributeValue>>()
    private val nodes = mutableMapOf<String, MutableList<Map<String, AttributeValue>>>()
    private val store = FakeVersionStore(graphs, nodes).also { it.backReadsOf(graphRepo) }
    private val service = GraphService(graphRepo, instructionRepo, requestAgentMapRepo, cacheVersions, versions = store.repo)

    private val instruction = Instruction(
        id = "INS1", creator = "CU1", name = "Prompt", instructions = "Do {{x}}", version = 2
    )

    @Test
    fun `creates a 1-node GENERATION graph owned by the caller`() = runTest {
        coEvery { instructionRepo.head("INS1") } returns instruction.head()
        coEvery { instructionRepo.getInstruction("INS1", 2) } returns instruction
        coEvery { instructionRepo.nameOf("INS1", any()) } returns InstructionRepository.Named("Prompt", "CU1")

        val response = service.createGenerationAgent(
            "CU1",
            CreateAgentRequest(
                name = "My Agent",
                instructionId = "INS1",
                outputFormat = "json",
                modelPreference = AIConfig(AIVendor.OPENAI, "gpt-5"),
                inputTemplate = "{{x}}"
            )
        )

        val config = response.nodes.single().config
        assertTrue(config.contains("\"instruction_id\":\"INS1\""))
        assertTrue(config.contains("\"output_format\":\"json\""))
        assertTrue(config.contains("\"vendor\":\"OPENAI\""))
        assertEquals(1, response.maxIterations)
        assertEquals(response.entryPoint, response.nodes.single().nodeId)
        assertEquals(GENERATION_NODE_TYPE, response.nodes.single().nodeType)
        assertEquals("My Agent", response.nodes.single().name)
        val graph = graphs.getValue(response.graphId)
        assertEquals("CU1", graph["customerId"]?.s())
        assertEquals("My Agent", graph["name"]?.s())
        assertEquals(false, graph["isDefault"]?.bool())
        assertEquals(listOf(response.entryPoint), graph["nodeIds"]?.l()?.map { it.s() })
        assertEquals("CONVERSATION", graph["category"]?.s())
        assertEquals(1, response.version)
        assertEquals(listOf(1 to "CREATED"), store.versionsOf(response.graphId).map { it.version to it.reason })
    }

    @Test
    fun `deleteAgent removes the graph and its nodes`() = runTest {
        coEvery { graphRepo.graphHeads("CU1", listOf("GRP1")) } returns listOf(mapOf(
            "customerId" to av("CU1"),
            com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY to
                software.amazon.awssdk.services.dynamodb.model.AttributeValue.builder().bool(false).build(),
            com.genflowly.DynamoDBConstants.GRAPH_NODE_IDS_KEY to
                software.amazon.awssdk.services.dynamodb.model.AttributeValue.builder()
                    .l(av("NOD1"), av("NOD2")).build(),
        ))

        service.deleteAgent("CU1", "GRP1")

        coVerify { graphRepo.deleteCustomerGraphNode("NOD1") }
        coVerify { graphRepo.deleteCustomerGraphNode("NOD2") }
        coVerify { graphRepo.deleteCustomerGraph("GRP1") }
    }

    @Test
    fun `deleteAgent allows deleting an owned default graph and hides foreign graphs`() = runTest {
        // Deleting an owned default graph is a "reset to System default" now
        // that resolution falls back to the System-published graph.
        coEvery { graphRepo.graphHeads("CU1", listOf("GRP-default")) } returns listOf(mapOf(
            "customerId" to av("CU1"),
            com.genflowly.DynamoDBConstants.GRAPH_IS_DEFAULT_KEY to
                software.amazon.awssdk.services.dynamodb.model.AttributeValue.builder().bool(true).build(),
        ))
        service.deleteAgent("CU1", "GRP-default")
        coVerify { graphRepo.deleteCustomerGraph("GRP-default") }

        coEvery { graphRepo.graphHeads("CU1", listOf("GRP-foreign")) } returns emptyList()
        assertFailsWith<IllegalStateException> { service.deleteAgent("CU1", "GRP-foreign") }
        coVerify(exactly = 0) { graphRepo.deleteCustomerGraph("GRP-foreign") }
    }

    private fun av(v: String) =
        software.amazon.awssdk.services.dynamodb.model.AttributeValue.builder().s(v).build()

    @Test
    fun `rejects unknown instruction and blank name`() = runTest {
        coEvery { instructionRepo.head("INS-missing") } returns null

        assertFailsWith<IllegalArgumentException> {
            service.createGenerationAgent("CU1", CreateAgentRequest(name = "A", instructionId = "INS-missing"))
        }
        assertFailsWith<IllegalArgumentException> {
            service.createGenerationAgent("CU1", CreateAgentRequest(name = " ", instructionId = "INS1"))
        }
    }
}
