package com.genflowly.service

import com.genflowly.models.api.ValidationIssue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Rules 18–21 and readableKeys: every issue at once, on its step and field. */
class GraphDataFlowTest {

    private class Step(val id: String, val type: String, val config: String)

    private fun check(
        steps: List<Step>,
        edges: String,
        entry: String = steps.first().id,
        requestVariables: Boolean = false,
        toolNames: Set<String>? = null,
        names: Map<String, String> = emptyMap(),
        storedConfigs: Map<String, String>? = null,
        changed: Set<String> = steps.map { it.id }.toSet(),
    ) = GraphValidationService.check(
        nodeIds = steps.map { it.id },
        nodeTypeById = steps.associate { it.id to it.type },
        entryPoint = entry,
        edgesJson = edges,
        maxIterations = 10,
        name = null,
        isDefault = null,
        isOnlyGraph = false,
        nodePatchConfigs = steps.filter { it.id in changed }.associate { it.id to it.config },
        nodeConfigs = steps.associate { it.id to it.config },
        requestVariables = requestVariables,
        toolNames = toolNames,
        nodeNames = names,
        storedConfigs = storedConfigs,
    )

    private fun chain(vararg ids: String) =
        """{"edges":[${(ids.toList() + "__end__").zipWithNext { a, b -> """{"from":"$a","to":"$b"}""" }.joinToString(",")}]}"""

    private fun llm(id: String, out: String, template: String = "{original_query}", extra: String = "") =
        Step(id, "QUERY_ANALYZER", """{"output_key":"$out","input_template":"$template"$extra}""")

    private fun answer(id: String, template: String = "{original_query}") =
        Step(id, "RESPONSE_GENERATOR", """{"output_key":"generated_response","input_template":"$template"}""")

    private fun List<ValidationIssue>.messages() = map { it.message }

    /** An issue as the apps get it: the English, and the code and params they translate it by. */
    private fun issue(stepId: String, field: String?, message: String, code: String, vararg params: Pair<String, String>) =
        ValidationIssue(stepId, field, message, null, code, mapOf(*params))

    // ── Rule 18: an answer on every path to End ──────────────────────────────

    @Test
    fun `a step writes its output name, else its fields' keys, else its type's default from the shared file`() {
        fun obj(text: String) = Json.parseToJsonElement(text).jsonObject
        assertEquals(GraphDataFlow.ANSWER, GraphDataFlow.outputKeyOf("GENERATION", obj("""{"input_template":"{original_query}"}""")))
        assertEquals(GraphDataFlow.ANSWER, GraphDataFlow.outputKeyOf("GENERATION", obj("""{"output_key":"  "}""")))
        assertEquals("draft", GraphDataFlow.outputKeyOf("GENERATION", obj("""{"output_key":"draft"}""")))
        assertEquals(null, GraphDataFlow.outputKeyOf("GENERATION", obj("""{"output":[{"key":"a","label":"A","type":"text"}]}""")))
        assertEquals(null, GraphDataFlow.outputKeyOf("QUERY_ANALYZER", obj("{}")))
        assertTrue(GraphDataFlow.writesAnswer("GENERATION", null))
        assertFalse(GraphDataFlow.writesAnswer("RESPONSE_GENERATOR", obj("{}")))
    }

    @Test
    fun `every path to End writing the answer passes`() {
        assertEquals(emptyList(), check(listOf(llm("A", "notes"), answer("B", "{notes}")), chain("A", "B")).issues)
    }

    @Test
    fun `a path to End with no answer is an issue on the step that ends it`() {
        val steps = listOf(llm("A", "mood"), answer("B"), llm("C", "notes"))
        val edges = """{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
            "conditional_edges":[{"from":"A","condition_key":"mood","condition_type":"value","routes":{"happy":"B","__default__":"C"}}]}"""
        val issues = check(steps, edges).issues

        assertEquals(listOf(issue("C", null, "Step 'C' ends the run on a path where no step writes the answer.",
            "AGENT_STEP_ENDS_WITHOUT_ANSWER", "stepId" to "C")), issues)
    }

    // ── Rule 19: Parallel branches write different keys ──────────────────────

