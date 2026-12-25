package com.genflowly.service

import com.genflowly.models.Instruction
import com.genflowly.models.api.Helper
import com.genflowly.models.api.InstructionResponse
import com.genflowly.repository.CustomerToolsRepository
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import com.genflowly.repository.InstructionRepository
import com.genflowly.repository.RequestAgentMapRepository
import io.mockk.coEvery
import io.mockk.mockk
import software.amazon.awssdk.services.dynamodb.model.AttributeValue

/**
 * The real spec, graph and helper services over in-memory stores: agents and
 * their steps, the helper library and instructions, per account. Every write
 * is counted, so a test can check that nothing was written.
 */
class AgentSpecFixture(customerTools: CustomerToolsRepository? = null, instructionAccess: InstructionAccess? = null) {

    val graphs = linkedMapOf<String, Map<String, AttributeValue>>()
    val nodes = mutableMapOf<String, MutableList<Map<String, AttributeValue>>>()
    val helpers = linkedMapOf<Pair<String, String>, Helper>()
    val instructions = mutableListOf<Instruction>()
    var writes = 0
        private set

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    val graphRepo = mockk<GraphRepository>(relaxed = true).also { repo ->
        coEvery { repo.createCustomerGraphNode(any(), any(), any(), any(), any()) } answers {
            writes++
            nodes.getOrPut(firstArg()) { mutableListOf() } += mapOf(
                "customerId" to s(firstArg()), "nodeId" to s(secondArg()), "nodeType" to s(thirdArg()),
                "name" to s(arg(3)), "config" to s(arg(4)),
            )
        }
        coEvery {
            repo.createCustomerGraph(
                customerId = any(), graphId = any(), name = any(), isDefault = any(), nodeIds = any(),
                edges = any(), entryPoint = any(), maxIterations = any(), layout = anyNullable(), category = anyNullable(),
                inputName = anyNullable(),
            )
        } answers {
            writes++
            val graphId = secondArg<String>()
            graphs[graphId] = mapOf(
                "customerId" to s(firstArg()),
                "graphId" to s(graphId),
                "name" to s(thirdArg()),
                "isDefault" to AttributeValue.builder().bool(arg(3)).build(),
                "nodeIds" to AttributeValue.builder().l(arg<List<String>>(4).map(::s)).build(),
                "edges" to s(arg(5)),
                "entryPoint" to s(arg(6)),
                "maxIterations" to AttributeValue.builder().n(arg<Int>(7).toString()).build(),
            ) + (arg<String?>(9)?.let { mapOf("category" to s(it)) } ?: emptyMap()) +
                (arg<String?>(10)?.let { mapOf("inputName" to s(it)) } ?: emptyMap())
        }
        coEvery {
            repo.createCustomerGraphIfAbsent(
                customerId = any(), graphId = any(), name = any(), isDefault = any(), nodeIds = any(),
                edges = any(), entryPoint = any(), maxIterations = any(), layout = anyNullable(), category = anyNullable(),
                inputName = anyNullable(),
            )
        } answers {
            val graphId = secondArg<String>()
            if (graphId in graphs) return@answers false
            writes++
            graphs[graphId] = graphItem(firstArg(), graphId, thirdArg(), arg(4), arg(5), arg(6), arg(7), arg(9), arg(10))
            true
        }
        coEvery {
            repo.updateCustomerGraph(
                graphId = any(), name = any(), isDefault = any(), nodeIds = any(), edges = any(), entryPoint = any(),
                maxIterations = any(), layout = anyNullable(), category = anyNullable(), inputName = anyNullable(),
            )
        } answers {
            writes++
            val graphId = firstArg<String>()
            val stored = graphs.getValue(graphId)
            val owner = stored["customerId"]!!.s()
            val inputName = arg<String?>(9).let { if (it == null) stored["inputName"]?.s() else it.ifEmpty { null } }
            graphItem(owner, graphId, secondArg(), arg(3), arg(4), arg(5), arg(6), arg(8), inputName).also { graphs[graphId] = it }
        }
        coEvery { repo.getCustomerGraph(any()) } answers { graphs[firstArg()] }
        coEvery { repo.setGraphTemplate(any(), any()) } answers {
            graphs.computeIfPresent(firstArg()) { _, g -> g + ("template" to s(secondArg())) }
            Unit
        }
        coEvery { repo.deleteCustomerGraph(any()) } answers { graphs.remove(firstArg<String>()) }
        coEvery { repo.updateCustomerGraphNode(any(), any(), any(), any()) } answers {
            writes++
            val id = firstArg<String>()
            var updated: Map<String, AttributeValue> = emptyMap()
            nodes.values.forEach { list ->
                val i = list.indexOfFirst { it["nodeId"]?.s() == id }
                if (i >= 0) {
                    list[i] = list[i] + mapOf("nodeType" to s(secondArg()), "name" to s(thirdArg()), "config" to s(arg(3)))
                    updated = list[i]
                }
            }
            updated
        }
        coEvery { repo.deleteCustomerGraphNode(any()) } answers {
            nodes.values.forEach { list -> list.removeAll { it["nodeId"]?.s() == firstArg<String>() } }
        }
        coEvery { repo.listCustomerGraphs(any()) } answers { graphs.values.filter { it["customerId"]?.s() == firstArg<String>() } }
        coEvery { repo.listCustomerGraphNodes(any()) } answers { nodes[firstArg()].orEmpty().toList() }
        coEvery { repo.getCustomerGraphNodes(any()) } answers {
            val ids = firstArg<Collection<String>>().toSet()
            nodes.values.flatten().filter { it["nodeId"]?.s() in ids && !it.containsKey("deletedAt") }
        }
        coEvery { repo.listCustomerGraphsOrThrow(any()) } answers { graphs.values.filter { it["customerId"]?.s() == firstArg<String>() } }
        coEvery { repo.listCustomerGraphNodesOrThrow(any()) } answers { nodes[firstArg()].orEmpty().toList() }
    }

