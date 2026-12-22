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
            Triple("""{"branches":[["A"],["D"]],"join":["facts"]}""", mapOf("D" to ("GENERATION" to """{"input_template":"{original_query}"}""")), "'D' writes the answer"),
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
    fun `a For each step's label is a template that names each branch from its item`() {
        validateForEach("""{"items":[{"claim":"c"}],"steps":["A"],"saves":"answers","maxParallel":10,"label":"{item.claim}"}""")
        validateForEach("""{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","label":"{item.vendor} · {item.model}"}""")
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
            Triple("""{"items":[1],"steps":["A"],"saves":"answers","maxParallel":11}""", emptyMap(), "maxParallel must be a whole number from 1 to 10"),
            Triple("""{"items":[1],"steps":["A"],"saves":"answers","label":5}""", emptyMap(), "label must be text"),
            Triple("""{"items":[1],"steps":["A"],"saves":"answers","maxItems":"20"}""", emptyMap(), "maxItems must be a whole number from 1 to 100"),
            Triple("""{"items":[1,2,3],"steps":["A"],"saves":"answers","maxItems":2}""", emptyMap(), "has 3 items; it runs at most 2"),
            Triple("""{"items":[1],"steps":["X"],"saves":"answers"}""", emptyMap(), "names unknown step 'X'"),
            Triple("""{"items":[1],"steps":["Z"],"saves":"answers"}""", emptyMap(), "'Z' has edges of its own; the For each step sets a branch's order"),
            Triple("""{"items":[1],"steps":["H"],"saves":"answers"}""", mapOf("H" to ("GENERATION" to """{"output_key":"x","tools":["spawn_agent"]}""")), "'H' uses helpers"),
            Triple("""{"items":[1],"steps":["Q"],"saves":"answers"}""", mapOf("Q" to ("GENERATION" to """{"output_key":"x","tools":["ask_user"]}""")), "'Q' asks the person; only steps outside"),
            Triple("""{"items":[1],"steps":["W"],"saves":"answers"}""", mapOf("W" to ("GENERATION" to """{"output_key":"generated_response"}""")), "'W' writes the answer"),
            Triple("""{"items":[1],"steps":["D"],"saves":"answers"}""", mapOf("D" to ("GENERATION" to """{"input_template":"{item}"}""")), "'D' writes the answer"),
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
    fun `a step inside a Loop may write the answer, by name or as a GENERATION step's default`() {
        val writerLoop = """{"steps":["W","C"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}"""
        for (writer in listOf("""{"output_key":"generated_response"}""", """{"input_template":"{original_query}"}""")) {
            validateLoop(writerLoop, extra = mapOf("W" to ("GENERATION" to writer), "C" to ("QUERY_ANALYZER" to
                """{"output_key":"verdict","input_template":"Answer: {generated_response}"}"""), "R" to ("MEMORY" to "{}"),
                "Z" to ("MEMORY" to "{}")), edges = """{"edges":[{"from":"L","to":"R"},{"from":"R","to":"Z"},{"from":"Z","to":"__end__"}]}""")
        }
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

    // ── Rule 26: a step's run settings ───────────────────────────────────────

    /** Issues with step S (of [type]) before the answering step; [changed] false leaves S as stored. */
    private fun stepIssues(type: String, config: String, changed: Boolean = true): List<ValidationIssue> {
        val types = linkedMapOf("S" to type, "Z" to "RESPONSE_GENERATOR")
        val configs = mapOf("S" to config, "Z" to """{"output_key":"generated_response"}""")
        return GraphValidationService.check(
            nodeIds = types.keys.toList(), nodeTypeById = types, entryPoint = "S",
            edgesJson = """{"edges":[{"from":"S","to":"Z"},{"from":"Z","to":"__end__"}]}""",
            maxIterations = 10, name = null, isDefault = null, isOnlyGraph = false,
            nodePatchConfigs = if (changed) configs else emptyMap(), nodeConfigs = configs,
        ).issues
    }

    private val llmRanges = listOf(
        Triple("max_tokens", 16, 200_000),
        Triple("max_rounds", 1, 100),
        Triple("max_turn_tokens", 0, 2_000_000),
        Triple("compaction_threshold_tokens", 1_000, 1_000_000),
        Triple("maxToolResultChars", 500, 200_000),
        Triple("maxWebSearchesHard", 1, 20),
    )

    @Test
    fun `an LLM step's settings at either end of their range, or unset, are accepted`() {
        val low = llmRanges.joinToString(",") { (k, min, _) -> "\"$k\":$min" }
        val high = llmRanges.joinToString(",") { (k, _, max) -> "\"$k\":$max" }
        val unset = llmRanges.joinToString(",") { (k, _, _) -> "\"$k\":null" }
        for (config in listOf(
            """{"output_key":"notes",$low,"compaction_model":"gpt-5.4-nano","helper":"HLP1","temperature":0.35}""",
            """{"output_key":"notes",$high,"compaction_model":"","helper":""}""",
            """{"output_key":"notes",$unset,"compaction_model":null,"helper":null}""",
        )) {
            assertEquals(emptyList(), stepIssues("QUERY_ANALYZER", config), config)
        }
    }

    @Test
    fun `an LLM step's whole-number setting out of its range is an issue on that setting`() {
        for ((setting, min, max) in llmRanges) {
            for (value in listOf("${min - 1}", "${max + 1}", "\"$min\"", "1.5", "true", "[1]")) {
                val issues = stepIssues("GENERATION", """{"output_key":"notes","$setting":$value}""")
                assertEquals(
                    listOf(ValidationIssue("S", setting, "Node 'S': $setting must be a whole number from $min to $max.", null,
                        "AGENT_FLOW_SETTING_OUT_OF_RANGE", mapOf("nodeId" to "S", "setting" to setting, "min" to "$min", "max" to "$max"))),
                    issues, "$setting = $value",
                )
            }
        }
    }

    @Test
    fun `each setting out of range is its own issue`() {
        val issues = stepIssues("GENERATION", """{"output_key":"notes","max_tokens":0,"max_rounds":101,"temperature":3}""")
        assertEquals(listOf("config", "max_tokens", "max_rounds"), issues.map { it.field })
        assertEquals(listOf("AGENT_NODE_TEMPERATURE_INVALID", "AGENT_FLOW_SETTING_OUT_OF_RANGE", "AGENT_FLOW_SETTING_OUT_OF_RANGE"),
            issues.map { it.code })
    }

    @Test
    fun `an LLM step's compaction model and helper are text`() {
        for (setting in listOf("compaction_model", "helper")) {
            for (value in listOf("5", "true", "[\"x\"]", "{}")) {
                val issues = stepIssues("GENERATION", """{"output_key":"notes","$setting":$value}""")
                assertEquals(
                    listOf(ValidationIssue("S", setting, "Node 'S': $setting must be text.", null,
                        "AGENT_STEP_SETTING_TEXT_INVALID", mapOf("nodeId" to "S", "setting" to setting))),
                    issues, "$setting = $value",
                )
            }
        }
    }

    @Test
    fun `a Tools step's result size and hard search cap are in range`() {
        assertEquals(emptyList(), stepIssues("TOOL_EXECUTOR", """{"tools":["web_search"],"max_tool_result_chars":500,"max_web_searches_hard":20}"""))
        assertEquals(emptyList(), stepIssues("TOOL_EXECUTOR", """{"tools":["web_search"],"max_tool_result_chars":200000,"max_web_searches_hard":1}"""))
        val cases = listOf(
            Triple("max_tool_result_chars", "499", "from 500 to 200000"),
            Triple("max_tool_result_chars", "200001", "from 500 to 200000"),
            Triple("max_web_searches_hard", "0", "from 1 to 20"),
            Triple("max_web_searches_hard", "21", "from 1 to 20"),
        )
        for ((setting, value, range) in cases) {
            val issue = stepIssues("TOOL_EXECUTOR", """{"tools":["web_search"],"$setting":$value}""").single()
            assertEquals("S" to setting, issue.stepId to issue.field)
            assertEquals("Node 'S': $setting must be a whole number $range.", issue.message)
        }
    }

    @Test
    fun `a Memory step's recency weight and half-life are numbers in range`() {
        assertEquals(emptyList(), stepIssues("MEMORY", """{"recall_recency_weight":0,"recall_half_life_days":0.1}"""))
        assertEquals(emptyList(), stepIssues("MEMORY", """{"recall_recency_weight":5,"recall_half_life_days":3650}"""))
        assertEquals(emptyList(), stepIssues("MEMORY", """{"recall_recency_weight":0.2,"recall_half_life_days":30}"""))
        val cases = listOf(
            Triple("recall_recency_weight", "-0.1", "0" to "5"),
            Triple("recall_recency_weight", "5.5", "0" to "5"),
            Triple("recall_recency_weight", "\"0.2\"", "0" to "5"),
            Triple("recall_half_life_days", "0.05", "0.1" to "3650"),
            Triple("recall_half_life_days", "3651", "0.1" to "3650"),
        )
        for ((setting, value, range) in cases) {
            assertEquals(
                listOf(ValidationIssue("S", setting, "Node 'S': $setting must be a number from ${range.first} to ${range.second}.", null,
                    "AGENT_STEP_SETTING_NUMBER_OUT_OF_RANGE",
                    mapOf("nodeId" to "S", "setting" to setting, "min" to range.first, "max" to range.second))),
                stepIssues("MEMORY", """{"$setting":$value}"""), "$setting = $value",
            )
        }
    }

    @Test
    fun `a setting is checked on the kind of step that takes it`() {
        // The snake form is a Tools step's, the camel form an LLM step's own.
        assertEquals(emptyList(), stepIssues("GENERATION", """{"output_key":"notes","max_tool_result_chars":1,"max_web_searches_hard":99}"""))
        assertEquals(emptyList(), stepIssues("TOOL_EXECUTOR", """{"tools":[],"maxToolResultChars":1,"max_tokens":0}"""))
        assertEquals(emptyList(), stepIssues("MEMORY", """{"max_tokens":0,"max_rounds":0}"""))
    }

    @Test
    fun `a step's settings are checked when it changes, so an agent saved before stays editable`() {
        assertEquals(emptyList(), stepIssues("GENERATION", """{"output_key":"notes","max_tokens":0}""", changed = false))
        assertEquals(emptyList(), stepIssues("MEMORY", """{"recall_half_life_days":0}""", changed = false))
    }

    // ── Route steps ──────────────────────────────────────────────────────────

    private val routeNames = mapOf("J" to "Judge", "R" to "Check the verdict", "Z" to "Answer", "Y" to "Fallback")

    private val approvedPath = """{"id":"approved","key":"verdict","op":"is","value":"approved"}"""

    private fun rulesEdge(routes: String, extra: String = "") =
        """{"from":"R","condition_type":"rules"$extra,"routes":$routes}"""

    /** Judge writes verdict, then the Route step R leads on to Answer or Fallback. */
    private fun checkRoute(
        paths: String = "[$approvedPath]",
        conditional: List<String> = listOf(rulesEdge("""{"approved":"Z","__default__":"Y"}""")),
        plain: List<String> = emptyList(),
    ) = GraphValidationService.check(
        nodeIds = listOf("J", "R", "Z", "Y"),
        nodeTypeById = mapOf("J" to "QUERY_ANALYZER", "R" to "ROUTE", "Z" to "RESPONSE_GENERATOR", "Y" to "RESPONSE_GENERATOR"),
        entryPoint = "J",
        edgesJson = """{"edges":[${(listOf("""{"from":"J","to":"R"}""", """{"from":"Z","to":"__end__"}""", """{"from":"Y","to":"__end__"}""") + plain).joinToString(",")}],
            "conditional_edges":[${conditional.joinToString(",")}]}""",
        maxIterations = 10,
        name = null,
        isDefault = null,
        isOnlyGraph = false,
        nodePatchConfigs = emptyMap(),
        nodeConfigs = mapOf(
            "J" to """{"output_key":"verdict","input_template":"{original_query}"}""",
            "R" to """{"paths":$paths}""",
            "Z" to """{"output_key":"generated_response","input_template":"{original_query}"}""",
            "Y" to """{"output_key":"generated_response","input_template":"{original_query}"}""",
        ),
        nodeNames = routeNames,
    )

    @Test
    fun `a Route step with its paths and Otherwise is accepted, with or without a blank condition_key`() {
        val paths = """[$approvedPath,
            {"id":"high","key":"verdict.score","op":"greater_than","value":"0.8"},
            {"id":"low","key":"verdict.score","op":"less_than","value":2},
            {"id":"none","key":"verdict","op":"is_empty"},
            {"id":"some","key":"verdict","op":"is_not_empty","value":null},
            {"id":"has","key":"verdict","op":"contains","value":"ok"},
            {"id":"hasnt","key":"verdict","op":"not_contains","value":"bad"},
            {"id":"other","key":"verdict","op":"is_not","value":"approved"}]"""
        val routes = """{"approved":"Z","high":"Z","low":"Y","none":"Y","some":"Y","has":"Z","hasnt":"Y","other":"Z","__default__":"Z"}"""
        for (extra in listOf("", ",\"condition_key\":\"\"", ",\"condition_key\":\" \"")) {
            val result = checkRoute(paths, listOf(rulesEdge(routes, extra)))
            assertEquals(emptyList(), result.issues, extra)
        }
    }

    @Test
    fun `a route type that isn't one of the six is rejected, naming the step`() {
        val issue = checkRoute(conditional = listOf(rulesEdge("""{"approved":"Z","__default__":"Y"}"""),
            """{"from":"J","condition_key":"verdict","condition_type":"regex","routes":{"a":"R"}}""")).issues.first()
        assertEquals(
            ValidationIssue("J", "edges", "Step “Judge” has an unknown route type “regex”; use one of bool, list_empty, value, tool_route, rules, approval.",
                null, "AGENT_CONDITIONAL_EDGE_TYPE_INVALID",
                mapOf("name" to "Judge", "conditionType" to "regex", "allowed" to "bool, list_empty, value, tool_route, rules, approval")),
            issue,
        )
    }

    @Test
    fun `only a Route step routes by rules`() {
        val issues = checkRoute(
            plain = listOf("""{"from":"R","to":"Z"}"""),
            conditional = listOf("""{"from":"J","condition_type":"rules","routes":{"approved":"R","__default__":"R"}}"""),
        ).issues.filter { it.code == "AGENT_RULES_EDGE_NOT_FROM_ROUTE" }
        assertEquals(listOf("J" to "Step “Judge” routes by rules, which only a Route step can do."), issues.map { it.stepId to it.message })
    }

    @Test
    fun `a Route step leads on only through one rules edge`() {
        val cases = listOf(
            "a plain edge too" to checkRoute(plain = listOf("""{"from":"R","to":"Z"}""")),
            "plain edges alone" to checkRoute(conditional = emptyList(), plain = listOf("""{"from":"R","to":"Z"}""", """{"from":"R","to":"Y"}""")),
            "a value edge" to checkRoute(conditional = listOf(
                """{"from":"R","condition_key":"verdict","condition_type":"value","routes":{"approved":"Z","__default__":"Y"}}""")),
            "two rules edges" to checkRoute(conditional = listOf(
                rulesEdge("""{"approved":"Z","__default__":"Y"}"""), rulesEdge("""{"approved":"Y","__default__":"Z"}"""))),
        )
        for ((case, result) in cases) {
            assertEquals(
                listOf(ValidationIssue("R", "edges", "Route “Check the verdict” leads on only through its paths and Otherwise.",
                    null, "AGENT_ROUTE_EDGES_INVALID", mapOf("name" to "Check the verdict"))),
                result.issues, case,
            )
        }
    }

    @Test
    fun `a Route step's edge needs Otherwise and exactly its paths`() {
        fun codes(routes: String, paths: String = "[$approvedPath]") =
            checkRoute(paths, listOf(rulesEdge(routes))).issues.filter { it.stepId == "R" }.map { Triple(it.stepId, it.field, it.message) }

        assertEquals(listOf(Triple("R", "edges", "Route “Check the verdict” needs an Otherwise path.")), codes("""{"approved":"Z"}"""))
        assertEquals(listOf(Triple("R", "edges", "Route “Check the verdict” leads on from “maybe”, which isn't one of its paths.")),
            codes("""{"approved":"Z","maybe":"Z","__default__":"Y"}"""))
        assertEquals(listOf(Triple("R", "edges", "Route “Check the verdict”: connect path “fixable” to a step or End.")),
            codes("""{"approved":"Z","__default__":"Y"}""",
                """[$approvedPath,{"id":"fixable","key":"verdict","op":"is","value":"fixable"}]"""))
        assertEquals(listOf(
            Triple("R", "edges", "Route “Check the verdict” needs an Otherwise path."),
            Triple("R", "edges", "Route “Check the verdict”: connect path “approved” to a step or End."),
        ), checkRoute(conditional = emptyList()).issues.filter { it.stepId == "R" }.map { Triple(it.stepId, it.field, it.message) })
    }

    @Test
    fun `a Route step's paths are checked one by one`() {
        val cases = listOf(
            "[]" to "Route “Check the verdict” needs at least one path.",
            """[{"key":"verdict","op":"is","value":"approved"}]""" to "Route “Check the verdict”: path 1 needs an id.",
            """[$approvedPath,"oops"]""" to "Route “Check the verdict”: path 2 needs an id.",
            """[{"id":"__default__","key":"verdict","op":"is","value":"approved"}]""" to
                "Route “Check the verdict”: path 1 can't be called __default__, which is Otherwise.",
            """[$approvedPath,$approvedPath]""" to "Route “Check the verdict” has two paths called “approved”.",
            """[{"id":"approved","key":" ","op":"is","value":"approved"}]""" to "Route “Check the verdict”: path “approved” needs a key to check.",
            """[{"id":"approved","key":"verdict","op":"matches","value":"a"}]""" to
                "Route “Check the verdict”: path “approved” has an unknown comparison “matches”; use one of is, is_not, contains, not_contains, is_empty, is_not_empty, greater_than, less_than.",
            """[{"id":"approved","key":"verdict","op":"is","value":" "}]""" to "Route “Check the verdict”: path “approved” needs a value to compare with.",
            """[{"id":"approved","key":"verdict","op":"contains"}]""" to "Route “Check the verdict”: path “approved” needs a value to compare with.",
            """[{"id":"approved","key":"verdict","op":"greater_than","value":"high"}]""" to
                "Route “Check the verdict”: path “approved” compares with a number, and “high” isn't one.",
        )
        for ((paths, message) in cases) {
            val issues = checkRoute(paths).issues
            assertTrue(issues.any { it.stepId == "R" && it.field == "config" && it.message == message }, "$paths: $issues")
        }
    }

    @Test
    fun `a Route step inside a flow step is still refused`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validateLoop(goodLoop.replace("\"R\"]", "\"Q\"]"), extra = mapOf("Q" to ("ROUTE" to """{"paths":[$approvedPath]}""")))
        }
        assertTrue(e.message!!.contains("holds LLM and Memory steps only ('Q' is ROUTE)"), e.message)
    }

    @Test
    fun `a raw cycle outside a Loop step is still rejected`() {
        val e = assertFailsWith<IllegalArgumentException> {
            validateLoop(goodLoop, extra = mapOf("A" to ("GENERATION" to """{"output_key":"a"}"""), "B" to ("GENERATION" to """{"output_key":"b"}""")),
                edges = """{"edges":[{"from":"L","to":"A"},{"from":"A","to":"B"},{"from":"B","to":"A"},{"from":"B","to":"Z"},{"from":"Z","to":"__end__"}]}""")
        }
        assertTrue(e.message!!.contains("cycle", ignoreCase = true), e.message)
    }

    // ── Coding agent steps ───────────────────────────────────────────────────

    private val goodCoding = """{"agent":"claude-code","model":"opus","workspace":"repo","input_template":"Fix {plan}",""" +
        """"max_level":"edit","time_limit_minutes":30,"output_key":"coding_result"}"""

    private fun validateCoding(codingConfig: String) = GraphValidationService.validateAgentUpdate(
        nodeIds = listOf("PLAN", "CODE", "Z"),
        nodeTypeById = mapOf("PLAN" to "GENERATION", "CODE" to "CODING_AGENT", "Z" to "RESPONSE_GENERATOR"),
        entryPoint = "PLAN",
        edgesJson = """{"edges":[{"from":"PLAN","to":"CODE"},{"from":"CODE","to":"Z"},{"from":"Z","to":"__end__"}]}""",
        maxIterations = 10,
        name = null,
        isDefault = null,
        isOnlyGraph = false,
        nodePatchConfigs = emptyMap(),
        nodeConfigs = mapOf(
            "PLAN" to """{"output_key":"plan","input_template":"{original_query}"}""",
            "CODE" to codingConfig,
            "Z" to """{"output_key":"generated_response","input_template":"{coding_result}"}""",
        ),
    )

    private fun codingIssues(codingConfig: String) =
        assertFailsWith<GraphValidationException> { validateCoding(codingConfig) }.issues

    @Test
    fun `a Coding agent step on the main path is accepted, with or without its optional settings`() {
        validateCoding(goodCoding)
        validateCoding("""{"agent":"codex","workspace":"repo","input_template":"Fix {plan}"}""")
        for (agent in listOf("claude-code", "codex", "opencode")) {
            validateCoding(goodCoding.replace("claude-code", agent))
        }
        for (level in listOf("read", "edit", "edit_and_run")) {
            validateCoding(goodCoding.replace("\"max_level\":\"edit\"", "\"max_level\":\"$level\""))
        }
        for (minutes in listOf(1, 60)) {
            validateCoding(goodCoding.replace("\"time_limit_minutes\":30", "\"time_limit_minutes\":$minutes"))
        }
    }

    @Test
    fun `a Coding agent step's settings are checked, each on its field with its code`() {
        val issues = codingIssues("""{"agent":"aider","workspace":"  ","max_level":"admin","time_limit_minutes":61}""")
        assertEquals(
            listOf(
                Triple("agent", "CODING_AGENT_UNKNOWN_AGENT", mapOf("nodeId" to "CODE", "agent" to "aider")),
                Triple("workspace", "CODING_AGENT_NO_WORKSPACE", mapOf("nodeId" to "CODE")),
                Triple("max_level", "CODING_AGENT_MAX_LEVEL_INVALID", mapOf("nodeId" to "CODE", "level" to "admin")),
                Triple("time_limit_minutes", "AGENT_FLOW_SETTING_OUT_OF_RANGE",
                    mapOf("nodeId" to "CODE", "setting" to "time_limit_minutes", "min" to "1", "max" to "60")),
            ),
            issues.filter { it.stepId == "CODE" }.map { Triple(it.field, it.code, it.params) },
        )
        assertEquals("Node 'CODE': agent is claude-code, codex or opencode, not 'aider'.", issues.first().message)

        for (minutes in listOf("0", "-5", "\"30\"", "12.5")) {
            val limit = codingIssues(goodCoding.replace("\"time_limit_minutes\":30", "\"time_limit_minutes\":$minutes"))
            assertEquals(listOf("AGENT_FLOW_SETTING_OUT_OF_RANGE"), limit.map { it.code }, minutes)
        }
        assertEquals(listOf("CODING_AGENT_UNKNOWN_AGENT", "CODING_AGENT_NO_WORKSPACE"), codingIssues("{}").map { it.code })
    }

    @Test
    fun `a Coding agent step is refused inside a For each, a Loop and a Parallel step`() {
        val code = "CODE" to ("CODING_AGENT" to """{"agent":"claude-code","workspace":"repo","output_key":"fix"}""")

        val forEach = assertFailsWith<GraphValidationException> {
            validateForEach("""{"items":[1,2],"steps":["A","CODE"],"saves":"answers"}""", extra = mapOf(code))
        }.issues.single { it.code == "CODING_AGENT_IN_FLOW_STEP" }
        assertEquals("F" to "config", forEach.stepId to forEach.field)
        assertEquals(
            "Node 'F': 'CODE' runs a coding agent; only steps outside a For each, Parallel or Loop step can.",
            forEach.message,
        )

        val loop = assertFailsWith<GraphValidationException> {
            validateLoop(goodLoop.replace("\"R\"]", "\"CODE\"]"), extra = mapOf(code))
        }.issues
        assertEquals(listOf(mapOf("nodeId" to "L", "stepId" to "CODE")), loop.filter { it.code == "CODING_AGENT_IN_FLOW_STEP" }.map { it.params })

        val parallel = assertFailsWith<GraphValidationException> {
            validateParallel("""{"branches":[["A"],["CODE"]],"join":["facts","fix"]}""", extra = mapOf(code))
        }.issues
        assertEquals(
            listOf(mapOf("nodeId" to "P", "stepId" to "CODE", "branch" to "2")),
            parallel.filter { it.code == "CODING_AGENT_IN_FLOW_STEP" }.map { it.params },
        )
        assertTrue(listOf(forEach).plus(loop).plus(parallel).none { it.code == "AGENT_INNER_STEP_TYPE_INVALID" || it.code == "AGENT_BRANCH_STEP_TYPE_INVALID" })
    }
}