    @Test
    fun `branches writing different keys pass, the same key is an issue`() {
        fun parallel(bKey: String) = check(
            listOf(Step("P", "PARALLEL", """{"branches":[["A"],["B"]],"join":["facts","$bKey"]}"""),
                llm("A", "facts"), llm("B", bKey), answer("Z", "{facts}")),
            chain("P", "Z"),
        ).issues

        assertEquals(emptyList(), parallel("tips"))
        assertEquals(listOf(issue("P", "branches", "Step 'P': branches 1 and 2 both write 'facts'; each branch writes its own keys.",
            "AGENT_BRANCHES_WRITE_SAME_KEY", "stepId" to "P", "first" to "1", "second" to "2", "key" to "facts")),
            parallel("facts"))
    }

    // ── Rule 20: reads ───────────────────────────────────────────────────────

    @Test
    fun `reading a key written on every path passes, on only one path is an issue`() {
        fun graph(cWrites: String) = check(
            listOf(llm("A", "mood"), llm("B", "notes"), llm("C", cWrites), answer("Z", "{notes}")),
            """{"edges":[{"from":"B","to":"Z"},{"from":"C","to":"Z"},{"from":"Z","to":"__end__"}],
               "conditional_edges":[{"from":"A","condition_key":"mood","condition_type":"value","routes":{"happy":"B","__default__":"C"}}]}""",
        ).issues

        assertEquals(emptyList(), graph("notes"))
        assertEquals(listOf(issue("Z", "input_template", "Step 'Z' reads 'notes' before every path to it has written it.",
            "AGENT_STEP_READS_BEFORE_WRITTEN", "stepId" to "Z", "key" to "notes")),
            graph("other"))
    }

    @Test
    fun `reading a key no step writes is an issue, unless the agent runs for a request type`() {
        val steps = listOf(llm("A", "notes"), answer("Report", "{notes} {verdicts}"))

        assertEquals(listOf(issue("Report", "input_template", "Step 'Report' reads 'verdicts', which no step writes.",
            "AGENT_STEP_READS_UNWRITTEN", "stepId" to "Report", "key" to "verdicts")),
            check(steps, chain("A", "Report")).issues)
        assertEquals(emptyList(), check(steps, chain("A", "Report"), requestVariables = true).issues)
    }

    @Test
    fun `optional sections, request variables and run values need no writer before the step`() {
        val steps = listOf(
            llm("Revise", "draft", "Draft: {original_query}{?issues} Issues: {issues}{/issues} {{tone}} {current_date}"),
            llm("Critique", "issues", "{draft}"),
            answer("Z", "{draft}"),
        )
        assertEquals(emptyList(), check(steps, chain("Revise", "Critique", "Z")).issues)
    }

