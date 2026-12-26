package com.genflowly.service

import com.genflowly.models.AgentInputName
import com.genflowly.models.api.CreateGraphAgentRequest
import com.genflowly.models.api.EditorGraph
import com.genflowly.models.api.EditorGraphNode
import com.genflowly.models.api.Helper
import com.genflowly.models.api.NewAgentNode
import kotlinx.coroutines.test.runTest
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Agent specs: export → import → export is stable, YAML and JSON make the
 * same agent, an invalid spec writes nothing and reports every issue on its
 * line, and import reuses or creates helpers and instructions.
 */
class AgentSpecServiceTest {

    private val f = AgentSpecFixture()
    private val specs get() = f.specService

    private val fixture = """
        specVersion: 1
        name: Vendor check
        category: conversation
        maxRounds: 12
        steps:
          - id: memory
            type: MEMORY
            name: Memory
            config:
              max_memories: 20
          - id: per_vendor
            type: FOR_EACH
            name: Per vendor
            items:
              - { vendor: openai, model: gpt-5.4-nano }
              - { vendor: xai, model: grok-4.3 }
            saves: answers
            steps:
              - id: answer
                type: GENERATION
                name: Answer
                config:
                  instruction_id: careful
                  output_key: answer
                  input_template: "{original_query}"
                  tools: [web_search]
          - id: agent
            type: RESPONSE_GENERATOR
            name: Agent
            config:
              output_key: generated_response
              input_template: |-
                Question: {original_query}
                Answers: {answers}
              harness_prompt: |
                Search before answering.
                Cite every source.
              tools: [web_search, spawn_agent]
              helperIds: [reviewer, fact-checker]
        routes:
          - { from: START, to: memory }
          - { from: memory, to: per_vendor }
          - { from: per_vendor, to: agent }
          - { from: agent, to: END }
        helpers:
          - id: fact-checker
            name: Fact checker
            whenToUse: Use after drafting an answer with facts.
            model: xai/grok-4.3
            tools: [web_search]
            maxRounds: 6
        instructions:
          - id: careful
            name: Careful answers
            version: 1
            text: |-
              Answer carefully.
              Say when you are unsure.
    """.trimIndent()

    private suspend fun exportYaml(owner: String, graphId: String) = specs.render(specs.export(owner, graphId), "yaml")

    @Test
    fun `export, import and export again give the same spec`() = runTest {
        val first = specs.import("A", fixture, null, null).agent
        val exported = exportYaml("A", first.graphId)
        val second = specs.import("A", exported, "yaml", null)
        assertEquals(exported, exportYaml("A", second.agent.graphId))
        assertEquals(listOf("Fact checker"), second.helpersReused)
        assertEquals(listOf("Careful answers"), second.instructionsReused)
        assertTrue(second.helpersCreated.isEmpty() && second.instructionsCreated.isEmpty())
    }

    @Test
    fun `the person's message keeps the agent's name through export and import, on one line of at most 40 characters`() = runTest {
        val named = fixture.replace("maxRounds: 12\n", "maxRounds: 12\ninputName: \"  User\n question  \"\n")
        val first = specs.import("A", named, null, null).agent
        assertEquals("User question", first.inputName)
        val exported = exportYaml("A", first.graphId)
        assertTrue("maxRounds: 12\ninputName: User question\nsteps:" in exported, exported)
        assertEquals("User question", specs.import("A", exported, "yaml", null).agent.inputName)

        val long = specs.import("A", fixture.replace("maxRounds: 12\n", "maxRounds: 12\ninputName: ${"x".repeat(60)}\n"), null, null).agent
        assertEquals("x".repeat(AgentInputName.MAX), long.inputName)

        val unnamed = specs.import("A", fixture, null, null).agent
        assertNull(unnamed.inputName)
        assertFalse("inputName" in exportYaml("A", unnamed.graphId))
    }

    @Test
    fun `the Code view's spec carries the editor's name for the person's message, and applying it gives it back`() = runTest {
        val first = specs.import("A", fixture, null, null).agent
        val graph = EditorGraph(
            name = first.name, maxIterations = first.maxIterations, inputName = "Request", entryPoint = first.entryPoint,
            edges = first.edges, nodes = first.nodes.map { EditorGraphNode(it.nodeId, it.nodeType, it.name, it.config) },
        )
        val shown = specs.specOf("A", graph)
        val text = specs.render(shown.spec, "yaml")
        assertTrue("inputName: Request" in text, text)
        assertEquals("Request", specs.validate("A", text, "yaml", shown.stepIds).graph?.inputName)
    }

    @Test
    fun `an unsaved draft is checked like a saved agent - a judge after a For each sees its results by the editor's ids`() = runTest {
        val draft = EditorGraph(
            name = "Judge draft", maxIterations = 10, entryPoint = "new-1",
            edges = """{"edges":[{"from":"new-1","to":"new-3"},{"from":"new-3","to":"new-4"},{"from":"new-4","to":"__end__"}]}""",
            nodes = listOf(
                EditorGraphNode("new-1", "FOR_EACH", "Each vendor",
                    """{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],"steps":["new-2"],"saves":"results","blind":"results_blind"}"""),
                EditorGraphNode("new-2", "GENERATION", "Answer", """{"output_key":"answer"}"""),
                EditorGraphNode("new-3", "QUERY_ANALYZER", "Judge", """{"output_key":"verdict"}"""),
                EditorGraphNode("new-4", "RESPONSE_GENERATOR", "Report", """{"output_key":"generated_response","input_template":"{verdict}"}"""),
            ),
        )

        val check = specs.checkDraft("A", draft)

        assertTrue(check.valid, check.issues.toString())
        val judge = check.readableKeys.getValue("new-3").map { it.key }
        assertTrue(judge.containsAll(listOf("results", "results_blind", "results_blind_key")), judge.toString())
        assertTrue("verdict" in check.readableKeys.getValue("new-4").map { it.key })
        assertEquals(0, f.writes)
    }

