package com.genflowly.service

import com.genflowly.DynamoDBConstants.CUSTOMER_AGENT_USAGE_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPHS_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_GRAPH_NODES_TABLE
import com.genflowly.DynamoDBConstants.CUSTOMER_ID_KEY
import com.genflowly.DynamoDBConstants.GRAPH_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_CONFIG_KEY
import com.genflowly.DynamoDBConstants.NODE_ID_KEY
import com.genflowly.DynamoDBConstants.NODE_TYPE_KEY
import com.genflowly.DynamoDBConstants.SYSTEM_GRAPH_OWNER
import com.genflowly.config.ConversationLimits
import com.genflowly.config.ConversationReads
import com.genflowly.contract.DynamoDbLocal
import com.genflowly.messages.AgentMessage
import com.genflowly.messages.ListRefusedException
import com.genflowly.messages.ServerMessage
import com.genflowly.models.Instruction
import com.genflowly.repository.GraphRepository
import io.mockk.mockk
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonArray
import mu.KotlinLogging
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Tag

/** A customer makes as many agents as they like, each with 350 KB of steps: what a list and an export of them may take. */
@Tag("contract")
class AgentListLimitsTest {
    private val mib = 1024L * 1024
    private val ddb = DynamoDbLocal.client
    private val graphs = GraphRepository(ddb, KotlinLogging.logger("AgentListLimitsTest"))
    private val reads = ConversationReads(ConversationLimits(readHeapBytes = 2 * mib, wait = 50.milliseconds))
    private val lists = ItemLists(ddb, reads)
    private val service = GraphService(graphs, lists.instructionRepository, mockk(relaxed = true), mockk(relaxed = true), reads = reads)
    private val specs = AgentSpecService(service, mockk(relaxed = true), lists.instructionRepository, lists.instructions, reads = reads)

    private val ada = "CU-ada"
    private val bob = "CU-bob"

    @BeforeEach
    fun setUp() {
        ItemLists.recreateTables()
        DynamoDbLocal.recreate(CUSTOMER_GRAPHS_TABLE, CUSTOMER_GRAPH_NODES_TABLE, CUSTOMER_AGENT_USAGE_TABLE)
    }

    private suspend fun agent(id: String, owner: String = ada, promptBytes: Int = 100, instructions: List<String> = listOf("")) {
        val nodes = instructions.mapIndexed { i, instruction ->
            val config = """{"output_key":"generated_response","input_template":"${"p".repeat(promptBytes)}"${if (instruction.isEmpty()) "" else ",\"instruction_id\":\"$instruction\""}}"""
            "NOD-$id-$i".also { graphs.createCustomerGraphNode(owner, it, "RESPONSE_GENERATOR", "Step $i", config) }
        }
        graphs.createCustomerGraph(owner, id, "Agent $id", isDefault = false, nodeIds = nodes, edges = """{"edges":[]}""", entryPoint = nodes.first(), category = "CONVERSATION")
    }

    private fun refused(message: ServerMessage, block: suspend () -> Unit) {
        val e = assertFailsWith<ListRefusedException> { runBlocking { block() } }
        assertEquals(413 to message, e.status.value to e.serverMessage)
        assertEquals(0L, reads.inUse, "a refused answer holds nothing")
    }

    @Test
    fun `a customer's agents are listed whole within the limit, and past it refused with a code`() = runBlocking<Unit> {
        repeat(3) { agent("GRP-$it", promptBytes = 200_000) }
        // Another customer's take nothing of it.
        repeat(6) { agent("GRP-bob-$it", owner = bob, promptBytes = 200_000) }
        agent("GRP-system", owner = SYSTEM_GRAPH_OWNER)

        val listed = service.getCustomerAgents(ada).agents
        assertEquals(setOf("GRP-0", "GRP-1", "GRP-2", "GRP-system"), listed.map { it.graphId }.toSet())
        assertEquals(setOf(200_000 + """{"output_key":"generated_response","input_template":""}""".length), listed.filterNot { it.isSystem }.map { it.nodes.single().config.length }.toSet())

        refused(AgentMessage.AGENTS_TOO_LARGE) { service.getCustomerAgents(bob) }
        assertEquals("GRP-bob-1", service.getAgent(bob, "GRP-bob-1").graphId, "each still opens on its own")
    }

    @Test
    fun `an agent whose instructions are too large together is refused as an export, and one step naming the same is not`() = runBlocking<Unit> {
        val names = List(5) { "INS-$it" }
        names.forEach { lists.instructionRepository.saveInstruction(Instruction(it, ada, "Name of $it", "x".repeat(200_000), 1)) }
        agent("GRP-many", instructions = names)
        agent("GRP-same", instructions = List(5) { names.first() })

        assertEquals(1, specs.export(ada, "GRP-same").getValue("instructions").jsonArray.size)
        assertEquals(0L, reads.inUse)
        refused(AgentMessage.AGENT_EXPORT_TOO_LARGE) { specs.export(ada, "GRP-many") }
    }

    @Test
    fun `what needs an agent's name or a step's type doesn't fetch the rest`() = runBlocking<Unit> {
        agent("GRP-1", promptBytes = 5_000)
        agent("GRP-2", owner = bob)

        val names = graphs.graphPages(ada, GRAPH_ID_KEY).toList().flatten()
        assertEquals(listOf(setOf(GRAPH_ID_KEY)), names.map { it.keys - "deletedAt" })
        val types = graphs.nodeTypes(listOf("NOD-GRP-1-0", "NOD-GRP-2-0", "NOD-none", "", "x".repeat(3_000)))
        assertEquals(mapOf("NOD-GRP-1-0" to ada, "NOD-GRP-2-0" to bob), types.associate { it.getValue(NODE_ID_KEY).s() to it.getValue(CUSTOMER_ID_KEY).s() })
        assertEquals(listOf(false, false), types.map { NODE_CONFIG_KEY in it })
        assertEquals(setOf("RESPONSE_GENERATOR"), types.map { it.getValue(NODE_TYPE_KEY).s() }.toSet())
    }

    @Test
    fun `a step of another customer's has no type for the caller, one of System's has`() = runBlocking<Unit> {
        agent("GRP-1")
        agent("GRP-2", owner = bob)
        agent("GRP-3", owner = SYSTEM_GRAPH_OWNER)

        assertEquals(setOf("NOD-GRP-1-0", "NOD-GRP-3-0"), service.storedNodeTypes(ada, listOf("NOD-GRP-1-0", "NOD-GRP-2-0", "NOD-GRP-3-0")).keys)
    }

    @Test
    fun `a deleted agent and a deleted step are in none of the lists`() = runBlocking<Unit> {
        agent("GRP-1")
        agent("GRP-2")
        graphs.deleteCustomerGraph("GRP-1")
        graphs.deleteCustomerGraphNode("NOD-GRP-1-0")

        assertEquals(listOf("GRP-2"), service.getCustomerAgents(ada).agents.map { it.graphId })
        assertEquals(listOf("GRP-2"), graphs.graphPages(ada, GRAPH_ID_KEY).toList().flatten().map { it.getValue(GRAPH_ID_KEY).s() })
        assertEquals(emptyList(), graphs.nodeTypes(listOf("NOD-GRP-1-0")))
    }
}
