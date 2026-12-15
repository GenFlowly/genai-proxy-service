package com.genflowly.service

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Rule 24: an Approval step shows an LLM or Coding agent step that runs before
 * it, may send back to an LLM step at or before that one, allows 1 to 5
 * rounds, and leads on only through Approved, Not approved and, when it sends
 * back, Ask for changes. That Ask for changes route is the one backward link a
 * graph may hold; every other cycle is still refused.
 */
class ApprovalStepValidationTest {

    private val names = mapOf("M" to "Memory", "D" to "Draft", "E" to "Polish", "A" to "Approval", "S" to "Send", "N" to "Decline")

    private fun approvalEdge(routes: String, from: String = "A") =
        """{"from":"$from","condition_type":"approval","routes":$routes}"""

    private val goodRoutes = """{"approved":"S","changes":"D","not_approved":"N"}"""

    /** Memory → Draft → Polish → Approval; Approved goes to Send, Not approved to Decline. */
    private fun check(
        approval: String = """{"show":"D","question":"Send this email?","send_back":"D","max_rounds":3}""",
        conditional: List<String> = listOf(approvalEdge(goodRoutes)),
        plain: List<String> = emptyList(),
        send: String = """{"output_key":"sent","input_template":"Send exactly: {approved}"}""",
    ) = GraphValidationService.check(
        nodeIds = listOf("M", "D", "E", "A", "S", "N"),
        nodeTypeById = mapOf("M" to "MEMORY", "D" to "GENERATION", "E" to "GENERATION", "A" to "APPROVAL",
            "S" to "GENERATION", "N" to "GENERATION"),
        entryPoint = "M",
        edgesJson = """{"edges":[${(listOf("""{"from":"M","to":"D"}""", """{"from":"D","to":"E"}""", """{"from":"E","to":"A"}""",
            """{"from":"S","to":"__end__"}""", """{"from":"N","to":"__end__"}""") + plain).joinToString(",")}],
            "conditional_edges":[${conditional.joinToString(",")}]}""",
        maxIterations = 10,
        name = null,
        isDefault = null,
        isOnlyGraph = false,
        nodePatchConfigs = emptyMap(),
        nodeConfigs = mapOf(
            "M" to "{}",
            "D" to """{"output_key":"generated_response","input_template":"{original_query}"}""",
            "E" to """{"output_key":"polished","input_template":"{generated_response}"}""",
            "A" to approval,
            "S" to send,
            "N" to """{"output_key":"declined","input_template":"{approval.note}"}""",
        ),
        nodeNames = names,
    )

    private fun codes(result: GraphDataFlow.Result) = result.issues.map { it.code }

    @Test
    fun `the editor's empty condition key on an Approval route is no routing value to check`() {
        val result = check(conditional = listOf(
            """{"from":"A","condition_key":"","condition_type":"approval","routes":$goodRoutes}"""))
        assertEquals(emptyList(), result.issues)
    }

    @Test
    fun `an Approval step that sends back to the step it shows is accepted, and later steps read what it saves`() {
        val result = check()
        assertEquals(emptyList(), result.issues)
        assertTrue(result.readableKeys.getValue("S").any { it.key == "approved" })
        assertTrue(result.readableKeys.getValue("N").any { it.key == "approval" })
    }

    @Test
    fun `without Send back it needs no Ask for changes route, and may show a step before the one just ahead`() {
        val result = check(approval = """{"show":"D"}""",
            conditional = listOf(approvalEdge("""{"approved":"S","not_approved":"N"}""")))
        assertEquals(emptyList(), result.issues)
    }

    @Test
    fun `it must show an earlier step that gives a response`() {
        assertEquals(listOf("AGENT_APPROVAL_SHOW_MISSING"), codes(check(approval = """{"send_back":"D"}""")))
        assertEquals(listOf("AGENT_APPROVAL_SHOW_NOT_EARLIER"), codes(check(approval = """{"show":"S"}""",
            conditional = listOf(approvalEdge("""{"approved":"S","not_approved":"N"}""")))))
        assertEquals(listOf("AGENT_APPROVAL_SHOW_NO_RESPONSE"), codes(check(approval = """{"show":"M"}""",
            conditional = listOf(approvalEdge("""{"approved":"S","not_approved":"N"}""")))))
    }