    @Test
    fun `the export reads like the editor - no ids, the tool loop as the step's tools, routes from START to END`() = runTest {
        val agent = specs.import("A", fixture, null, null).agent
        val spec = specs.export("A", agent.graphId)
        val text = specs.render(spec, "yaml")
        assertFalse(Regex("""\b(NOD|GRP|HLP|INS-)[A-Z0-9]""").containsMatchIn(text), text)
        assertEquals(listOf("memory", "per_vendor", "agent"), spec["steps"]!!.jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content })
        val agentStep = spec["steps"]!!.jsonArray[2].jsonObject
        assertEquals(listOf("web_search", "spawn_agent"), agentStep["config"]!!.jsonObject["tools"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(listOf("reviewer", "fact-checker"), agentStep["config"]!!.jsonObject["helperIds"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertTrue("- { from: agent, to: END }" in text, text)
        assertTrue("  - { vendor: openai, model: gpt-5.4-nano }" in text, text)
        assertTrue("harness_prompt: |\n        Search before answering.\n        Cite every source.\n" in text, text)
        // The stored agent has its Tools step back, wired as the editor wires it.
        val stored = f.graphService.getAgent("A", agent.graphId)
        val tools = stored.nodes.single { it.nodeType == "TOOL_EXECUTOR" }
        assertEquals("""{"tools":[]}""", tools.config)
        val agentNode = stored.nodes.single { it.name == "Agent" }
        assertTrue(""""builtin":"${tools.nodeId}","caller":"__end__","none":"__end__"""" in stored.edges, stored.edges)
        assertTrue(""""from":"${tools.nodeId}","to":"${agentNode.nodeId}"""" in stored.edges, stored.edges)
    }

    @Test
    fun `YAML and JSON of the same spec make the same agent`() = runTest {
        val json = AgentSpecFormat.toJson(AgentSpecFormat.parse(fixture, "yaml").root.jsonObject)
        val fromYaml = specs.import("A", fixture, "yaml", null).agent
        val fromJson = specs.import("B", json, null, null).agent
        assertEquals(exportYaml("A", fromYaml.graphId), exportYaml("B", fromJson.graphId))
        assertEquals(specs.export("A", fromYaml.graphId), AgentSpecFormat.parse(specs.render(specs.export("A", fromYaml.graphId), "json"), "json").root)
    }

    @Test
    fun `an invalid spec writes nothing and every issue comes back on its line`() = runTest {
        val broken = """
            specVersion: 1
            name: Claim check
            steps:
              - id: extract
                type: GENERATION
                name: Extract
                config:
                  instruction_id: careful
                  output_key: claims
                  helperIds: [nobody]
              - id: report
                type: RESPONSE_GENERATOR
                name: Report
                config: { output_key: generated_response, input_template: "{claims} {verdicts}" }
            routes:
              - { from: START, to: extract }
              - { from: extract, to: report }
              - { from: report, to: END }
              - { from: report, to: nowhere }
            helpers:
              - id: checker
                name: Checker
                whenToUse: Checks claims.
                tools: [spawn_agent]
            instructions:
              - id: careful
                name: Careful answers
                text: Answer carefully.
        """.trimIndent()
        val e = assertFailsWith<AgentSpecInvalidException> { specs.import("A", broken, null, null) }
        assertEquals(0, f.writes)
        fun lineOf(part: String) = e.issues.single { part in it.message }.line
        assertEquals(10, lineOf("lists helper 'nobody'"), e.issues.toString())
        assertEquals(19, lineOf("goes to 'nowhere'"), e.issues.toString())
        assertEquals(21, lineOf("can't use spawn_agent"), e.issues.toString())
        // The checker's own rules come back too, in the spec's words, on the step's config line.
        val reads = e.issues.single { it.stepId == "report" && "verdicts" in it.message }
        assertEquals(14, reads.line, e.issues.toString())
        assertTrue(e.issues.none { "__s" in it.message }, e.issues.toString())

        val check = specs.validate("A", broken, null)
        assertFalse(check.valid)
        assertEquals(e.issues, check.issues)
    }

    @Test
    fun `a YAML syntax error has its line`() = runTest {
        val check = specs.validate("A", "specVersion: 1\nname: x\nsteps:\n  - id: a\n    type: [GENERATION\n", null)
        assertFalse(check.valid)
        assertEquals(6, check.issues.single().line)
    }

    @Test
    fun `spec issues carry their code and params, in the spec's words`() = runTest {
        val syntax = specs.validate("A", "specVersion: 1\nname: x\nsteps:\n  - id: a\n    type: [GENERATION\n", null).issues.single()
        assertEquals("AGENT_SPEC_NOT_YAML" to 6, syntax.code to syntax.line)
        assertEquals("The spec isn't valid YAML", syntax.message)

        val broken = """
            specVersion: 1
            name: Broken
            steps:
              - id: extract
                type: QUERY_ANALYZER
                config: { output_key: claims, input_template: "{original_query}" }
              - id: report
                type: RESPONSE_GENERATOR
                config: { output_key: generated_response, input_template: "{claims} {verdicts}" }
            routes:
              - { from: START, to: extract }
              - { from: extract, to: report }
              - { from: report, to: END }
              - { from: report, to: nowhere }
        """.trimIndent()
        val issues = specs.validate("A", broken, null).issues
        val route = issues.single { it.code == "AGENT_SPEC_ROUTE_TARGET_UNKNOWN" }
        assertEquals("Route from 'report' goes to 'nowhere': no step has that id.", route.message)
        assertEquals(mapOf("from" to "report", "target" to "nowhere"), route.params)
        assertEquals(14, route.line)
        // A checker issue names the spec's step id in its params too, not the node it stood for.
        val reads = issues.single { it.code == "AGENT_STEP_READS_UNWRITTEN" }
        assertEquals("Step 'report' reads 'verdicts', which no step writes.", reads.message)
        assertEquals(mapOf("stepId" to "report", "key" to "verdicts"), reads.params)
    }

    @Test
    fun `a missing instruction is created, an identical helper reused, a different one with the same name becomes Name (2)`() = runTest {
        f.addHelper("A", Helper(id = "HLPSAME", name = "Fact checker", description = "Use after drafting an answer with facts.",
            vendor = "xai", model = "grok-4.3", tools = listOf("web_search"), maxRounds = 6))
        val reused = specs.import("A", fixture, null, null)
        assertEquals(listOf("Fact checker"), reused.helpersReused)
        assertEquals(listOf("Careful answers"), reused.instructionsCreated)
        assertTrue(f.instructions.single().creator == "A")

        f.helpers.clear()
        f.addHelper("B", Helper(id = "HLPOTHER", name = "Fact checker", description = "Something else entirely."))
        val renamed = specs.import("B", fixture, null, null)
        assertEquals(listOf("Fact checker (2)"), renamed.helpersCreated)
        val agentStep = renamed.agent.nodes.single { it.name == "Agent" }
        val created = f.helpers.values.single { it.name == "Fact checker (2)" }
        assertTrue(created.id in agentStep.config, agentStep.config)
        assertTrue("HLP_REVIEWER" in agentStep.config, agentStep.config)
    }

    @Test
    fun `an instruction whose text matches an older version stays pinned to it`() = runTest {
        f.addInstruction("A", "INS-OLD", "Careful answers", "Answer carefully.\nSay when you are unsure.", version = 1)
        f.addInstruction("A", "INS-OLD", "Careful answers", "Answer carefully, v2.", version = 2)
        val imported = specs.import("A", fixture, null, null)
        assertEquals(listOf("Careful answers"), imported.instructionsReused)
        val answer = Json.parseToJsonElement(imported.agent.nodes.single { it.name == "Answer" }.config).jsonObject
        assertEquals("INS-OLD", answer["instruction_id"]!!.jsonPrimitive.content)
        assertEquals("1", answer["instruction_version"]!!.jsonPrimitive.content)
    }

    @Test
    fun `over-size and over-step-count specs are rejected`() = runTest {
        val big = fixture + "\n# " + "x".repeat(AgentSpecService.MAX_SPEC_BYTES)
        assertTrue(specs.validate("A", big, null).issues.single().message.contains("the most is 256 KB"))

        val steps = (1..201).joinToString("\n") { "  - { id: s$it, type: MEMORY }" }
        val many = "specVersion: 1\nname: Many\nsteps:\n$steps\nroutes:\n  - { from: START, to: s1 }\n"
        val issues = specs.validate("A", many, null).issues
        assertTrue(issues.any { it.message == "The spec has 201 steps; the most is 200." }, issues.toString())
        assertFailsWith<AgentSpecInvalidException> { specs.import("A", many, null, null) }
        assertEquals(0, f.writes)
    }

    @Test
    fun `import into a second account creates what it needs there`() = runTest {
        val original = specs.import("A", fixture, null, null).agent
        val exported = exportYaml("A", original.graphId)
        val writesBefore = f.writes
        val copy = specs.import("B", exported, null, null)
        assertEquals(listOf("Fact checker"), copy.helpersCreated)
        assertEquals(listOf("Careful answers"), copy.instructionsCreated)
        assertTrue(f.helpers.keys.any { it.first == "B" } && f.instructions.any { it.creator == "B" })
        assertTrue(f.writes > writesBefore)
        assertEquals(exported, exportYaml("B", copy.agent.graphId))
    }

    @Test
    fun `a legacy tool loop with no tools list exports the engine's default tools, which leave out generate_pdf`() = runTest {
        val legacy = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
            name = "Legacy default",
            maxIterations = 10,
            entryPoint = "a",
            edges = """{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a",""" +
                """"routes":{"builtin":"t","caller":"__end__","none":"__end__"},"condition_type":"tool_route"}]}""",
            nodes = listOf(
                NewAgentNode("a", "RESPONSE_GENERATOR", "Agent", """{"output_key":"generated_response","input_template":"{original_query}"}"""),
                NewAgentNode("t", "TOOL_EXECUTOR", "Tools", """{"max_web_searches":3}"""),
            ),
        ))
        val agentConfig = specs.export("A", legacy.graphId)["steps"]!!.jsonArray.single().jsonObject["config"]!!.jsonObject
        assertEquals(JsonArray(listOf(JsonPrimitive("web_search"), JsonPrimitive("search_knowledge_base"))), agentConfig["tools"])
    }

    @Test
    fun `a legacy tool loop exports as the answering step's tools and imports as its own list`() = runTest {
        val legacy = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
            name = "Legacy",
            maxIterations = 10,
            entryPoint = "a",
            edges = """{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a",""" +
                """"routes":{"builtin":"t","caller":"__end__","none":"__end__"},"condition_type":"tool_route"}]}""",
            nodes = listOf(
                NewAgentNode("a", "RESPONSE_GENERATOR", "Agent", """{"output_key":"generated_response","input_template":"{original_query}"}"""),
                // As older agents hold it: an empty inline helper list beside the tools.
                NewAgentNode("t", "TOOL_EXECUTOR", "Tools", """{"tools":["web_search","generate_pdf"],"max_web_searches":3,"similarity_threshold":0.9,"subagents":[]}"""),
            ),
        ))
        val spec = specs.export("A", legacy.graphId)
        val agentConfig = spec["steps"]!!.jsonArray.single().jsonObject["config"]!!.jsonObject
        assertEquals(JsonArray(listOf(JsonPrimitive("web_search"), JsonPrimitive("generate_pdf"))), agentConfig["tools"])
        assertEquals(JsonPrimitive(3), agentConfig["maxWebSearches"])
        assertEquals(JsonPrimitive(0.9), agentConfig["similarityThreshold"])

        val imported = specs.import("A", specs.render(spec, "yaml"), null, null).agent
        assertEquals("""{"tools":[]}""", imported.nodes.single { it.nodeType == "TOOL_EXECUTOR" }.config)
        assertEquals(spec, specs.export("A", imported.graphId))
    }

    @Test
    fun `a legacy tool loop's result size and hard search cap become the step's own and survive a round trip`() = runTest {
        val legacy = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
            name = "Legacy limits",
            maxIterations = 10,
            entryPoint = "a",
            edges = """{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a",""" +
                """"routes":{"builtin":"t","caller":"__end__","none":"__end__"},"condition_type":"tool_route"}]}""",
            nodes = listOf(
                NewAgentNode("a", "RESPONSE_GENERATOR", "Agent", """{"output_key":"generated_response","input_template":"{original_query}"}"""),
                NewAgentNode("t", "TOOL_EXECUTOR", "Tools", """{"tools":["web_search"],"max_tool_result_chars":600,"max_web_searches_hard":4}"""),
            ),
        ))
        val spec = specs.export("A", legacy.graphId)
        val agentConfig = spec["steps"]!!.jsonArray.single().jsonObject["config"]!!.jsonObject
        assertEquals(JsonPrimitive(600), agentConfig["maxToolResultChars"])
        assertEquals(JsonPrimitive(4), agentConfig["maxWebSearchesHard"])