    @Test
    fun `item is only for steps inside a For each step`() {
        val outside = check(listOf(llm("A", "x", "{item.vendor}", ""","model_override":"{item.model}""""), answer("Z", "{x}")),
            chain("A", "Z")).issues
        assertEquals(listOf(
            issue("A", "input_template", "Step 'A' reads {item.vendor}, but {item…} is only for steps inside a For each step.",
                "AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH", "stepId" to "A", "placeholder" to "{item.vendor}"),
            issue("A", "model_override", "Step 'A' uses {item…} in model_override, but {item…} is only for steps inside a For each step.",
                "AGENT_STEP_USES_ITEM_OUTSIDE_FOR_EACH", "stepId" to "A", "field" to "model_override"),
        ), outside)

        val inside = check(listOf(
            Step("F", "FOR_EACH", """{"items":[{"vendor":"openai","model":"gpt-5.4-nano"}],"steps":["A"],"saves":"answers"}"""),
            llm("A", "x", "{item.vendor}", ""","model_override":"{item.model}""""), answer("Z", "{answers}")),
            chain("F", "Z")).issues
        assertEquals(emptyList(), inside)
    }

    @Test
    fun `a loop exit and a route read keys too`() {
        val issues = check(listOf(
            Step("L", "LOOP", """{"steps":["C"],"exit":{"key":"approved","type":"bool"},"maxPasses":3}"""),
            llm("C", "verdict"), answer("Z", "{verdict}")),
            chain("L", "Z")).issues
        assertEquals(listOf("Step 'L' exits on 'approved', which none of its steps writes."), issues.messages())
    }

    // ── Route steps ──────────────────────────────────────────────────────────

    private fun route(id: String, vararg keys: String) = Step(id, "ROUTE",
        """{"paths":[${keys.mapIndexed { i, k -> """{"id":"p$i","key":"$k","op":"is_not_empty"}""" }.joinToString(",")}]}""")

    private fun rules(from: String, vararg routes: Pair<String, String>) =
        """{"from":"$from","condition_type":"rules","routes":{${routes.joinToString(",") { (l, t) -> """"$l":"$t"""" }}}}"""

    private val routeNames = mapOf("R" to "Check the verdict")

    @Test
    fun `a Route step's keys written before it pass, and it reads everything written before it`() {
        val steps = listOf(llm("A", "verdict"), route("R", "verdict", "verdict.score", "original_query"), answer("Y"), answer("Z", "{verdict}"))
        val edges = """{"edges":[{"from":"A","to":"R"},{"from":"Y","to":"__end__"},{"from":"Z","to":"__end__"}],
            "conditional_edges":[${rules("R", "p0" to "Z", "p1" to "Z", "p2" to "Y", "__default__" to "Y")}]}"""
        val result = check(steps, edges, names = routeNames)

        assertEquals(emptyList(), result.issues)
        assertTrue(result.readableKeys.getValue("R").any { it.key == "verdict" && it.sourceStepId == "A" }, result.readableKeys.toString())
        assertTrue(result.readableKeys.getValue("Z").any { it.key == "verdict" }, result.readableKeys.toString())
    }

    @Test
    fun `a Route step checking a key no step writes is an issue naming the Route, unless the agent runs for a request type`() {
        val steps = listOf(llm("A", "notes"), route("R", "verdict.score"), answer("Y"), answer("Z"))
        val edges = """{"edges":[{"from":"A","to":"R"},{"from":"Y","to":"__end__"},{"from":"Z","to":"__end__"}],
            "conditional_edges":[${rules("R", "p0" to "Z", "__default__" to "Y")}]}"""

        assertEquals(listOf(issue("R", "config", "Route “Check the verdict” checks “verdict”, which no step writes.",
            "AGENT_ROUTE_READS_UNWRITTEN", "name" to "Check the verdict", "key" to "verdict")),
            check(steps, edges, names = routeNames).issues)
        assertEquals(emptyList(), check(steps, edges, requestVariables = true, names = routeNames).issues)
    }

    @Test
    fun `a Route step checking a key written on one path only is an issue`() {
        val steps = listOf(llm("A", "mood"), llm("B", "verdict"), llm("C", "other"), route("R", "verdict"), answer("Y"), answer("Z"))
        val edges = """{"edges":[{"from":"B","to":"R"},{"from":"C","to":"R"},{"from":"Y","to":"__end__"},{"from":"Z","to":"__end__"}],
            "conditional_edges":[{"from":"A","condition_key":"mood","condition_type":"value","routes":{"happy":"B","__default__":"C"}},
            ${rules("R", "p0" to "Z", "__default__" to "Y")}]}"""

        assertEquals(listOf(issue("R", "config", "Route “Check the verdict” checks “verdict” before every path to it has written it.",
            "AGENT_ROUTE_READS_BEFORE_WRITTEN", "name" to "Check the verdict", "key" to "verdict")),
            check(steps, edges, names = routeNames).issues)
    }

    @Test
    fun `a Route step's path to End needs the answer written before it`() {
        val steps = listOf(llm("A", "verdict"), route("R", "verdict"), answer("Z"))
        val edges = """{"edges":[{"from":"A","to":"R"},{"from":"Z","to":"__end__"}],
            "conditional_edges":[${rules("R", "p0" to "Z", "__default__" to "__end__")}]}"""

        assertEquals(listOf(issue("R", null, "Step 'R' ends the run on a path where no step writes the answer.",
            "AGENT_STEP_ENDS_WITHOUT_ANSWER", "stepId" to "R")), check(steps, edges).issues)
    }

    // ── Rule 21: tools exist ─────────────────────────────────────────────────

    @Test
    fun `a tool that isn't built-in or the owner's own is a warning, not an issue`() {
        val steps = listOf(llm("A", "notes", extra = ""","tools":["web_search","my_crm","nope"]"""), answer("Z", "{notes}"))
        val result = check(steps, chain("A", "Z"), toolNames = setOf("web_search", "my_crm"))

        assertEquals(emptyList(), result.issues)
        assertEquals(listOf(issue("A", "tools", "Step 'A' lists tool 'nope', which doesn't exist.",
            "AGENT_STEP_TOOL_UNKNOWN", "stepId" to "A", "tool" to "nope")), result.warnings)
    }

    @Test
    fun `on a save, a tool a step lists anew must exist`() {
        val steps = listOf(llm("A", "notes", extra = ""","tools":["web_search","my_crm","nope"]"""), answer("Z", "{notes}"))
        val stored = mapOf("A" to """{"output_key":"notes","tools":["web_search"]}""")
        val result = check(steps, chain("A", "Z"), toolNames = setOf("web_search", "my_crm"), storedConfigs = stored)

        assertEquals(listOf(issue("A", "tools", "Step 'A' lists tool 'nope', which doesn't exist.",
            "AGENT_STEP_TOOL_UNKNOWN", "stepId" to "A", "tool" to "nope")), result.issues)
        assertEquals(emptyList(), result.warnings)
        // A new agent: no step has listed anything yet.
        assertEquals(listOf("nope"), check(steps, chain("A", "Z"), toolNames = setOf("web_search", "my_crm"),
            storedConfigs = emptyMap()).issues.map { it.params?.get("tool") })
    }

    @Test
    fun `on a save, a tool the step already listed and the owner has since lost is a warning`() {
        val steps = listOf(llm("A", "notes", template = "{original_query}!", extra = ""","tools":["web_search","gone"]"""),
            llm("B", "more", extra = ""","tools":["gone"]"""), answer("Z", "{notes}{more}"))
        val stored = mapOf("A" to """{"output_key":"notes","tools":["gone"]}""", "B" to """{"output_key":"more","tools":["gone"]}""")
        val edges = chain("A", "B", "Z")
        val result = check(steps, edges, toolNames = setOf("web_search"), storedConfigs = stored, changed = setOf("A"))

        assertEquals(emptyList(), result.issues)
        assertEquals(listOf("A", "B"), result.warnings.map { it.stepId })
    }

    @Test
    fun `a stored step of a removed type is a warning and reads as an LLM step`() {
        val steps = listOf(Step("A", "WEB_SEARCH", """{"output_key":"notes"}"""), answer("Z", "{notes}"))
        val result = check(steps, chain("A", "Z"))

        assertEquals(emptyList(), result.issues)
        assertEquals(listOf("A"), result.warnings.map { it.stepId })
        assertTrue(result.readableKeys.getValue("Z").any { it.key == "notes" && it.sourceStepId == "A" })
    }

    // ── Coding agent steps ───────────────────────────────────────────────────

    private fun coding(id: String, template: String = "{plan}", extra: String = "") =
        Step(id, "CODING_AGENT", """{"agent":"claude-code","workspace":"repo","input_template":"$template"$extra}""")

    @Test
    fun `a Coding agent step's Response is readable after it, under its name or coding_result`() {
        val byDefault = check(listOf(llm("A", "plan"), coding("C"), answer("Z", "{coding_result}")), chain("A", "C", "Z"))
        assertEquals(emptyList(), byDefault.issues)
        assertTrue(byDefault.readableKeys.getValue("Z").any {
            it.key == "coding_result" && it.sourceStepId == "C" && it.sourceType == "CODING_AGENT" && it.label == "Coding agent's answer"
        }, byDefault.readableKeys.toString())

        val named = check(
            listOf(llm("A", "plan"), coding("C", extra = ""","output_key":"fix_summary""""), answer("Z", "{fix_summary}")),
            chain("A", "C", "Z"),
        )
        assertEquals(emptyList(), named.issues)
        assertTrue(named.readableKeys.getValue("Z").none { it.key == "coding_result" }, named.readableKeys.toString())
    }

    @Test
    fun `a Coding agent step's Prompt reads only keys written before it`() {
        val result = check(listOf(llm("A", "plan"), coding("C", "{plan} {review}"), answer("Z", "{coding_result}")), chain("A", "C", "Z"))
        assertEquals(listOf("C" to "input_template"), result.issues.map { it.stepId to it.field }, result.issues.toString())
        assertEquals("AGENT_STEP_READS_UNWRITTEN", result.issues.single().code)
        assertEquals("review", result.issues.single().params?.get("key"))
    }

    // ── Every issue at once ──────────────────────────────────────────────────

    @Test
    fun `a graph with three problems returns all three issues`() {
        val steps = listOf(
            llm("A", "notes", extra = ""","temperature":3"""),
            llm("B", "summary", "{verdicts}"),
        )
        val issues = check(steps, chain("A", "B")).issues

        assertEquals(3, issues.size, issues.toString())
        assertEquals(listOf("A" to "config", "B" to "input_template", "B" to null), issues.map { it.stepId to it.field })
        assertTrue(issues[0].message.contains("temperature must be a number from 0 to 2"))
        assertTrue(issues[1].message.contains("reads 'verdicts', which no step writes"))
        assertTrue(issues[2].message.contains("no step writes the answer"))
    }

    @Test
    fun `saving an agent with problems throws every issue`() {
        val e = runCatching {
            GraphValidationService.validateAgentUpdate(
                nodeIds = listOf("A", "B"), nodeTypeById = mapOf("A" to "QUERY_ANALYZER", "B" to "QUERY_ANALYZER"),
                entryPoint = "A", edgesJson = chain("A", "B"), maxIterations = 10, name = null, isDefault = null,
                isOnlyGraph = false,
                nodePatchConfigs = mapOf("A" to """{"output_key":"notes","temperature":3}""", "B" to """{"output_key":"x","input_template":"{verdicts}"}"""),
            )
        }.exceptionOrNull() as GraphValidationException
        assertEquals(3, e.issues.size)
    }

    // ── The claim comparison ─────────────────────────────────────────────────

    private val claimComparison = listOf(
        Step("Vendors", "FOR_EACH", """{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],"steps":["Answer"],"saves":"answers"}"""),
        Step("Answer", "QUERY_ANALYZER", """{"input_template":"Question: {original_query}","vendor":"{item.vendor}","model_override":"{item.model}",
            "output":[{"key":"answer","label":"Answer","type":"text"},{"key":"claims","label":"Claims","type":"list","fields":[{"key":"text","label":"Claim","type":"text"}]}]}"""),
        Step("Extract", "QUERY_ANALYZER", """{"input_template":"{answers}","output":[{"key":"atomic","label":"Atomic claims","type":"list","fields":[{"key":"text","label":"Claim","type":"text"}]}]}"""),
        Step("Align", "QUERY_ANALYZER", """{"input_template":"{atomic}","tools":["similarity"],"output":[{"key":"matrix","label":"Agreement","type":"text"},
            {"key":"disputed","label":"Disputed claims","type":"list","fields":[{"key":"text","label":"Claim","type":"text"}]}]}"""),
        Step("Claims", "FOR_EACH", """{"itemsFrom":"disputed","steps":["Check"],"saves":"evidence","maxParallel":3}"""),
        Step("Check", "QUERY_ANALYZER", """{"input_template":"{item.text}","tools":["web_search"],"maxWebSearches":3,
            "output":[{"key":"verdict","label":"Verdict","type":"choice","choices":["supported","contradicted","no evidence"]}]}"""),
        Step("Report", "RESPONSE_GENERATOR", """{"output_key":"generated_response","input_template":"{matrix} {evidence}"}"""),
    )

    @Test
    fun `claim comparison is valid and each step reads only what came before it`() {
        val result = check(claimComparison, chain("Vendors", "Extract", "Align", "Claims", "Report"), toolNames = setOf("web_search", "similarity"))

        assertEquals(emptyList(), result.issues)
        val answerKeys = result.readableKeys.getValue("Answer").associateBy { it.key }
        assertEquals("Prompt", answerKeys.getValue("original_query").label)
        assertEquals(listOf("vendor", "model"), answerKeys.getValue("item").fields)
        val checkItem = result.readableKeys.getValue("Check").single { it.key == "item" }
        assertEquals(listOf("text"), checkItem.fields)
        val reportKeys = result.readableKeys.getValue("Report").map { it.key }
        assertTrue("matrix" in reportKeys && "evidence" in reportKeys, reportKeys.toString())
        assertFalse("verdict" in reportKeys)
        assertFalse("item" in reportKeys)
        val matrix = result.readableKeys.getValue("Report").single { it.key == "matrix" }
        assertEquals(Triple("Agreement", "Align", "QUERY_ANALYZER"), Triple(matrix.label, matrix.sourceStepId, matrix.sourceType))
    }

    @Test
    fun `Report reading verdicts names Report and the key`() {
        val broken = claimComparison.map {
            if (it.id == "Report") Step("Report", "RESPONSE_GENERATOR", """{"output_key":"generated_response","input_template":"{matrix} {verdicts}"}""") else it
        }
        val issues = check(broken, chain("Vendors", "Extract", "Align", "Claims", "Report")).issues

        assertEquals(listOf(issue("Report", "input_template", "Step 'Report' reads 'verdicts', which no step writes.",
            "AGENT_STEP_READS_UNWRITTEN", "stepId" to "Report", "key" to "verdicts")), issues)
    }
}