    @Test
    fun `it can only send back to an LLM step at or before the step it shows`() {
        for (sendBack in listOf("M", "E", "S")) {
            val result = check(approval = """{"show":"D","send_back":"$sendBack"}""",
                conditional = listOf(approvalEdge("""{"approved":"S","changes":"$sendBack","not_approved":"N"}""")))
            assertTrue("AGENT_APPROVAL_SEND_BACK_INVALID" in codes(result), sendBack)
        }
    }

    @Test
    fun `Ask for changes goes to its Send back step, and only when it has one`() {
        assertEquals(listOf("AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH"),
            codes(check(conditional = listOf(approvalEdge("""{"approved":"S","changes":"M","not_approved":"N"}""")))))
        assertEquals(listOf("AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH"),
            codes(check(conditional = listOf(approvalEdge("""{"approved":"S","not_approved":"N"}""")))))
        assertEquals(listOf("AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH"),
            codes(check(approval = """{"show":"D"}""")))
    }

    @Test
    fun `it leads on only through its approval routes`() {
        assertTrue("AGENT_APPROVAL_EDGES_INVALID" in
            codes(check(conditional = listOf(approvalEdge("""{"approved":"S","changes":"D"}""")))))
        assertEquals(listOf("AGENT_APPROVAL_EDGES_INVALID"),
            codes(check(conditional = listOf(approvalEdge("""{"approved":"S","changes":"D","not_approved":"N","maybe":"N"}""")))))
        assertTrue("AGENT_APPROVAL_EDGES_INVALID" in codes(check(plain = listOf("""{"from":"A","to":"S"}"""))))
        assertTrue("AGENT_APPROVAL_EDGES_INVALID" in codes(check(conditional = emptyList(), plain = listOf("""{"from":"A","to":"S"}"""))))
    }

    @Test
    fun `rounds are a whole number from 1 to 5`() {
        for (rounds in listOf("0", "6", "\"3\"", "2.5")) {
            val result = check(approval = """{"show":"D","send_back":"D","max_rounds":$rounds}""")
            assertEquals(listOf("AGENT_APPROVAL_ROUNDS_INVALID"), codes(result), rounds)
        }
        for (rounds in listOf("1", "5")) {
            assertEquals(emptyList(), check(approval = """{"show":"D","send_back":"D","max_rounds":$rounds}""").issues, rounds)
        }
    }

    @Test
    fun `the Send back route is the only backward link allowed`() {
        val result = check(plain = listOf("""{"from":"S","to":"D"}"""))
        assertTrue("AGENT_GRAPH_HAS_CYCLE" in codes(result), codes(result).toString())
    }

    @Test
    fun `only an Approval step routes on an approval`() {
        val result = check(conditional = listOf(approvalEdge(goodRoutes),
            approvalEdge("""{"approved":"A","not_approved":"N"}""", from = "M")),
            plain = emptyList())
        assertTrue("AGENT_APPROVAL_EDGE_NOT_FROM_APPROVAL" in codes(result), codes(result).toString())
    }

    @Test
    fun `an Approval step can't go inside a Loop`() {
        val issue = kotlin.runCatching {
            GraphValidationService.validateAgentUpdate(
                nodeIds = listOf("L", "C", "A", "Z"),
                nodeTypeById = mapOf("L" to "LOOP", "C" to "GENERATION", "A" to "APPROVAL", "Z" to "RESPONSE_GENERATOR"),
                entryPoint = "L",
                edgesJson = """{"edges":[{"from":"L","to":"Z"},{"from":"Z","to":"__end__"}]}""",
                maxIterations = 10,
                name = null,
                isDefault = null,
                isOnlyGraph = false,
                nodePatchConfigs = emptyMap(),
                nodeConfigs = mapOf(
                    "L" to """{"steps":["C","A"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}""",
                    "C" to """{"output_key":"verdict"}""",
                    "A" to """{"show":"C"}""",
                    "Z" to """{"output_key":"generated_response"}""",
                ),
            )
        }.exceptionOrNull()
        assertTrue(issue?.message.orEmpty().contains("can't go inside For each, Parallel or Loop"), issue?.message)
    }
}