        val imported = specs.import("A", specs.render(spec, "yaml"), null, null).agent
        val step = Json.parseToJsonElement(imported.nodes.single { it.nodeType == "RESPONSE_GENERATOR" }.config).jsonObject
        assertEquals(JsonPrimitive(600), step["maxToolResultChars"])
        assertEquals(JsonPrimitive(4), step["maxWebSearchesHard"])
        assertEquals("""{"tools":[]}""", imported.nodes.single { it.nodeType == "TOOL_EXECUTOR" }.config)
        assertEquals(spec, specs.export("A", imported.graphId))
    }

    @Test
    fun `a step's own run settings survive a round trip`() = runTest {
        val settings = """"max_tokens":20,"max_rounds":3,"max_turn_tokens":50000,"compaction_threshold_tokens":20000,""" +
            """"compaction_model":"gpt-5.4-nano","temperature":0.35,"maxToolResultChars":600,"maxWebSearches":2,"maxWebSearchesHard":4"""
        val text = """
            specVersion: 1
            name: Own settings
            steps:
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: {"output_key":"generated_response","input_template":"{original_query}","tools":["web_search"],$settings}
            routes:
              - { from: START, to: agent }
              - { from: agent, to: END }
        """.trimIndent()
        val imported = specs.import("A", text, null, null).agent
        val step = Json.parseToJsonElement(imported.nodes.single { it.nodeType == "RESPONSE_GENERATOR" }.config).jsonObject
        val wanted = Json.parseToJsonElement("{$settings}").jsonObject
        assertEquals(wanted, JsonObject(step.filterKeys { it in wanted }))
        val exported = specs.export("A", imported.graphId)
        assertEquals(exported, specs.export("A", specs.import("A", specs.render(exported, "yaml"), "yaml", null).agent.graphId))
    }

    @Test
    fun `a tool loop on a GENERATION step with no output name is the answering step's, also before another step`() = runTest {
        f.addInstruction("A", "INS-ANS", "Answers", "Answer well.", version = 1)
        val agent = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
            name = "Unnamed answer",
            maxIterations = 10,
            entryPoint = "a",
            edges = """{"edges":[{"from":"t","to":"a"},{"from":"b","to":"__end__"}],"conditional_edges":[{"from":"a",""" +
                """"routes":{"builtin":"t","caller":"__end__","none":"b"},"condition_type":"tool_route"}]}""",
            nodes = listOf(
                NewAgentNode("a", "GENERATION", "Agent", """{"instruction_id":"INS-ANS","input_template":"{original_query}"}"""),
                NewAgentNode("t", "TOOL_EXECUTOR", "Tools", """{"tools":["web_search"]}"""),
                NewAgentNode("b", "QUERY_ANALYZER", "Check", """{"output_key":"ready","input_template":"Answer: {generated_response}"}"""),
            ),
        ))
        val spec = specs.export("A", agent.graphId)
        val steps = spec["steps"]!!.jsonArray
        assertEquals(listOf("Agent", "Check"), steps.map { it.jsonObject["name"]!!.jsonPrimitive.content })
        assertEquals(JsonArray(listOf(JsonPrimitive("web_search"))), steps.first().jsonObject["config"]!!.jsonObject["tools"])

        val imported = specs.import("A", specs.render(spec, "yaml"), null, null).agent
        val agentNode = imported.nodes.single { it.name == "Agent" }
        assertTrue(""""from":"${agentNode.nodeId}",""" in imported.edges, imported.edges)
        assertTrue(""""caller":"__end__"""" in imported.edges, imported.edges)
    }

    @Test
    fun `a Tools step that isn't a plain loop stays a step`() = runTest {
        val agent = f.graphService.createGraphAgent("A", CreateGraphAgentRequest(
            name = "Shared tools",
            maxIterations = 10,
            entryPoint = "a",
            edges = """{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a",""" +
                """"condition_type":"tool_route","routes":{"builtin":"t","caller":"__end__","none":"__end__"}}]}""",
            nodes = listOf(
                NewAgentNode("a", "RESPONSE_GENERATOR", "Agent", """{"output_key":"generated_response"}"""),
                NewAgentNode("t", "TOOL_EXECUTOR", "Tools", """{"tools":["web_search"],"ask_before":["web_search"]}"""),
            ),
        ))
        val spec = specs.export("A", agent.graphId)
        assertEquals(listOf("agent", "tools"), spec["steps"]!!.jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content })
        val loop = spec["routes"]!!.jsonArray.map { it.jsonObject }.single { it["type"] != null }
        assertEquals("tool_route", loop["type"]!!.jsonPrimitive.content)
        assertEquals("tools", loop["builtin"]!!.jsonPrimitive.content)
        assertNull(loop["route"], loop.toString())
        val again = specs.import("A", specs.render(spec, "yaml"), null, null).agent
        assertEquals(spec, specs.export("A", again.graphId))
        assertFalse("condition_key" in again.edges, again.edges)
    }

    @Test
    fun `a route by value round-trips with its key and targets`() = runTest {
        val routed = """
            specVersion: 1
            name: Judge
            steps:
              - id: judge
                type: QUERY_ANALYZER
                name: Judge
                config: { output_key: verdict, input_template: "{original_query}" }
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query} {verdict}" }
              - id: fallback
                type: RESPONSE_GENERATOR
                name: Fallback
                config: { output_key: generated_response, input_template: "{original_query}" }
            routes:
              - { from: START, to: judge }
              - { from: judge, route: verdict, approved: agent, fixable: fallback }
              - { from: agent, to: END }
              - { from: fallback, to: END }
        """.trimIndent()
        val agent = specs.import("A", routed, null, null).agent
        val text = exportYaml("A", agent.graphId)
        assertTrue("  - { from: judge, route: verdict, approved: agent, fixable: fallback }\n" in text, text)
        assertNull(Regex("""type: value""").find(text))
        val again = specs.import("A", text, null, null).agent
        assertEquals(text, exportYaml("A", again.graphId))
    }

    private val routed = """
        specVersion: 1
        name: Judge
        steps:
          - id: judge
            type: QUERY_ANALYZER
            name: Judge
            config: { output_key: verdict, input_template: "{original_query}" }
          - id: check_verdict
            type: ROUTE
            name: Check the verdict
            config:
              paths:
                - { id: approved, key: verdict, op: is, value: approved }
                - { id: path_2, key: verdict, op: is_empty }
          - id: agent
            type: RESPONSE_GENERATOR
            name: Agent
            config: { output_key: generated_response, input_template: "{original_query} {verdict}" }
          - id: fallback
            type: RESPONSE_GENERATOR
            name: Fallback
            config: { output_key: generated_response, input_template: "{original_query}" }
        routes:
          - { from: START, to: judge }
          - { from: judge, to: check_verdict }
          - { from: check_verdict, type: rules, approved: agent, path_2: fallback, __default__: fallback }
          - { from: agent, to: END }
          - { from: fallback, to: END }
    """.trimIndent()

    @Test
    fun `a Route step round-trips with its paths in its config and a rules line without a key`() = runTest {
        val agent = specs.import("A", routed, null, null).agent
        val edge = Json.parseToJsonElement(agent.edges).jsonObject["conditional_edges"]!!.jsonArray.single().jsonObject
        assertEquals("rules", edge["condition_type"]!!.jsonPrimitive.content)
        assertFalse("condition_key" in edge, edge.toString())
        val route = agent.nodes.single { it.nodeType == "ROUTE" }
        assertEquals(Json.parseToJsonElement("""{"paths":[{"id":"approved","key":"verdict","op":"is","value":"approved"},""" +
            """{"id":"path_2","key":"verdict","op":"is_empty"}]}"""), Json.parseToJsonElement(route.config))

        val text = exportYaml("A", agent.graphId)
        assertTrue("  - { from: check_the_verdict, type: rules, approved: agent, path_2: fallback, __default__: fallback }\n" in text, text)
        assertTrue("    config:\n      paths:\n        - { id: approved, key: verdict, op: is, value: approved }\n" in text, text)
        assertFalse("route:" in text, text)
        val again = specs.import("A", text, null, null).agent
        assertEquals(text, exportYaml("A", again.graphId))
    }

    private val coder = """
        specVersion: 1
        name: Fix it
        category: conversation
        steps:
          - id: plan
            type: QUERY_ANALYZER
            name: Plan
            config:
              output_key: plan
              input_template: "{original_query}"
          - id: code
            type: CODING_AGENT
            name: Code
            config:
              agent: claude-code
              model: opus
              workspace: genai-proxy-service
              input_template: "Do this: {plan}"
              max_level: edit
              time_limit_minutes: 45
              output_key: fix_summary
          - id: answer
            type: RESPONSE_GENERATOR
            name: Answer
            config:
              output_key: generated_response
              input_template: "{fix_summary}"
        routes:
          - { from: START, to: plan }
          - { from: plan, to: code }
          - { from: code, to: answer }
          - { from: answer, to: END }
    """.trimIndent()

    private val approving = """
        specVersion: 1
        name: Email draft
        category: conversation
        steps:
          - id: draft
            type: RESPONSE_GENERATOR
            name: Draft
            config:
              output_key: generated_response
              input_template: "{original_query}"
          - id: approval
            type: APPROVAL
            name: Approval
            config:
              show: draft
              question: Send this email?
              send_back: draft
              max_rounds: 3
          - id: decline
            type: QUERY_ANALYZER
            name: Decline
            config:
              output_key: declined
              input_template: "Say it wasn't sent: {approval.note}"
        routes:
          - { from: START, to: draft }
          - { from: draft, to: approval }
          - { from: approval, type: approval, approved: END, changes: draft, not_approved: decline }
          - { from: decline, to: END }
    """.trimIndent()

    @Test
    fun `an Approval step round-trips, naming the steps it shows and sends back to by their spec ids`() = runTest {
        val agent = specs.import("A", approving, null, null).agent
        val draft = agent.nodes.single { it.name == "Draft" }
        val approval = agent.nodes.single { it.nodeType == "APPROVAL" }
        val config = Json.parseToJsonElement(approval.config).jsonObject
        assertEquals(draft.nodeId, config["show"]!!.jsonPrimitive.content)
        assertEquals(draft.nodeId, config["send_back"]!!.jsonPrimitive.content)
        val edge = Json.parseToJsonElement(agent.edges).jsonObject["conditional_edges"]!!.jsonArray.single().jsonObject
        assertEquals("approval", edge["condition_type"]!!.jsonPrimitive.content)
        assertFalse("condition_key" in edge, edge.toString())
        assertEquals(draft.nodeId, edge["routes"]!!.jsonObject["changes"]!!.jsonPrimitive.content)

        val text = exportYaml("A", agent.graphId)
        assertTrue("show: draft" in text && "send_back: draft" in text, text)
        assertTrue("  - { from: approval, type: approval, approved: END, changes: draft, not_approved: decline }\n" in text, text)
        val again = specs.import("A", text, null, null).agent
        assertEquals(text, exportYaml("A", again.graphId))
    }

    @Test
    fun `an Approval step naming a step the spec doesn't have is reported on its line`() = runTest {
        val bad = approving.replace("send_back: draft", "send_back: drafts")
        val refused = assertFailsWith<AgentSpecInvalidException> { specs.import("A", bad, null, null) }
        assertTrue(refused.issues.any { it.code == "AGENT_SPEC_APPROVAL_STEP_UNKNOWN" }, refused.issues.toString())
    }

    @Test
    fun `a Coding agent step round-trips with every setting`() = runTest {
        val agent = specs.import("A", coder, null, null).agent
        val code = agent.nodes.single { it.nodeType == "CODING_AGENT" }
        assertEquals("Code", code.name)
        assertEquals(
            Json.parseToJsonElement("""{"agent":"claude-code","model":"opus","workspace":"genai-proxy-service",""" +
                """"input_template":"Do this: {plan}","max_level":"edit","time_limit_minutes":45,"output_key":"fix_summary"}"""),
            Json.parseToJsonElement(code.config),
        )

        val text = exportYaml("A", agent.graphId)
        val again = specs.import("A", text, null, null).agent
        assertEquals(text, exportYaml("A", again.graphId))
        assertEquals(
            agent.nodes.map { Triple(it.nodeType, it.name, Json.parseToJsonElement(it.config)) },
            again.nodes.map { Triple(it.nodeType, it.name, Json.parseToJsonElement(it.config)) },
        )
        val json = specs.render(specs.export("A", agent.graphId), "json")
        assertEquals(text, exportYaml("A", specs.import("A", json, "json", null).agent.graphId))
    }

    @Test
    fun `a Coding agent step's bad settings are reported on its line`() = runTest {
        val issues = specs.validate("A", coder.replace("agent: claude-code", "agent: aider").replace("time_limit_minutes: 45", "time_limit_minutes: 90"), null).issues
        assertEquals(setOf("CODING_AGENT_UNKNOWN_AGENT", "AGENT_FLOW_SETTING_OUT_OF_RANGE"), issues.map { it.code }.toSet(), issues.toString())
        assertTrue(issues.all { it.stepId == "code" }, issues.toString())
    }

    @Test
    fun `a Route step's issues name it by its name, on its route line`() = runTest {
        val broken = routed.replace(", __default__: fallback }", " }")
        val issue = specs.validate("A", broken, null).issues.single()
        assertEquals("AGENT_ROUTE_OTHERWISE_MISSING", issue.code)
        assertEquals("Route “Check the verdict” needs an Otherwise path.", issue.message)
        assertEquals(mapOf("name" to "Check the verdict"), issue.params)
        assertEquals("check_verdict" to 26, issue.stepId to issue.line)

        val keyed = routed.replace("type: rules,", "route: verdict, type: rules,")
        assertTrue(specs.validate("A", keyed, null).valid)
        val unknownType = specs.validate("A", routed.replace("type: rules,", "type: regex,"), null).issues
        // Once, in the spec's words, on its line.
        assertEquals(26, unknownType.single { it.code == "AGENT_SPEC_ROUTE_TYPE_INVALID" }.line, unknownType.toString())
        assertTrue(unknownType.none { it.code == "AGENT_CONDITIONAL_EDGE_TYPE_INVALID" }, unknownType.toString())
    }

    @Test
    fun `an editor's unsaved graph renders as the saved agent's spec, with its step ids`() = runTest {
        val agent = specs.import("A", fixture, null, null).agent
        val graph = com.genflowly.models.api.EditorGraph(
            name = agent.name, category = agent.category, maxIterations = agent.maxIterations,
            entryPoint = agent.entryPoint, edges = agent.edges,
            nodes = agent.nodes.map { com.genflowly.models.api.EditorGraphNode(it.nodeId, it.nodeType, it.name, it.config) },
        )
        val rendered = specs.specOf("A", graph)
        assertEquals(specs.export("A", agent.graphId), rendered.spec)
        val agentNode = agent.nodes.single { it.name == "Agent" }
        val toolsNode = agent.nodes.single { it.nodeType == "TOOL_EXECUTOR" }
        assertEquals(agentNode.nodeId, rendered.stepIds["agent"])
        assertEquals(toolsNode.nodeId, rendered.stepIds["agent#tools"])
    }

    @Test
    fun `a code edit comes back as the editor's graph, keeping each step's node`() = runTest {
        val agent = specs.import("A", fixture, null, null).agent
        val exported = specs.render(specs.export("A", agent.graphId), "yaml")
        val stepIds = agent.nodes.associate { n ->
            val id = when (n.nodeType) { "TOOL_EXECUTOR" -> "agent#tools"; else -> AgentSpecService.slug(n.name, '_') }
            id to n.nodeId
        }
        val edited = exported.replace("    name: Agent\n", "    name: Main agent\n")
        val check = specs.validate("A", edited, "yaml", stepIds)
        assertTrue(check.valid, check.issues.toString())
        val graph = check.graph!!
        val main = graph.nodes.single { it.name == "Main agent" }
        assertEquals(agent.nodes.single { it.name == "Agent" }.nodeId, main.nodeId)
        assertEquals(agent.nodes.single { it.nodeType == "TOOL_EXECUTOR" }.nodeId, graph.nodes.single { it.nodeType == "TOOL_EXECUTOR" }.nodeId)
        assertEquals(agent.entryPoint, graph.entryPoint)
        assertTrue("HLP_REVIEWER" in main.config && f.helpers.values.single { it.name == "Fact checker" }.id in main.config, main.config)

        // A step the editor didn't have gets a new id; the others keep theirs.
        val added = edited.replace("routes:\n", "  - id: extra\n    type: MEMORY\n    name: Extra\nroutes:\n")
            .replace("  - { from: memory, to: per_vendor }", "  - { from: memory, to: extra }\n  - { from: extra, to: per_vendor }")
        val withExtra = specs.validate("A", added, "yaml", stepIds)
        assertTrue(withExtra.valid, withExtra.issues.toString())
        assertEquals("new-1", withExtra.graph!!.nodes.single { it.name == "Extra" }.nodeId)

        // A step whose type changed is a new node, and the routes follow it.
        val memoryNode = agent.nodes.single { it.nodeType == "MEMORY" }
        val instruction = Regex("""instruction_id: (\S+)""").find(edited)!!.groupValues[1]
        val retypedText = edited.replace(
            "    type: MEMORY\n    name: Memory\n    config:\n      max_memories: 20\n",
            "    type: GENERATION\n    name: Memory\n    config:\n      instruction_id: $instruction\n" +
                "      output_key: recalled\n      input_template: \"{original_query}\"\n",
        )
        assertTrue("output_key: recalled" in retypedText, edited)
        val retyped = specs.validate("A", retypedText, "yaml", stepIds)
        assertTrue(retyped.valid, retyped.issues.toString())
        val newNode = retyped.graph!!.nodes.single { it.nodeType == "GENERATION" && it.nodeId.startsWith("new-") }
        assertFalse(retyped.graph!!.nodes.any { it.nodeId == memoryNode.nodeId })
        assertTrue("\"${newNode.nodeId}\"" in retyped.graph!!.edges, retyped.graph!!.edges)
        assertEquals(main.nodeId, retyped.graph!!.nodes.single { it.name == "Main agent" }.nodeId)
    }

    @Test
    fun `in the editor's graph, a route label or a value spelled like a step's internal id stays as written`() = runTest {
        val spec = """
            specVersion: 1
            name: Judge
            steps:
              - id: judge
                type: QUERY_ANALYZER
                name: Judge
                config: { output_key: verdict, input_template: "__s1" }
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query} {verdict}" }
              - id: fallback
                type: RESPONSE_GENERATOR
                name: Fallback
                config: { output_key: generated_response, input_template: "{original_query}" }
            routes:
              - { from: START, to: judge }
              - { from: judge, route: verdict, __s1: agent, __s3: fallback }
              - { from: agent, to: END }
              - { from: fallback, to: END }
        """.trimIndent()
        val check = specs.validate("A", spec, "yaml", emptyMap())
        assertTrue(check.valid, check.issues.toString())
        val graph = check.graph!!
        val idOf = graph.nodes.associate { it.name to it.nodeId }
        val route = Json.parseToJsonElement(graph.edges).jsonObject.getValue("conditional_edges").jsonArray.single().jsonObject
        assertEquals(idOf.getValue("Judge"), route.getValue("from").jsonPrimitive.content)
        assertEquals(
            mapOf("__s1" to idOf.getValue("Agent"), "__s3" to idOf.getValue("Fallback")),
            route.getValue("routes").jsonObject.mapValues { it.value.jsonPrimitive.content },
        )
        val judge = Json.parseToJsonElement(graph.nodes.single { it.name == "Judge" }.config).jsonObject
        assertEquals("__s1", judge.getValue("input_template").jsonPrimitive.content)
    }

    @Test
    fun `in the editor's graph, a For each and an Approval step name their steps by the editor's node ids`() = runTest {
        val perVendor = """
            specVersion: 1
            name: Per vendor
            steps:
              - id: per_vendor
                type: FOR_EACH
                name: Per vendor
                items:
                  - { vendor: openai, model: gpt-5.4-nano }
                saves: answers
                steps:
                  - id: answer
                    type: RESPONSE_GENERATOR
                    name: Answer
                    config: { output_key: answer, input_template: "{original_query}" }
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query} {answers}" }
            routes:
              - { from: START, to: per_vendor }
              - { from: per_vendor, to: agent }
              - { from: agent, to: END }
        """.trimIndent()
        val looped = specs.validate("A", perVendor, "yaml", emptyMap())
        assertTrue(looped.valid, looped.issues.toString())
        val loopIds = looped.graph!!.nodes.associate { it.name to it.nodeId }
        val forEach = Json.parseToJsonElement(looped.graph!!.nodes.single { it.name == "Per vendor" }.config).jsonObject
        assertEquals(listOf(loopIds.getValue("Answer")), forEach.getValue("steps").jsonArray.map { it.jsonPrimitive.content })

        val approved = specs.validate("A", approving, "yaml", emptyMap())
        assertTrue(approved.valid, approved.issues.toString())
        val ids = approved.graph!!.nodes.associate { it.name to it.nodeId }
        val approval = Json.parseToJsonElement(approved.graph!!.nodes.single { it.nodeType == "APPROVAL" }.config).jsonObject
        assertEquals(ids.getValue("Draft"), approval.getValue("show").jsonPrimitive.content)
        assertEquals(ids.getValue("Draft"), approval.getValue("send_back").jsonPrimitive.content)
        val edge = Json.parseToJsonElement(approved.graph!!.edges).jsonObject.getValue("conditional_edges").jsonArray.single().jsonObject
        assertEquals(ids.getValue("Draft"), edge.getValue("routes").jsonObject.getValue("changes").jsonPrimitive.content)

        listOf(looped.graph!!, approved.graph!!).forEach { graph ->
            assertFalse(Regex("__s\\d").containsMatchIn(graph.edges + graph.nodes.joinToString { it.config }), graph.toString())
        }
    }

    @Test
    fun `in the editor, a helper the account doesn't have yet is an issue, since only an import creates it`() = runTest {
        val check = specs.validate("A", fixture, "yaml", emptyMap())
        assertFalse(check.valid)
        assertNull(check.graph)
        val messages = check.issues.map { it.message }
        assertTrue(messages.any { "Helper 'Fact checker' isn't in your library" in it }, messages.toString())
        assertTrue(messages.any { "Instruction 'Careful answers' isn't in your account" in it }, messages.toString())
        assertEquals(0, f.writes)
    }

    @Test
    fun `the claim comparison template validates, with a warning for judges on an answer vendor`() = runTest {
        val (_, text) = AgentTemplateService(specs, f.graphRepo, f.graphService).templates().single { it.first == "claim-comparison.agent.yaml" }
        val check = specs.validate("A", text, "yaml")
        assertTrue(check.valid, check.issues.toString())
        assertEquals(setOf("extract", "align"), check.warnings.map { it.stepId }.toSet(), check.warnings.toString())
        assertTrue(check.warnings.all { "judges answers from OpenAI and xAI on OpenAI" in it.message }, check.warnings.toString())
        // Align reads the blind responses, never the responses with their vendors.
        assertTrue(check.readableKeys.getValue("align").any { it.key == "responses_blind" })
        // The Route step after the reviewer checks the verdict the reviewer wrote.
        assertTrue(check.readableKeys.getValue("check_verdict").any { it.key == "verdict" && it.sourceStepId == "reviewer" })
    }

    @Test
    fun `templates are imported into System once, and the reviewer step keeps its helper`() = runTest {
        val templates = AgentTemplateService(specs, f.graphRepo, f.graphService)
        templates.seed()
        templates.seed()
        val system = f.graphs.values.filter { it["customerId"]?.s() == "System" }
        assertEquals(listOf("Claim comparison"), system.map { it["name"]!!.s() })
        val graphId = system.single()["graphId"]!!.s()
        val exported = specs.export("System", graphId)
        val reviewer = exported["steps"]!!.jsonArray.map { it.jsonObject }.single { it["id"]!!.jsonPrimitive.content == "reviewer" }
        assertEquals("reviewer", reviewer["config"]!!.jsonObject["helper"]!!.jsonPrimitive.content)
        val stored = f.nodes.getValue("System").single { it["name"]!!.s() == "Reviewer" }["config"]!!.s()
        assertTrue(""""helper":"HLP_REVIEWER"""" in stored, stored)
        val verdict = exported["routes"]!!.jsonArray.map { it.jsonObject }.single { it["type"]?.jsonPrimitive?.content == "rules" }
        assertEquals(mapOf("from" to "check_the_verdict", "type" to "rules", "approved" to "END", "fixable" to "revise",
            "unsafe" to "revise", "__default__" to "END"), verdict.mapValues { it.value.jsonPrimitive.content })
        assertTrue(f.helpers.isEmpty() && f.instructions.isEmpty())
    }

    @Test
    fun `a System template that no longer matches its file is updated in place, keeping its id`() = runTest {
        val templates = AgentTemplateService(specs, f.graphRepo, f.graphService)
        templates.seed()
        val id = AgentTemplateService.graphIdOf("claim-comparison.agent.yaml")
        assertEquals(listOf(id), f.graphs.values.filter { it["customerId"]?.s() == "System" }.map { it["graphId"]!!.s() })
        // Someone changed the stored template: the file wins at the next start.
        val nodeIds = { f.graphs.getValue(id)["nodeIds"]!!.l().map { it.s() } }
        val before = nodeIds()
        val nodes = f.nodes.getValue("System")
        val i = nodes.indexOfFirst { it["name"]!!.s() == "Reviewer" }
        nodes[i] = nodes[i] + ("config" to AttributeValue.builder().s("""{"helper":"HLP_REVIEWER","output_key":"x"}""").build())
        templates.seed()
        assertEquals(listOf(id), f.graphs.values.filter { it["customerId"]?.s() == "System" }.map { it["graphId"]!!.s() })
        // Every step kept its node, so a run paused in one can still reload it.
        assertEquals(before.toSet(), nodeIds().toSet())
        val reviewer = f.nodes.getValue("System").single { it["name"]!!.s() == "Reviewer" }["config"]!!.s()
        assertTrue("\"output_key\":\"x\"" !in reviewer, reviewer)
        val (_, text) = templates.templates().single { it.first == "claim-comparison.agent.yaml" }
        val file = AgentSpecFormat.parse(text, "yaml").root.jsonObject
        assertEquals(file["steps"]!!.jsonArray.size, specs.export("System", id)["steps"]!!.jsonArray.size)
        val writes = f.writes
        templates.seed()
        assertEquals(writes, f.writes)
    }

    @Test
    fun `a racing start adds no second template, and a System agent with the template's name is left alone`() = runTest {
        f.graphs["GRPOLD000000001"] = mapOf(
            "customerId" to AttributeValue.builder().s("System").build(),
            "graphId" to AttributeValue.builder().s("GRPOLD000000001").build(),
            "name" to AttributeValue.builder().s("Claim comparison").build(),
            "nodeIds" to AttributeValue.builder().l(emptyList()).build(),
        )
        val a = AgentTemplateService(specs, f.graphRepo, f.graphService)
        val b = AgentTemplateService(specs, f.graphRepo, f.graphService)
        a.seed()
        b.seed()
        assertEquals(setOf("GRPOLD000000001", AgentTemplateService.graphIdOf("claim-comparison.agent.yaml")),
            f.graphs.values.filter { it["customerId"]?.s() == "System" }.map { it["graphId"]!!.s() }.toSet())
    }

    @Test
    fun `forking the template gives a valid copy the account can edit`() = runTest {
        f.graphs.clear()
        AgentTemplateService(specs, f.graphRepo, f.graphService).seed()
        val template = f.graphs.values.single { it["customerId"]?.s() == "System" }["graphId"]!!.s()
        val fork = f.graphService.forkAgent("A", template)
        assertFalse(fork.isSystem)
        val check = f.graphService.validationOf("A", fork.graphId)
        assertTrue(check.valid, check.issues.toString())
        // Its For each steps name the copies of their steps, not the template's.
        val forEach = fork.nodes.filter { it.nodeType == "FOR_EACH" }
        val copies = fork.nodes.map { it.nodeId }.toSet()
        forEach.forEach { n ->
            val inner = Json.parseToJsonElement(n.config).jsonObject["steps"]!!.jsonArray.map { it.jsonPrimitive.content }
            assertTrue(inner.isNotEmpty() && copies.containsAll(inner), n.config)
        }
        // An edit passes the checks (before the fix, the copy named the template's steps and was refused).
        f.graphService.updateAgent("A", fork.graphId, com.genflowly.models.api.UpdateAgentRequest(name = "My claim comparison"))
    }

    @Test
    fun `the template lists as a template for every account, and a fork of it doesn't`() = runTest {
        f.graphs.clear()
        val templates = AgentTemplateService(specs, f.graphRepo, f.graphService)
        templates.seed()
        val template = f.graphService.getCustomerAgents("A").agents.single { it.name == "Claim comparison" }
        assertTrue(template.isSystem && template.isTemplate)
        val fork = f.graphService.forkAgent("A", template.graphId)
        assertFalse(fork.isTemplate)
        assertFalse(f.graphService.getCustomerAgents("A").agents.single { it.graphId == fork.graphId }.isTemplate)

        // A template seeded before the mark gets it at the next start, without a new import.
        f.graphs.computeIfPresent(template.graphId) { _, g -> g - "template" }
        templates.seed()
        val again = f.graphService.getCustomerAgents("B").agents.single { it.name == "Claim comparison" }
        assertEquals(template.graphId, again.graphId)
        assertTrue(again.isTemplate)
    }

    @Test
    fun `a step running as a helper counts as using it`() = runTest {
        f.graphs.clear()
        AgentTemplateService(specs, f.graphRepo, f.graphService).seed()
        val reviewer = f.helperService.getHelper("System", "HLP_REVIEWER")
        assertEquals(listOf("Claim comparison"), reviewer.usedBy.map { it.name })
    }

    @Test
    fun `anchors and aliases are a syntax issue on their line, before any expansion`() = runTest {
        val laughs = buildString {
            append("specVersion: 1\nname: x\na0: &a0 [x, x, x]\n")
            for (i in 1..12) append("a$i: &a$i [*a${i - 1}, *a${i - 1}, *a${i - 1}]\n")
            append("steps: []\n")
        }
        val cases = mapOf(
            laughs to 3,
            "specVersion: 1\nname: x\nsteps: &s [1, *s]\n" to 3,
            "specVersion: 1\nname: &n x\ndescription: *n\n" to 2,
        )
        for ((text, line) in cases) {
            val check = specs.validate("A", text, null)
            assertFalse(check.valid)
            assertEquals("Anchors and aliases (& and *) aren't supported.", check.issues.single().message)
            assertEquals(line, check.issues.single().line)
        }
    }

    @Test
    fun `a long step name's id still imports, and a renamed long helper name stays valid`() {
        val id = AgentSpecService.slug("Search the knowledge base and the web, then summarise what you found", '_')
        assertTrue(id.length <= 56, id)
        assertTrue(Regex("^[A-Za-z][A-Za-z0-9_-]{0,63}$").matches("${id}_10"), id)
        assertFalse(id.endsWith("_"), id)

        val long = "A helper whose name is fifty-eight characters long, exactl"
        val taken = listOf(com.genflowly.models.api.Helper(id = "H1", name = long, description = "d"))
        val free = HelperService.freeName(long, taken)
        assertTrue(free.length <= 60 && free.endsWith(" (2)"), free)
    }

    @Test
    fun `the YAML writer keeps every text exactly`() {
        val texts = listOf(
            "plain", "yes", "No", "true", "null", "~", "12", "1.5", "{item.model}", "a: b", "a #b", "- x", "[x]",
            "line one\nline two", "two trailing\n\n", "one trailing\n", "  leading spaces\nnext", "tab\tinside",
            "quotes \" and ' and \\ backslash", "ünïcödé — dash", "", " ", "trailing space ", "middle\n   \nblank-ish",
        )
        val spec = JsonObject(mapOf("texts" to JsonArray(texts.map(::JsonPrimitive)),
            "map" to JsonObject(texts.mapIndexed { i, t -> "k$i" to JsonPrimitive(t) }.toMap())))
        val yaml = AgentSpecFormat.toYaml(spec)
        assertEquals(spec, AgentSpecFormat.parse(yaml, "yaml").root, yaml)
    }

    @Test
    fun `yes, no, on and off stay text in YAML`() {
        val root = AgentSpecFormat.parse("a: yes\nb: off\nc: true\nd: 3\ne: 0.75\nf: null\n", "yaml").root.jsonObject
        assertEquals(JsonPrimitive("yes"), root["a"])
        assertEquals(JsonPrimitive("off"), root["b"])
        assertEquals(JsonPrimitive(true), root["c"])
        assertEquals("3", root["d"]!!.jsonPrimitive.content)
        assertEquals("0.75", root["e"]!!.jsonPrimitive.content)
        assertEquals(kotlinx.serialization.json.JsonNull, root["f"])
    }

    @Test
    fun `a spec's issues never carry the parser's words or server class names (UA-715)`() = runTest {
        val generation = """
            specVersion: 1
            name: Odd
            steps:
              - id: gen
                type: GENERATION
                name: Gen
                config: { instruction_id: careful, output_key: answer, max_tokens: "x" }
            routes:
              - { from: START, to: gen }
              - { from: gen, to: END }
        """.trimIndent()
        val badJson = "{\"specVersion\": 1, \"name\": \"x\", \"steps\": [ secret-token-here"
        val issues = specs.validate("A", generation, null).issues + specs.validate("A", badJson, "json").issues
        val config = issues.first { it.code == "AGENT_SPEC_STEP_GENERATION_CONFIG_INVALID" }
        assertEquals("Step 'gen' config isn't a valid GENERATION config", config.message)
        assertEquals("The spec isn't valid JSON", issues.first { it.code == "AGENT_SPEC_NOT_JSON" }.message)
        issues.forEach { issue ->
            listOf("GenerationNodeConfig", "com.genflowly", "kotlinx", "Unexpected", "JSON input", "secret-token").forEach { leak ->
                assertFalse(leak in issue.message, "${issue.code}: ${issue.message}")
            }
        }
    }
}
