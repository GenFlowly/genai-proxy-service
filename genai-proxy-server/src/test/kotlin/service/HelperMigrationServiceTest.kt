package com.genflowly.service

import com.genflowly.models.api.Helper
import com.genflowly.repository.GraphRepository
import com.genflowly.repository.HelperRepository
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Moving inline helper profiles into the library: one row per (name, config)
 * per account, a different config under a taken name gets " (2)", the
 * answering LLM steps list the ids and the Tools steps lose their inline
 * profiles. A dry run writes nothing; a second run finds nothing to move.
 */
class HelperMigrationServiceTest {

    private fun s(v: String) = AttributeValue.builder().s(v).build()

    /** Live node rows by id, mutated by updateCustomerGraphNode like the real table. */
    private val nodes = mutableMapOf<String, Map<String, AttributeValue>>()
    private val helpers = mutableMapOf<Pair<String, String>, Helper>()

    private val graphRepo = mockk<GraphRepository>().also { repo ->
        coEvery { repo.scanLiveGraphNodesOfType("TOOL_EXECUTOR") } answers {
            nodes.values.filter { it["nodeType"]?.s() == "TOOL_EXECUTOR" }
        }
        coEvery { repo.listCustomerGraphNodes(any()) } answers { nodes.values.filter { it["customerId"]?.s() == firstArg() } }
        coEvery { repo.listCustomerGraphs("CU1") } returns listOf(
            graph("GR1", "Simple", "A1", "T1"),
            graph("GR2", "Reviewed", "A2", "T2"),
            graph("GR3", "Plain", "A3"),
        )
        coEvery { repo.updateCustomerGraphNode(any(), any(), any(), any()) } answers {
            val id = firstArg<String>()
            nodes[id] = nodes.getValue(id) + ("config" to s(arg(3)))
            nodes.getValue(id)
        }
    }
    private val helperRepo = mockk<HelperRepository>().also { repo ->
        coEvery { repo.listHelpers(any()) } answers { helpers.filterKeys { it.first == firstArg<String>() }.values.toList() }
        coEvery { repo.putHelper(any(), any()) } answers { helpers[firstArg<String>() to secondArg<Helper>().id] = secondArg() }
    }
    private val helperService = HelperService(helperRepo, graphRepo, mockk(relaxed = true))
    private val migration = HelperMigrationService(graphRepo, helperRepo, helperService, mockk(relaxed = true))

    private fun graph(id: String, name: String, vararg nodeIds: String) = mapOf(
        "graphId" to s(id), "name" to s(name), "customerId" to s("CU1"),
        "nodeIds" to AttributeValue.builder().l(nodeIds.map { s(it) }).build(),
    )

    private fun node(id: String, type: String, config: String) {
        nodes[id] = mapOf("nodeId" to s(id), "nodeType" to s(type), "name" to s(id), "customerId" to s("CU1"), "config" to s(config))
    }

    private val checkerA = """{"name":"checker","description":"checks","model":"gpt-5.4-nano","tools":["web_search","spawn_agent"],"max_iterations":4,"subagents":[{"name":"deep"}]}"""
    private val checkerB = """{"name":"checker","description":"checks differently","tools":["web_search"]}"""

    init {
        node("A1", "RESPONSE_GENERATOR", """{"output_key":"generated_response"}""")
        node("T1", "TOOL_EXECUTOR", """{"tools":["spawn_agent"],"subagents":[$checkerA]}""")
        node("A2", "RESPONSE_GENERATOR", """{"output_key":"generated_response","helperIds":["HLP_REVIEWER"]}""")
        node("T2", "TOOL_EXECUTOR", """{"tools":["spawn_agent"],"subagents":[$checkerA,$checkerB,{"name":"Reviewer","description":"mine"}]}""")
        node("A3", "RESPONSE_GENERATOR", """{"output_key":"generated_response"}""")
    }

    private fun config(id: String) = Json.parseToJsonElement(nodes.getValue(id)["config"]!!.s()).jsonObject

