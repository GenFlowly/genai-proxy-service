package com.genflowly.service

import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.SYSTEM_SCOPE
import com.genflowly.models.Instruction
import com.genflowly.models.RequestAgentMapEntry
import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.RequestAgentMapRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class GetCustomerAgentsTest {

    private val graphRepo = mockk<GraphRepository>(relaxed = true)
    private val instructionRepo = mockk<InstructionRepository>(relaxed = true)
    private val requestAgentMapRepo = mockk<RequestAgentMapRepository>(relaxed = true)
    private val cacheVersions = mockk<CacheVersionService>(relaxed = true)
    private val service = GraphService(graphRepo, instructionRepo, requestAgentMapRepo, cacheVersions)

    private fun graphItem(
        graphId: String,
        isDefault: Boolean,
        name: String = graphId,
        category: String? = null,
        nodeIds: List<String> = emptyList(),
    ): Map<String, AttributeValue> =
        mapOf(
            "graphId" to AttributeValue.builder().s(graphId).build(),
            "name" to AttributeValue.builder().s(name).build(),
            "isDefault" to AttributeValue.builder().bool(isDefault).build(),
            "entryPoint" to AttributeValue.builder().s("N1").build(),
            "edges" to AttributeValue.builder().s("{}").build(),
            "nodeIds" to AttributeValue.builder().l(nodeIds.map { AttributeValue.builder().s(it).build() }).build(),
        ) + (category?.let { mapOf("category" to AttributeValue.builder().s(it).build()) } ?: emptyMap())

    private fun stepNaming(nodeId: String, instructionId: String, version: Int? = null): Map<String, AttributeValue> {
        val pinned = version?.let { ",\"instruction_version\":$it" } ?: ""
        return mapOf(
            "nodeId" to AttributeValue.builder().s(nodeId).build(),
            "nodeType" to AttributeValue.builder().s("GENERATION").build(),
            "name" to AttributeValue.builder().s(nodeId).build(),
            "config" to AttributeValue.builder().s("{\"instruction_id\":\"$instructionId\"$pinned}").build(),
        )
    }

    private fun mapEntry(graphId: String, requestType: String, scope: String = SYSTEM_SCOPE) =
        RequestAgentMapEntry(scope = scope, requestType = requestType, mapKey = "k", graphId = graphId)

    private fun systemAgents(vararg graphs: Map<String, AttributeValue>) {
        coEvery { graphRepo.listCustomerGraphsOrThrow(SYSTEM_GRAPH_OWNER) } returns graphs.toList()
        coEvery { graphRepo.listCustomerGraphNodesOrThrow(SYSTEM_GRAPH_OWNER) } returns emptyList()
    }

    @Test
    fun `System default is listed even when the customer has an own default`() = runTest {
        coEvery { graphRepo.listCustomerGraphs("CU1") } returns listOf(graphItem("GRP-OWN", isDefault = true, category = "CONVERSATION"))
        systemAgents(graphItem("GRP-SYS", isDefault = true, category = "CONVERSATION"))

        val agents = service.getCustomerAgents("CU1").agents

        assertEquals(listOf("GRP-SYS", "GRP-OWN"), agents.map { it.graphId })
        assertTrue(agents.first { it.graphId == "GRP-SYS" }.isSystem)
        assertTrue(!agents.first { it.graphId == "GRP-OWN" }.isSystem)
    }

    @Test
    fun `agents that all carry a category are listed without reading the request-agent map`() = runTest {
        coEvery { graphRepo.listCustomerGraphs("CU1") } returns listOf(graphItem("GRP-FORKED-TITLE", isDefault = false, category = "TITLE_CREATOR"))
        systemAgents(
            graphItem("GRP-SYS", isDefault = true, category = "CONVERSATION"),
            graphItem("GRP-TITLE", isDefault = false, category = "TITLE_CREATOR"),
        )

        val agents = service.getCustomerAgents("CU1").agents

        assertEquals("TITLE_CREATOR", agents.first { it.graphId == "GRP-TITLE" }.category)
        assertEquals("TITLE_CREATOR", agents.first { it.graphId == "GRP-FORKED-TITLE" }.category)
        assertTrue(agents.all { it.requestType == null })
        coVerify(exactly = 0) { requestAgentMapRepo.listMapEntries(any()) }
    }

    @Test
    fun `category is the stored attribute, else derived from the map, else CONVERSATION`() = runTest {
        coEvery { graphRepo.listCustomerGraphs("CU1") } returns listOf(
            graphItem("GRP-STORED", isDefault = false, category = "MEMORY"),
        )
        systemAgents(
            // Pre-category seeded memory agent: no attribute, but mapped.
            graphItem("GRP-MEM", isDefault = false),
            // Pre-category plain agent: no attribute, unmapped.
            graphItem("GRP-SYS", isDefault = true),
            // Stored attribute wins even when the map would say otherwise.
            graphItem("GRP-TITLE", isDefault = false, category = "CONVERSATION"),
        )
        coEvery { requestAgentMapRepo.listMapEntries(SYSTEM_SCOPE) } returns listOf(
            mapEntry("GRP-MEM", "MEMORY_EXTRACTION"),
            mapEntry("GRP-TITLE", "CONVERSATION_TITLE"),
        )
        coEvery { requestAgentMapRepo.listMapEntries("CU1") } returns emptyList()

        val agents = service.getCustomerAgents("CU1").agents

        assertEquals("MEMORY", agents.first { it.graphId == "GRP-STORED" }.category)
        assertEquals("MEMORY", agents.first { it.graphId == "GRP-MEM" }.category)
        assertEquals("CONVERSATION", agents.first { it.graphId == "GRP-SYS" }.category)
        assertEquals("CONVERSATION", agents.first { it.graphId == "GRP-TITLE" }.category)
    }

    private fun step(nodeId: String, nodeType: String): Map<String, AttributeValue> = mapOf(
        "nodeId" to AttributeValue.builder().s(nodeId).build(),
        "nodeType" to AttributeValue.builder().s(nodeType).build(),
        "name" to AttributeValue.builder().s(nodeId).build(),
        "config" to AttributeValue.builder().s("{}").build(),
    )

    @Test
    fun `an agent with a Coding agent step lists as CODE whatever its row says, from the steps already read`() = runTest {
        coEvery { graphRepo.listCustomerGraphs("CU1") } returns listOf(
            graphItem("GRP-CODER", isDefault = false, category = "CONVERSATION", nodeIds = listOf("N-CODE", "N-ANSWER")),
            graphItem("GRP-PLAIN", isDefault = false, category = "CONVERSATION", nodeIds = listOf("N-PLAIN")),
            // A row that says CODE without a coding step lists as CONVERSATION.
            graphItem("GRP-STALE", isDefault = false, category = "CODE", nodeIds = listOf("N-STALE")),
        )
        coEvery { graphRepo.listCustomerGraphNodes("CU1") } returns listOf(
            step("N-CODE", "CODING_AGENT"),
            step("N-ANSWER", "RESPONSE_GENERATOR"),
            step("N-PLAIN", "RESPONSE_GENERATOR"),
            step("N-STALE", "RESPONSE_GENERATOR"),
        )
        systemAgents()

        val byId = service.getCustomerAgents("CU1").agents.associateBy { it.graphId }

        assertEquals("CODE", byId.getValue("GRP-CODER").category)
        assertEquals("CONVERSATION", byId.getValue("GRP-PLAIN").category)
        assertEquals("CONVERSATION", byId.getValue("GRP-STALE").category)
        coVerify(exactly = 0) { graphRepo.getCustomerGraphNodes(any()) }
        coVerify(exactly = 0) { graphRepo.getCustomerGraph(any()) }
    }

    @Test
    fun `a single agent with a Coding agent step answers as CODE`() = runTest {
        val row = graphItem("GRP-CODER", isDefault = false, category = "CONVERSATION", nodeIds = listOf("N-CODE")) +
            ("customerId" to AttributeValue.builder().s("CU1").build())
        coEvery { graphRepo.getCustomerGraph("GRP-CODER") } returns row
        coEvery { graphRepo.getCustomerGraphNodes(listOf("N-CODE")) } returns listOf(step("N-CODE", "CODING_AGENT"))

        assertEquals("CODE", service.getAgent("CU1", "GRP-CODER").category)
    }

    @Test
    fun `the System agents are read again only when their version moves`() = runTest {
        coEvery { graphRepo.listCustomerGraphs(any()) } returns emptyList()
        systemAgents(graphItem("GRP-SYS", isDefault = true, category = "CONVERSATION"))
        coEvery { cacheVersions.systemVersion(CacheVersionRepository.Resource.AGENTS) } returns 7

        service.getCustomerAgents("CU1")
        val second = service.getCustomerAgents("CU2").agents
        assertEquals(listOf("GRP-SYS"), second.map { it.graphId })
        coVerify(exactly = 1) { graphRepo.listCustomerGraphsOrThrow(SYSTEM_GRAPH_OWNER) }

        // A publish on any server instance bumps the version: the next list reads them again.
        systemAgents(
            graphItem("GRP-SYS", isDefault = true, category = "CONVERSATION"),
            graphItem("GRP-NEW", isDefault = false, category = "CONVERSATION"),
        )
        coEvery { cacheVersions.systemVersion(CacheVersionRepository.Resource.AGENTS) } returns 8
        assertEquals(listOf("GRP-SYS", "GRP-NEW"), service.getCustomerAgents("CU1").agents.map { it.graphId })
    }

    @Test
    fun `without a System version, or after a failed read, the System agents are read every time`() = runTest {
        coEvery { graphRepo.listCustomerGraphs(any()) } returns emptyList()
        coEvery { cacheVersions.systemVersion(CacheVersionRepository.Resource.AGENTS) } returns null
        systemAgents(graphItem("GRP-SYS", isDefault = true, category = "CONVERSATION"))

        service.getCustomerAgents("CU1")
        service.getCustomerAgents("CU1")
        coVerify(exactly = 2) { graphRepo.listCustomerGraphsOrThrow(SYSTEM_GRAPH_OWNER) }

        coEvery { cacheVersions.systemVersion(CacheVersionRepository.Resource.AGENTS) } returns 3
        coEvery { graphRepo.listCustomerGraphsOrThrow(SYSTEM_GRAPH_OWNER) } throws RuntimeException("throttled")
        assertEquals(emptyList(), service.getCustomerAgents("CU1").agents.map { it.graphId })
        systemAgents(graphItem("GRP-SYS", isDefault = true, category = "CONVERSATION"))
        assertEquals(listOf("GRP-SYS"), service.getCustomerAgents("CU1").agents.map { it.graphId })
    }

    @Test
    fun `an instruction several steps name is read once for the whole list`() = runTest {
        coEvery { graphRepo.listCustomerGraphs("CU1") } returns listOf(
            graphItem("GRP-A", isDefault = false, category = "CONVERSATION", nodeIds = listOf("N-A")),
            graphItem("GRP-B", isDefault = false, category = "CONVERSATION", nodeIds = listOf("N-B", "N-C")),
        )
        coEvery { graphRepo.listCustomerGraphNodes("CU1") } returns listOf(
            stepNaming("N-A", "INS-1"),
            stepNaming("N-B", "INS-1"),
            stepNaming("N-C", "INS-2", version = 3),
        )
        systemAgents()
        coEvery { instructionRepo.getLatestInstructionVersion("INS-1") } returns 5
        coEvery { instructionRepo.getInstruction("INS-1", 5) } returns Instruction(id = "INS-1", creator = "CU1", name = "Researcher", instructions = "")
        coEvery { instructionRepo.getInstruction("INS-2", 3) } returns Instruction(id = "INS-2", creator = "CU1", name = "Writer v3", instructions = "")

        val steps = service.getCustomerAgents("CU1").agents.flatMap { it.nodes }

        assertEquals(mapOf("N-A" to "Researcher", "N-B" to "Researcher", "N-C" to "Writer v3"), steps.associate { it.nodeId to it.instructionName })
        coVerify(exactly = 1) { instructionRepo.getLatestInstructionVersion("INS-1") }
        coVerify(exactly = 1) { instructionRepo.getInstruction("INS-1", 5) }
        coVerify(exactly = 0) { instructionRepo.getLatestInstructionVersion("INS-2") }
    }
}
