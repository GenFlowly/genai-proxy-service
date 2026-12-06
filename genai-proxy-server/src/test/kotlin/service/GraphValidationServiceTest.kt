package com.genflowly.service

import com.genflowly.models.api.ValidationIssue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class GraphValidationServiceTest {

    private fun validate(
        edges: String,
        nodeTypes: Map<String, String>,
        entryPoint: String = nodeTypes.keys.first(),
    ) = GraphValidationService.validateAgentUpdate(
        nodeIds = nodeTypes.keys.toList(),
        nodeTypeById = nodeTypes,
        entryPoint = entryPoint,
        edgesJson = edges,
        maxIterations = 10,
        name = null,
        isDefault = null,
        isOnlyGraph = false,
        nodePatchConfigs = emptyMap(),
    )

    @Test
    fun `multi-way value conditional with default route passes`() {
        validate(
            edges = """{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"},{"from":"D","to":"__end__"}],
                "conditional_edges":[{"from":"A","condition_key":"sentiment","condition_type":"value",
                "routes":{"positive":"B","negative":"C","__default__":"D"}}]}""",
            nodeTypes = mapOf("A" to "GENERATION", "B" to "GENERATION", "C" to "GENERATION", "D" to "GENERATION"),
        )
    }

    @Test
    fun `blank condition_key is rejected, arbitrary keys are accepted`() {
        val nodeTypes = mapOf("A" to "GENERATION", "B" to "GENERATION", "C" to "GENERATION")
        val edgesFor = { key: String ->
            """{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
               "conditional_edges":[{"from":"A","condition_key":"$key","routes":{"true":"B","false":"C"}}]}"""
        }
        // A custom scratch key — no whitelist anymore.
        validate(edgesFor("my_custom_output"), nodeTypes)

        val e = assertFailsWith<IllegalArgumentException> { validate(edgesFor(" "), nodeTypes) }
        assertTrue(e.message!!.contains("blank condition_key"))
    }

    @Test
    fun `bool conditional must have exactly true and false routes`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validate(
                edges = """{"edges":[{"from":"B","to":"__end__"}],
                    "conditional_edges":[{"from":"A","condition_key":"needs_rewrite","routes":{"true":"B"}}]}""",
                nodeTypes = mapOf("A" to "GENERATION", "B" to "GENERATION"),
            )
        }
        assertTrue(e.message!!.contains("'true' and 'false'"))
    }

    @Test
    fun `acyclic branching without a reflection node passes`() {
        // The old rule rejected ANY conditional edge without a reflection node;
        // only actual cycles need the cycle-exit signal.
        validate(
            edges = """{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
                "conditional_edges":[{"from":"A","condition_key":"needs_rewrite","routes":{"true":"B","false":"C"}}]}""",
            nodeTypes = mapOf("A" to "QUERY_ANALYZER", "B" to "GENERATION", "C" to "GENERATION"),
        )
    }

    @Test
    fun `non-tool cycle is rejected`() {
        // The reflection node that provided a cycle-exit signal is gone, so a
        // directed cycle outside the tool loop can never terminate — reject it
        // regardless of what node types the graph carries.
        val cyclicEdges = """{"edges":[{"from":"A","to":"B"}],
            "conditional_edges":[{"from":"B","condition_key":"needs_more_context","routes":{"true":"A","false":"__end__"}}]}"""

        val e = assertFailsWith<IllegalArgumentException> {
            validate(cyclicEdges, mapOf("A" to "GENERATION", "B" to "GENERATION"))
        }
        assertTrue(e.message!!.contains("cycle"))
    }

    @Test
    fun `tool_route cycle passes`() {
        // Agent loop: RESPONSE_GENERATOR → tool_route → TOOL_EXECUTOR → back.
        // Exits by construction (no tool calls → "none" route), so it is the
        // one permitted cycle shape.
        validate(
            edges = """{"edges":[{"from":"T","to":"A"}],
                "conditional_edges":[{"from":"A","condition_key":"tool_calls","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}""",
            nodeTypes = mapOf("A" to "RESPONSE_GENERATOR", "T" to "TOOL_EXECUTOR"),
        )
    }

    @Test
    fun `tool_route edge needs no condition_key`() {
        // The retrieval-server's router ignores condition_key on tool_route
        // (it inspects state's tool_calls), so the agent-loop template omits
        // it — the validator must accept that, while every other condition
        // type still requires the key.
        validate(
            edges = """{"edges":[{"from":"T","to":"A"}],
                "conditional_edges":[{"from":"A","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}""",
            nodeTypes = mapOf("A" to "RESPONSE_GENERATOR", "T" to "TOOL_EXECUTOR"),
        )

        val e = assertFailsWith<IllegalArgumentException> {
            validate(
                edges = """{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
                    "conditional_edges":[{"from":"A","routes":{"true":"B","false":"C"}}]}""",
                nodeTypes = mapOf("A" to "GENERATION", "B" to "GENERATION", "C" to "GENERATION"),
            )
        }
        assertTrue(e.message!!.contains("condition_key"))
    }

    @Test
    fun `non-tool cycle is rejected even when a tool_route edge exists`() {
        // A ⇄ B is a plain bool cycle; the separate tool_route loop must not
        // exempt it.
        val e = assertFailsWith<IllegalArgumentException> {
            validate(
                edges = """{"edges":[{"from":"A","to":"B"},{"from":"T","to":"A"}],
                    "conditional_edges":[
                        {"from":"B","condition_key":"needs_more_context","routes":{"true":"A","false":"__end__"}},
                        {"from":"A","condition_key":"tool_calls","condition_type":"tool_route",
                         "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}""",
                nodeTypes = mapOf("A" to "RESPONSE_GENERATOR", "B" to "GENERATION", "T" to "TOOL_EXECUTOR"),
            )
        }
        assertTrue(e.message!!.contains("cycle"))
    }

    @Test
    fun `nodes reachable only through a tool_route edge are still reachable`() {
        // TOOL_EXECUTOR is only reachable via the tool_route conditional —
        // the reachability check must traverse it even though cycle detection
        // ignores it.
        validate(
            edges = """{"edges":[{"from":"T","to":"A"}],
                "conditional_edges":[{"from":"A","condition_key":"tool_calls","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}""",
            nodeTypes = mapOf("A" to "RESPONSE_GENERATOR", "T" to "TOOL_EXECUTOR"),
            entryPoint = "A",
        )
    }

    @Test
    fun `plain-edge cycle is also caught`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validate(
                edges = """{"edges":[{"from":"A","to":"B"},{"from":"B","to":"A"}],"conditional_edges":[]}""",
                nodeTypes = mapOf("A" to "GENERATION", "B" to "GENERATION"),
            )
        }
        assertTrue(e.message!!.contains("cycle"))
    }

    @Test
    fun `every allowed node type passes, including HUMAN_INPUT`() {
        validate(
            edges = """{"edges":[{"from":"A","to":"B"},{"from":"B","to":"C"},{"from":"C","to":"__end__"}]}""",
            nodeTypes = mapOf("A" to "MEMORY", "B" to "HUMAN_INPUT", "C" to "GENERATION"),
        )
    }

    @Test
    fun `a stored node of a removed type doesn't block an update`() {
        for (old in listOf("RETRIEVAL", "WEB_SEARCH", "RESPONSE_GENERATOR_WITH_REFLECTION")) {
            validate(
                edges = """{"edges":[{"from":"A","to":"B"},{"from":"B","to":"__end__"}]}""",
                nodeTypes = mapOf("A" to "MEMORY", "B" to old),
            )
        }
    }

    private fun validateConfig(config: String) = GraphValidationService.validateAgentUpdate(
        nodeIds = listOf("NODgen", "NODans"),
        nodeTypeById = mapOf("NODgen" to "GENERATION", "NODans" to "RESPONSE_GENERATOR"),
        entryPoint = "NODgen",
        edgesJson = """{"edges":[{"from":"NODgen","to":"NODans"},{"from":"NODans","to":"__end__"}]}""",
        maxIterations = 10,
        name = null,
        isDefault = null,
        isOnlyGraph = false,
        nodePatchConfigs = mapOf("NODgen" to config, "NODans" to """{"output_key":"generated_response"}"""),
    )

    @Test
    fun `temperature from 0 to 2 or unset is accepted`() {
        for (value in listOf("0", "0.2", "0.7", "1.0", "2", "null")) {
            validateConfig("""{"output_key":"summary","temperature":$value}""")
        }
        validateConfig("""{"output_key":"summary"}""")
    }

    @Test
    fun `temperature outside 0 to 2 or not a number is rejected with the step id`() {
        for (value in listOf("3.0", "-1", "\"abc\"", "\"0.5\"", "true", "[1]")) {
            val e = assertFailsWith<IllegalArgumentException>("temperature $value") {
                validateConfig("""{"output_key":"summary","temperature":$value}""")
            }
            assertTrue(e.message!!.startsWith("Node 'NODgen': temperature must be a number from 0 to 2"), e.message)
        }
    }

    private val claimsContract = """[{"key":"answer","label":"Answer","type":"text"},
        {"key":"claims","label":"Claims","type":"list","fields":[
          {"key":"text","label":"Claim","type":"text"},
          {"key":"stance","label":"Stance","type":"choice","choices":["agree","disagree"]}]}]"""

    @Test
    fun `a well-formed output contract is accepted`() {
        validateConfig("""{"output":$claimsContract}""")
        validateConfig("""{"output":null}""")
    }

    @Test
    fun `a malformed output contract is rejected naming the field`() {
        val cases = mapOf(
            """[]""" to "output must be a non-empty list of fields.",
            """[{"key":"1st","label":"x","type":"text"}]""" to "output[0] needs a key of letters",
            """[{"key":"a","label":"A","type":"text"},{"key":"a","label":"B","type":"text"}]""" to "output has the key 'a' twice.",
            """[{"key":"a","type":"text"}]""" to "output.a needs a label.",
            """[{"key":"a","label":"A","type":"date"}]""" to "output.a has type 'date'; use one of text, number, list, choice.",
            """[{"key":"a","label":"A","type":"choice"}]""" to "output.a is a choice and needs a list of choices.",
            """[{"key":"c","label":"C","type":"list","fields":[{"key":"s","label":"S","type":"choice","choices":[]}]}]"""
                to "output.c.fields.s is a choice and needs a list of choices.",
        )
        for ((contract, message) in cases) {
            val e = assertFailsWith<IllegalArgumentException>(contract) { validateConfig("""{"output":$contract}""") }
            assertTrue(e.message!!.startsWith("Node 'NODgen': ") && e.message!!.contains(message), e.message)
        }
    }

    private fun validateParallel(parallelConfig: String, extra: Map<String, Pair<String, String>> = emptyMap(), edges: String? = null) {
        val types = linkedMapOf("P" to "PARALLEL", "A" to "GENERATION", "B" to "MEMORY", "Z" to "RESPONSE_GENERATOR")
        val configs = mutableMapOf("P" to parallelConfig, "A" to """{"output_key":"facts"}""", "B" to "{}",
            "Z" to """{"output_key":"generated_response"}""")
        extra.forEach { (id, typeAndConfig) -> types[id] = typeAndConfig.first; configs[id] = typeAndConfig.second }
        GraphValidationService.validateAgentUpdate(
            nodeIds = types.keys.toList(),
            nodeTypeById = types,
            entryPoint = "P",
            edgesJson = edges ?: """{"edges":[{"from":"P","to":"Z"},{"from":"Z","to":"__end__"}]}""",
            maxIterations = 10,
            name = null,
            isDefault = null,
            isOnlyGraph = false,
            nodePatchConfigs = emptyMap(),
            nodeConfigs = configs,
        )
    }

    @Test
    fun `a Parallel step with two branches is accepted and its steps count as reachable`() {
        validateParallel("""{"branches":[["A"],["B"]],"join":["facts"]}""")
    }

    @Test
    fun `a malformed Parallel step is rejected with what to fix`() {
        val cases = listOf(
            Triple("""{"branches":[["A"]],"join":["facts"]}""", emptyMap<String, Pair<String, String>>(), "needs two or more branches"),
            Triple("""{"branches":[["A"],[]],"join":["facts"]}""", emptyMap(), "needs two or more branches"),
            Triple("""{"branches":[["A"],["B"]]}""", emptyMap(), "names the keys its join waits for"),
            Triple("""{"branches":[["A"],["X"]],"join":["facts"]}""", emptyMap(), "branch 2 names unknown step 'X'"),
            Triple("""{"branches":[["A"],["A"]],"join":["facts"]}""", emptyMap(), "Step 'A' is in more than one Parallel branch."),
            Triple("""{"branches":[["A"],["T"]],"join":["facts"]}""", mapOf("T" to ("TOOL_EXECUTOR" to "{}")), "holds LLM and Memory steps only ('T' is TOOL_EXECUTOR)"),
            Triple("""{"branches":[["A"],["Z"]],"join":["facts"]}""", emptyMap(), "'Z' has edges of its own"),
            Triple("""{"branches":[["A"],["W"]],"join":["facts"]}""", mapOf("W" to ("GENERATION" to """{"output_key":"generated_response"}""")), "'W' writes the answer"),
            Triple("""{"branches":[["A"],["U"]],"join":["facts"]}""", mapOf("U" to ("GENERATION" to """{"output_key":"x","tools":["web_search"]}""")), "'U' calls tools"),
        )
        for ((config, extra, message) in cases) {
            val e = assertFailsWith<IllegalArgumentException>(config) { validateParallel(config, extra) }
            assertTrue(e.message!!.contains(message), "${e.message} should contain $message")
        }
    }

    @Test
    fun `a branch step outside any Parallel step is still unreachable`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validateParallel("""{"branches":[["A"],["B"]],"join":["facts"]}""", mapOf("Q" to ("GENERATION" to "{}")))
        }
        assertTrue(e.message!!.contains("unreachable from entryPoint 'P': Q"), e.message)
    }

    private fun validateForEach(forEachConfig: String, extra: Map<String, Pair<String, String>> = emptyMap(),
                                entry: String = "F", edges: String? = null) {
        val types = linkedMapOf("F" to "FOR_EACH", "A" to "GENERATION", "Z" to "RESPONSE_GENERATOR")
        val configs = mutableMapOf("F" to forEachConfig, "A" to """{"output_key":"answer","tools":["web_search"]}""",
            "Z" to """{"output_key":"generated_response"}""")
        extra.forEach { (id, typeAndConfig) -> types[id] = typeAndConfig.first; configs[id] = typeAndConfig.second }
        GraphValidationService.validateAgentUpdate(
            nodeIds = types.keys.toList(),
            nodeTypeById = types,
            entryPoint = entry,
            edgesJson = edges ?: """{"edges":[{"from":"F","to":"Z"},{"from":"Z","to":"__end__"}]}""",
            maxIterations = 10,
            name = null,
            isDefault = null,
            isOnlyGraph = false,
            nodePatchConfigs = emptyMap(),
            nodeConfigs = configs,
        )
    }

    @Test
    fun `a For each step over fixed items or itemsFrom is accepted, its steps may search the web`() {
        validateForEach("""{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],"steps":["A"],"saves":"answers"}""")
        validateForEach("""{"itemsFrom":"claims","steps":["A"],"saves":"evidence","maxParallel":2,"maxItems":40}""",
            extra = mapOf("X" to ("GENERATION" to """{"output_key":"claims"}""")), entry = "X",
            edges = """{"edges":[{"from":"X","to":"F"},{"from":"F","to":"Z"},{"from":"Z","to":"__end__"}]}""")
    }

    @Test
    fun `a For each step may save its results blind and need vendors with keys`() {
        validateForEach("""{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],"steps":["A"],""" +
            """"saves":"answers","blind":"answers_blind","minKeyedVendors":2}""")
        val cases = listOf(
            """{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","blind":"answers"}""" to "blind names the key",
            """{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","blind":"bad key"}""" to "blind names the key",
            """{"itemsFrom":"claims","steps":["A"],"saves":"answers","minKeyedVendors":2}""" to "minKeyedVendors needs a fixed list of items that name their vendor",
            """{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","minKeyedVendors":0}""" to "minKeyedVendors must be a whole number from 1 to 10",
        )
        for ((config, message) in cases) {
            val extra = if ("itemsFrom" in config) mapOf("X" to ("GENERATION" to """{"output_key":"claims"}""")) else emptyMap()
            val e = assertFailsWith<IllegalArgumentException>(config) {
                validateForEach(config, extra, entry = if (extra.isEmpty()) "F" else "X",
                    edges = if (extra.isEmpty()) null else """{"edges":[{"from":"X","to":"F"},{"from":"F","to":"Z"},{"from":"Z","to":"__end__"}]}""")
            }
            assertTrue(e.message!!.contains(message), "${e.message} should contain $message")
        }
    }

    @Test
    fun `a step that judges a For each's vendors on one of them is a warning, not an issue`() {
        val types = linkedMapOf("F" to "FOR_EACH", "A" to "GENERATION", "J" to "QUERY_ANALYZER", "Z" to "RESPONSE_GENERATOR")
        fun configs(judgeVendor: String) = mapOf(
            "F" to """{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],"steps":["A"],"saves":"answers","blind":"answers_blind"}""",
            "A" to """{"output_key":"answer"}""",
            "J" to """{"output_key":"verdict","vendor":"$judgeVendor","model_override":"m","input_template":"{answers_blind}"}""",
            "Z" to """{"output_key":"generated_response","input_template":"{verdict}"}""",
        )
        fun check(judgeVendor: String) = GraphValidationService.check(
            nodeIds = types.keys.toList(), nodeTypeById = types, entryPoint = "F",
            edgesJson = """{"edges":[{"from":"F","to":"J"},{"from":"J","to":"Z"},{"from":"Z","to":"__end__"}]}""",
            maxIterations = 10, name = null, isDefault = null, isOnlyGraph = false,
            nodePatchConfigs = emptyMap(), nodeConfigs = configs(judgeVendor),
        )
        val same = check("OPENAI")
        assertTrue(same.issues.isEmpty(), same.issues.toString())
        assertEquals(listOf("J"), same.warnings.map { it.stepId })
        assertTrue(same.warnings.single().message.contains("judges answers from OpenAI and xAI on OpenAI"), same.warnings.toString())
        assertTrue(check("moonshot").warnings.isEmpty())
    }

    @Test
    fun `a malformed For each step is rejected with what to fix`() {
        val cases = listOf(
            Triple("""{"items":[1],"saves":"answers"}""", emptyMap<String, Pair<String, String>>(), "lists the steps each branch runs"),
            Triple("""{"steps":["A"],"saves":"answers"}""", emptyMap(), "fixed list of items or itemsFrom a key, one of the two"),
            Triple("""{"items":[1],"itemsFrom":"claims","steps":["A"],"saves":"answers"}""", emptyMap(), "one of the two"),
            Triple("""{"items":{"a":1},"steps":["A"],"saves":"answers"}""", emptyMap(), "items is a list"),
            Triple("""{"itemsFrom":" ","steps":["A"],"saves":"answers"}""", emptyMap(), "itemsFrom names the key"),
            Triple("""{"items":[1],"steps":["A"]}""", emptyMap(), "saves names the key its results go to"),
            Triple("""{"items":[1],"steps":["A"],"saves":"generated_response"}""", emptyMap(), "never the answer"),
            Triple("""{"items":[1],"steps":["A"],"saves":"answers","maxParallel":0}""", emptyMap(), "maxParallel must be a whole number from 1 to 10"),
            Triple("""{"items":[1],"steps":["A"],"saves":"answers","maxItems":"20"}""", emptyMap(), "maxItems must be a whole number from 1 to 100"),
            Triple("""{"items":[1,2,3],"steps":["A"],"saves":"answers","maxItems":2}""", emptyMap(), "has 3 items; it runs at most 2"),
            Triple("""{"items":[1],"steps":["X"],"saves":"answers"}""", emptyMap(), "names unknown step 'X'"),
            Triple("""{"items":[1],"steps":["Z"],"saves":"answers"}""", emptyMap(), "'Z' has edges of its own; the For each step sets a branch's order"),
            Triple("""{"items":[1],"steps":["H"],"saves":"answers"}""", mapOf("H" to ("GENERATION" to """{"output_key":"x","tools":["spawn_agent"]}""")), "'H' uses helpers"),
            Triple("""{"items":[1],"steps":["Q"],"saves":"answers"}""", mapOf("Q" to ("GENERATION" to """{"output_key":"x","tools":["ask_user"]}""")), "'Q' asks the person; only steps outside"),
            Triple("""{"items":[1],"steps":["W"],"saves":"answers"}""", mapOf("W" to ("GENERATION" to """{"output_key":"generated_response"}""")), "'W' writes the answer"),
        )
        for ((config, extra, message) in cases) {
            val e = assertFailsWith<IllegalArgumentException>(config) { validateForEach(config, extra) }
            assertTrue(e.message!!.contains(message), "${e.message} should contain $message")
        }
    }

    @Test
    fun `a step can't sit inside both a Parallel and a For each step`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validateForEach("""{"items":[1],"steps":["A"],"saves":"answers"}""", mapOf(
                "P" to ("PARALLEL" to """{"branches":[["A"],["B"]],"join":["answer"]}"""),
                "B" to ("MEMORY" to "{}"),
            ))
        }
        assertTrue(e.message!!.contains("Step 'A' is inside both 'F' and 'P'."), e.message)
    }

    private fun validateLoop(loopConfig: String, extra: Map<String, Pair<String, String>> = emptyMap(), edges: String? = null) {
        val types = linkedMapOf("L" to "LOOP", "C" to "GENERATION", "R" to "QUERY_REWRITER", "Z" to "RESPONSE_GENERATOR")
        val configs = mutableMapOf("L" to loopConfig, "C" to """{"output_key":"verdict"}""", "R" to """{"output_key":"draft"}""",
            "Z" to """{"output_key":"generated_response"}""")
        extra.forEach { (id, typeAndConfig) -> types[id] = typeAndConfig.first; configs[id] = typeAndConfig.second }
        GraphValidationService.validateAgentUpdate(
            nodeIds = types.keys.toList(),
            nodeTypeById = types,
            entryPoint = "L",
            edgesJson = edges ?: """{"edges":[{"from":"L","to":"Z"},{"from":"Z","to":"__end__"}]}""",
            maxIterations = 10,
            name = null,
            isDefault = null,
            isOnlyGraph = false,
            nodePatchConfigs = emptyMap(),
            nodeConfigs = configs,
        )
    }

    private val goodLoop = """{"steps":["C","R"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}"""

    @Test
    fun `a Loop step with an exit route and a pass cap is accepted`() {
        validateLoop(goodLoop)
        validateLoop("""{"steps":["C"],"exit":{"key":"verdict","type":"list_empty"},"maxPasses":10}""",
            extra = mapOf("R" to ("MEMORY" to "{}")), edges = """{"edges":[{"from":"L","to":"R"},{"from":"R","to":"Z"},{"from":"Z","to":"__end__"}]}""")
    }

    @Test
    fun `a Loop without an exit route or a cap, or with a bad one, is rejected`() {
        val cases = listOf(
            """{"exit":{"key":"verdict","value":"approved"},"maxPasses":3}""" to "lists the steps each pass runs",
            """{"steps":["C","R"],"maxPasses":3}""" to "a Loop step needs an exit route",
            """{"steps":["C","R"],"exit":{"key":"verdict","value":"approved"}}""" to "a Loop step needs a pass cap (maxPasses)",
            """{"steps":["C","R"],"exit":{"value":"approved"},"maxPasses":3}""" to "the exit route names the key it checks",
            """{"steps":["C","R"],"exit":{"key":"verdict","type":"regex"},"maxPasses":3}""" to "type is value, bool or list_empty (got regex)",
            """{"steps":["C","R"],"exit":{"key":"verdict","type":"value"},"maxPasses":3}""" to "names the value (or values) that end the loop",
            """{"steps":["C","R"],"exit":{"key":"verdict","value":"approved"},"maxPasses":11}""" to "maxPasses must be a whole number from 1 to 10",
            """{"steps":["C","Z"],"exit":{"key":"verdict","value":"approved"},"maxPasses":3}""" to "'Z' has edges of its own; the Loop step sets the order of its steps",
        )
        for ((config, message) in cases) {
            val e = assertFailsWith<IllegalArgumentException>(config) { validateLoop(config) }
            assertTrue(e.message!!.contains(message), "${e.message} should contain $message")
        }
    }

    @Test
    fun `a rule's issue carries its code and params, with its English unchanged`() {
        val contract = assertFailsWith<GraphValidationException> {
            validateConfig("""{"output":[{"key":"1st","label":"x","type":"text"}]}""")
        }
        assertEquals(
            ValidationIssue("NODgen", "config",
                "Node 'NODgen': output[0] needs a key of letters, digits and '_' (not starting with a digit).",
                null, "AGENT_OUTPUT_FIELD_KEY_INVALID", mapOf("nodeId" to "NODgen", "path" to "output[0]")),
            contract.issues.single(),
        )

        val loop = assertFailsWith<GraphValidationException> {
            validateLoop("""{"steps":["C","Z"],"exit":{"key":"verdict","value":"approved"},"maxPasses":3}""")
        }.issues.single { it.code == "AGENT_LOOP_STEP_HAS_EDGES" }
        assertEquals("L" to "config", loop.stepId to loop.field)
        assertEquals("Node 'L': 'Z' has edges of its own; the Loop step sets the order of its steps.", loop.message)
        assertEquals(mapOf("nodeId" to "L", "stepId" to "Z"), loop.params)

        val forEach = assertFailsWith<GraphValidationException> {
            validateForEach("""{"items":[1],"steps":["A"],"saves":"answers","maxParallel":0}""")
        }.issues.single { it.code == "AGENT_FLOW_SETTING_OUT_OF_RANGE" }
        assertEquals("Node 'F': maxParallel must be a whole number from 1 to 10.", forEach.message)
        assertEquals(mapOf("nodeId" to "F", "setting" to "maxParallel", "min" to "1", "max" to "10"), forEach.params)

        val branch = assertFailsWith<GraphValidationException> {
            validateParallel("""{"branches":[["A"],["X"]],"join":["facts"]}""")
        }.issues.single { it.code == "AGENT_BRANCH_STEP_UNKNOWN" }
        assertEquals("Node 'P' branch 2 names unknown step 'X'.", branch.message)
        assertEquals(mapOf("nodeId" to "P", "branch" to "2", "stepId" to "X"), branch.params)
    }

    @Test
    fun `a raw cycle outside a Loop step is still rejected`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validateLoop(goodLoop, extra = mapOf("A" to ("GENERATION" to """{"output_key":"a"}"""), "B" to ("GENERATION" to """{"output_key":"b"}""")),
                edges = """{"edges":[{"from":"L","to":"A"},{"from":"A","to":"B"},{"from":"B","to":"A"},{"from":"B","to":"Z"},{"from":"Z","to":"__end__"}]}""")
        }
        assertTrue(e.message!!.contains("cycle", ignoreCase = true), e.message)
    }
}