    @Test
    fun `a dry run reports every agent, helper and merge and writes nothing`() = runTest {
        val report = migration.migrate(apply = false)

        val account = report.accounts.single()
        assertEquals("CU1", account.customerId)
        assertEquals(listOf("checker", "checker (2)", "Reviewer (2)"), account.helpersCreated.map { it.name })
        assertEquals(listOf("Simple", "Reviewed"), account.helpersCreated[0].fromAgents)
        assertEquals(listOf("GR1", "GR2"), account.agents.map { it.agentId })
        assertEquals(listOf("A2"), account.agents[1].llmSteps)
        assertEquals(4, account.agents[1].helperIds.size)
        assertTrue(account.agents.all { "HLP_GENERAL" in it.helperIds })
        assertTrue(helpers.isEmpty())
        coVerify(exactly = 0) { graphRepo.updateCustomerGraphNode(any(), any(), any(), any()) }
    }

    @Test
    fun `apply writes the library and swaps inline profiles for helperIds, and a rerun changes nothing`() = runTest {
        val report = migration.migrate(apply = true)
        val created = report.accounts.single().helpersCreated

        assertEquals(3, helpers.size)
        val checker = helpers.values.single { it.name == "checker" }
        assertEquals(listOf("web_search"), checker.tools)
        assertEquals(4, checker.maxRounds)
        assertEquals(listOf(checker.id, "HLP_GENERAL"), config("A1").getValue("helperIds").jsonArray.map { it.jsonPrimitive.content })
        val a2 = config("A2").getValue("helperIds").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(listOf("HLP_REVIEWER") + created.map { it.id } + "HLP_GENERAL", a2)
        assertFalse(config("T1").containsKey("subagents"))
        assertFalse(config("T2").containsKey("subagents"))
        assertFalse(config("A3").containsKey("helperIds"))

        val again = migration.migrate(apply = true)
        assertTrue(again.accounts.isEmpty())
        assertEquals(3, helpers.size)
    }

    @Test
    fun `the general helper comes along wherever spawn_agent offered it`() = runTest {
        node("T1", "TOOL_EXECUTOR", """{"subagents":[$checkerB]}""")
        // "General" never stood in for the built-in: names match exactly at run time.
        node("T2", "TOOL_EXECUTOR", """{"tools":["spawn_agent"],"subagents":[{"name":"General","description":"mine"}]}""")

        val agents = migration.migrate(apply = false).accounts.single().agents

        assertFalse("HLP_GENERAL" in agents.single { it.agentId == "GR1" }.helperIds)
        assertTrue("HLP_GENERAL" in agents.single { it.agentId == "GR2" }.helperIds)
    }

    @Test
    fun `an agent whose own helper is named general is left as it is and reported`() = runTest {
        node("T2", "TOOL_EXECUTOR", """{"tools":["spawn_agent"],"subagents":[{"name":"general","description":"mine"}]}""")

        val account = migration.migrate(apply = true).accounts.single()

        assertEquals(listOf(SkippedHelper("general", SkippedHelper.STANDS_IN_FOR_GENERAL)), account.skipped.single { it.agentId == "GR2" }.helpers)
        assertTrue(config("T2").containsKey("subagents"))
        assertEquals(listOf("HLP_REVIEWER"), config("A2").getValue("helperIds").jsonArray.map { it.jsonPrimitive.content })
    }

    @Test
    fun `a helper the library would leave with no tools is left as it is`() = runTest {
        node("T1", "TOOL_EXECUTOR", """{"tools":["spawn_agent"],"subagents":[{"name":"recall","description":"d","tools":["search_memories","spawn_agent"]}]}""")

        val account = migration.migrate(apply = false).accounts.single()

        assertEquals(listOf(SkippedHelper("recall", SkippedHelper.TOOLS_LOST, listOf("search_memories", "spawn_agent"))),
            account.skipped.single { it.agentId == "GR1" }.helpers)
    }

    @Test
    fun `an agent whose helper uses the owner's own tools is left as it is and reported`() = runTest {
        node("T1", "TOOL_EXECUTOR", """{"tools":["spawn_agent"],"subagents":[{"name":"crm","description":"looks up","tools":["web_search","my_crm"]}]}""")

        val account = migration.migrate(apply = true).accounts.single()

        assertEquals(listOf("GR1"), account.skipped.map { it.agentId })
        assertEquals(listOf(SkippedHelper("crm", SkippedHelper.TOOLS_LOST, listOf("my_crm"))), account.skipped.single().helpers)
        assertEquals(listOf("GR2"), account.agents.map { it.agentId })
        assertTrue(config("T1").containsKey("subagents"))
        assertFalse(config("A1").containsKey("helperIds"))
    }
}