    private fun graphItem(
        owner: String, graphId: String, name: String, nodeIds: List<String>, edges: String, entryPoint: String,
        maxIterations: Int, category: String?, inputName: String? = null,
    ) = mapOf(
        "customerId" to s(owner),
        "graphId" to s(graphId),
        "name" to s(name),
        "isDefault" to AttributeValue.builder().bool(false).build(),
        "nodeIds" to AttributeValue.builder().l(nodeIds.map(::s)).build(),
        "edges" to s(edges),
        "entryPoint" to s(entryPoint),
        "maxIterations" to AttributeValue.builder().n(maxIterations.toString()).build(),
    ) + (category?.let { mapOf("category" to s(it)) } ?: emptyMap()) +
        (inputName?.let { mapOf("inputName" to s(it)) } ?: emptyMap())

    val helperRepo = mockk<HelperRepository>().also { repo ->
        coEvery { repo.listHelpers(any()) } answers { helpers.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.getHelper(any(), any()) } answers { helpers[firstArg<String>() to secondArg<String>()] }
        coEvery { repo.putHelper(any(), any()) } answers {
            writes++
            helpers[firstArg<String>() to secondArg<Helper>().id] = secondArg()
        }
        coEvery { repo.deleteHelper(any(), any()) } answers { helpers.remove(firstArg<String>() to secondArg<String>()) }
    }

    val instructionRepo = mockk<InstructionRepository>(relaxed = true).also { repo ->
        coEvery { repo.getLatestInstructionVersion(any()) } answers {
            instructions.filter { it.id == firstArg<String>() }.maxOfOrNull { it.version ?: 1 }
        }
        coEvery { repo.getInstruction(any(), any()) } answers {
            instructions.firstOrNull { it.id == firstArg<String>() && it.version == secondArg<Int>() }
        }
        coEvery { repo.getInstructionsByCreator(any()) } answers { instructions.filter { it.creator == firstArg<String>() } }
    }

    val instructionService = mockk<InstructionService>().also { svc ->
        coEvery { svc.createInstruction(any(), any(), any(), any(), any(), any(), any(), any(), any(), any()) } answers {
            writes++
            val owner = firstArg<String>()
            val existing = arg<String?>(3)
            val id = existing ?: "INS-${instructions.size + 1}"
            val version = (instructions.filter { it.id == id }.maxOfOrNull { it.version ?: 1 } ?: 0) + 1
            instructions += Instruction(id = id, creator = owner, name = secondArg(), instructions = thirdArg(), version = version)
            InstructionResponse(id = id, version = version, name = secondArg(), instruction = thirdArg())
        }
    }

    private val mapRepo = mockk<RequestAgentMapRepository>(relaxed = true).also { repo ->
        coEvery { repo.listMapEntries(any()) } returns emptyList()
    }

    val helperService = HelperService(helperRepo, graphRepo, instructionRepo, instructionAccess)
    /** Commits apply to [graphs] and [nodes], and count as writes. */
    val versionStore = FakeVersionStore(graphs, nodes, onCommit = { writes++ })

    val testRuns = mockk<com.genflowly.repository.AgentTestRunRepository>(relaxed = true)
    val graphService = GraphService(graphRepo, instructionRepo, mapRepo, mockk(relaxed = true), helperService,
        customerToolsRepository = customerTools, versions = versionStore.repo, testRuns = testRuns, instructionAccess = instructionAccess)
    val specService = AgentSpecService(graphService, helperService, instructionRepo, instructionService)

    /** Puts a helper straight into an account's library. */
    fun addHelper(owner: String, helper: Helper) {
        helpers[owner to helper.id] = helper
    }

    fun addInstruction(owner: String, id: String, name: String, text: String, version: Int = 1) {
        instructions += Instruction(id = id, creator = owner, name = name, instructions = text, version = version)
    }
}
