import Testing
import Foundation
@testable import AI_Wrapper

/// The agents list's reading of an agent: steps in plain words, tool loops, folding.
struct AgentPathTests {
    private static let nodeTypeCodes = [
        "GENERATION", "RESPONSE_GENERATOR", "TOOL_EXECUTOR", "MEMORY", "HUMAN_INPUT", "APPROVAL",
        "QUERY_ANALYZER", "QUERY_REWRITER", "RESULT_RANKER", "FOR_EACH", "LOOP", "PARALLEL", "ROUTE",
        "CODING_AGENT",
    ]

    private func titles(_ path: AgentPath) -> [String] { path.chips.map(\.title) }

    @Test func aSimpleAgentReadsAsItsStepsWithTheToolLoopOnTheAnsweringStep() {
        let path = AgentPath(agent: AgentFixtures.systemDefault)
        #expect(titles(path) == ["Memory", "Agent"])
        #expect(path.chips.map(\.line) == ["Memory", "Answers"])
        #expect(path.chips[1].callsTools && path.chips[1].toolCount == 8)
        #expect(!path.chips[0].callsTools)
        #expect(path.summaryLine == "Memory → Agent ↻8 → End")
        #expect(path.stepCount == 2)
        #expect(path.callsTools && path.maxRounds == 40)
        #expect(path.toolNames.count == 8)
        #expect(path.toolChips.map(\.label) == ["Knowledge", "Web search", "PDF", "Todos", "Files ×3", "Helpers"])
        #expect(path.helperCount == 3)
        #expect(path.toolStepCount == 1)
    }

    @Test func aHundredStepsFoldIntoFirstAnswerAndLastWithTheHiddenToolSteps() {
        let path = AgentPath(agent: AgentFixtures.hundredSteps)
        #expect(path.stepCount == 100)
        #expect(titles(path) == ["Intake", "+97 steps", "Writer", "Final check"])
        #expect(path.chips[1].kind == .folded && path.chips[1].hiddenToolSteps == 3)
        #expect(path.chips[2].callsTools && path.chips[2].toolCount == 8)
        #expect(path.chips[3].line == "Human check")
        #expect(path.summaryLine == "Intake → +97 steps → Writer ↻8 → Final check → End")
        #expect(path.maxRounds == 100)
    }

    @Test func foldedStepsCountTheStepsInsideFlowStepsAndTheBranchOnlyOnes() {
        let path = AgentPath(agent: AgentFixtures.claimComparison)
        #expect(path.stepCount == 9)
        // Extract, Align, For each claim and its Check evidence step, and Revise (a side path)
        #expect(titles(path) == ["3 vendors", "+5 steps", "Report", "Reviewer"])
        #expect(path.chips[0].kind == .forEach && path.chips[0].line == "For each")
        // Align and Check evidence call tools
        #expect(path.chips[1].hiddenToolSteps == 2)
        #expect(path.chips[2].line == "Answers")
        #expect(path.chips[3].line == "LLM Loop")
        #expect(path.toolChips.map(\.label) == ["Similarity", "Web search"])
        #expect(path.toolStepCount == 2)
    }

    @Test func aNonAnsweringStepWithToolsCarriesTheLoopMarkToo() {
        let path = AgentPath(agent: AgentFixtures.deepResearch)
        #expect(titles(path) == ["Classify", "+2 steps", "Drafting", "Review"])
        // Gather calls tools and is folded: the chip counts it
        #expect(path.chips[1].hiddenToolSteps == 1)

        let gather = AgentPath(agent: Self.agent(
            nodes: [("ask", "GENERATION", "Ask", ["output_key": "q"]), ("tools", "TOOL_EXECUTOR", "Tools", ["tools": ["web_search"]]), ("answer", "GENERATION", "Answer", [:])],
            plain: [("tools", "ask"), ("answer", AgentPath.endId)],
            conditional: [["from": "ask", "condition_key": "tool_route", "condition_type": "tool_route", "routes": ["builtin": "tools", "caller": AgentPath.endId, "none": "answer"]]],
            entry: "ask"
        ))
        #expect(titles(gather) == ["Ask", "Answer"])
        #expect(gather.chips[0].callsTools && gather.chips[0].toolCount == 1)
        #expect(gather.chips[1].line == "Answers" && !gather.chips[1].callsTools)
        #expect(gather.summaryLine == "Ask ↻1 → Answer → End")
    }

    @Test func routesFollowTheirFirstRouteAndCountTheOtherLanesAsFolded() {
        let path = AgentPath(agent: Self.agent(
            nodes: [
                ("classify", "GENERATION", "Classify", ["output_key": "intent"]),
                ("check", "HUMAN_INPUT", "Human check", [:]),
                ("billing", "GENERATION", "Billing answer", [:]),
                ("general", "GENERATION", "General answer", [:]),
            ],
            plain: [("check", "billing"), ("billing", AgentPath.endId), ("general", AgentPath.endId)],
            conditional: [["from": "classify", "condition_key": "intent", "condition_type": "value", "routes": ["billing": "check", "__default__": "general"]]],
            entry: "classify"
        ))
        #expect(titles(path) == ["Classify", "+1 step", "Human check", "Billing answer"])
    }

    @Test func anApprovalStepGoesOnThroughApprovedAndNamesItself() {
        let path = AgentPath(agent: Self.agent(
            nodes: [
                ("draft", "GENERATION", "Draft", ["output_key": "draft"]),
                ("approval", "APPROVAL", "Approval", ["show": "draft", "send_back": "draft"]),
                ("send", "GENERATION", "Send", [:]),
            ],
            plain: [("draft", "approval"), ("send", AgentPath.endId)],
            conditional: [["from": "approval", "condition_key": "", "condition_type": "approval",
                           "routes": ["approved": "send", "changes": "draft", "not_approved": AgentPath.endId]]],
            entry: "draft"
        ))
        #expect(titles(path) == ["Draft", "Approval", "Send"])
        #expect(path.chips[1].line == "Approval")
        #expect(path.chips[1].kind == .human)
    }

    @Test func loopAndParallelChipsSayWhatTheyAre() {
        let path = AgentPath(agent: Self.agent(
            nodes: [
                ("draft", "GENERATION", "Draft", ["output_key": "draft"]),
                ("review", "LOOP", "Review loop", ["steps": ["critique"], "maxPasses": 3]),
                ("critique", "GENERATION", "Critique", ["output_key": "critique"]),
                ("research", "PARALLEL", "Research in parallel", ["branches": [["facts"], ["tips"]]]),
                ("facts", "GENERATION", "Facts", ["output_key": "facts"]),
                ("tips", "GENERATION", "Tips", ["output_key": "tips"]),
            ],
            plain: [("draft", "review"), ("review", "research"), ("research", AgentPath.endId)],
            entry: "draft"
        ))
        #expect(titles(path) == ["Draft", "Review loop", "Research in parallel"])
        #expect(path.chips.map(\.line) == ["LLM Loop", "Loop · ≤ 3", "Parallel"])
        #expect(path.stepCount == 6)
    }

    @Test func aForEachIsNamedByItsItems() {
        #expect(AgentPath.forEachTitle(name: "For each vendor", config: ["items": [["vendor": "a"], ["vendor": "b"], ["vendor": "c"]]]) == "3 vendors")
        #expect(AgentPath.forEachTitle(name: "For each claim", config: ["itemsFrom": "claims"]) == "Each claim")
        #expect(AgentPath.forEachTitle(name: "Summaries", config: ["itemsFrom": "sources"]) == "Each source")
        #expect(AgentPath.forEachTitle(name: "Vendors", config: ["items": [["vendor": "a"]]]) == "1 vendor")
        #expect(AgentPath.forEachTitle(name: "Run", config: ["items": [1, 2]]) == "2 items")
    }

    @Test func vendorItemsAreVendorsWhateverElseTheyCarry() {
        let items: [[String: Any]] = [["vendor": "openai", "model": "gpt-5.4-nano"], ["vendor": "xai", "model": "grok-4.3"]]
        #expect(AgentPath.forEachTitle(name: "Each vendor answers", config: ["items": items]) == "2 vendors")
        #expect(AgentPath.forEachTitle(name: "Cities", config: ["items": [["city": "Kyoto"]]]) == "1 city")
    }

    @Test func aLongPathKeepsTheLoopThatHoldsTheAnswer() {
        let path = AgentPath(agent: Self.agent(
            nodes: [
                ("classify", "GENERATION", "Classify", ["output_key": "kind"]),
                ("plan", "GENERATION", "Plan", ["output_key": "plan"]),
                ("research", "GENERATION", "Research", ["output_key": "notes"]),
                ("drafting", "LOOP", "Drafting", ["steps": ["draft", "critique"], "maxPasses": 3]),
                ("draft", "GENERATION", "Draft", [:]),
                ("critique", "GENERATION", "Critique", ["output_key": "critique"]),
                ("review", "HUMAN_INPUT", "Review", [:]),
            ],
            plain: [("classify", "plan"), ("plan", "research"), ("research", "drafting"), ("drafting", "review"), ("review", AgentPath.endId)],
            entry: "classify"
        ))
        #expect(titles(path) == ["Classify", "+2 steps", "Drafting", "Review"])
        #expect(path.chips[2].kind == .loop && path.chips[2].line == "Loop · ≤ 3")
    }

    @Test func helpersCountLibraryHelpersStepsRunAsAHelperAndInlineOnesOnce() {
        let path = AgentPath(agent: Self.agent(
            nodes: [
                ("agent", "GENERATION", "Agent", ["output_key": "draft", "helperIds": ["HLP_A", "HLP_B"]]),
                ("check", "GENERATION", "Check", ["output_key": "notes", "helperIds": ["HLP_B"]]),
                ("reviewer", "QUERY_ANALYZER", "Reviewer", ["output_key": "verdict", "helper": "HLP_REVIEWER"]),
                ("tools", "TOOL_EXECUTOR", "Tools", ["subagents": [["name": "researcher"]]]),
            ],
            plain: [("agent", "check"), ("check", "reviewer"), ("reviewer", AgentPath.endId)],
            entry: "agent"
        ))
        #expect(path.helperCount == 4)
    }

    @Test func theLoopLineSaysTheLoopRunsUntilItAnswers() {
        #expect(L("agentsPage.agentTile.loopLine", ["rounds": 40]) == "calls tools in a loop until it answers · up to 40 rounds")
    }

    @Test func helpersCountLibraryInlineAndStepHelpersOnce() {
        let agent = Self.agent(
            nodes: [
                ("A", "QUERY_ANALYZER", "Plan", ["output_key": "plan", "helperIds": ["HLP_GENERAL", "HLP1"]]),
                ("B", "RESPONSE_GENERATOR", "Answer", ["output_key": "generated_response", "helperIds": ["HLP1"]]),
                ("T", "TOOL_EXECUTOR", "Tools", ["subagents": [["name": "critic"], ["name": "scout"]]]),
                ("C", "GENERATION", "Check", ["output_key": "check", "helper": "HLP2"]),
            ],
            plain: [("A", "B"), ("B", "T"), ("T", "C"), ("C", "__end__")],
            entry: "A"
        )
        #expect(AgentPath(agent: agent).helperCount == 5)
    }

    @Test func noNodeTypeCodeReachesTheTile() {
        var unknown = AgentFixtures.systemDefault
        unknown.nodes[0].nodeType = "RETRIEVAL"
        for agent in AgentFixtures.all + [unknown] {
            let path = AgentPath(agent: agent)
            let words = path.chips.flatMap { [$0.title, $0.line] } + [path.summaryLine] + path.toolChips.map(\.label)
            for code in Self.nodeTypeCodes + ["RETRIEVAL"] {
                #expect(!words.contains { $0.contains(code) }, "\(agent.name) shows \(code)")
            }
        }
        #expect(AgentPath(agent: unknown).chips[0].line == "Step")
        var routed = AgentFixtures.systemDefault
        routed.nodes[0].nodeType = "ROUTE"
        #expect(AgentPath(agent: routed).chips[0].line == "Route")
        #expect(AgentPath(agent: routed).chips[0].kind == .route)
    }

    @Test func theUsageLineMatchesTheWeb() {
        #expect(AgentTileFormat.usageLine(steps: 2, uses: 1284) == "2 steps · Used 1,284 times")
        #expect(AgentTileFormat.usageLine(steps: 9, uses: 0) == "9 steps · Never used")
        #expect(AgentTileFormat.usageLine(steps: 1, uses: 1) == "1 step · Used 1 time")
        let now = ISO8601DateFormatter().date(from: "2026-12-01T12:00:00Z")!
        let lastUsed = ISO8601DateFormatter().date(from: "2026-11-28T12:00:00Z")!
        let lastYear = ISO8601DateFormatter().date(from: "2025-11-28T12:00:00Z")!
        #expect(AgentTileFormat.shortDate(lastUsed, now: now) == "Nov 28")
        #expect(AgentTileFormat.shortDate(lastYear, now: now) == "Nov 28, 2025")
    }

    @Test func templatesHaveTheirOwnFilter() {
        #expect(AgentOwnership.templates.includes(AgentFixtures.claimComparison))
        #expect(!AgentOwnership.templates.includes(AgentFixtures.systemDefault))
        #expect(!AgentOwnership.mine.includes(AgentFixtures.systemDefault))
        #expect(AgentOwnership.mine.includes(AgentFixtures.deepResearch))
        #expect(AgentOwnership.all.includes(AgentFixtures.claimComparison))
    }

    private static func agent(
        nodes: [(String, String, String, [String: Any])],
        plain: [(String, String)],
        conditional: [[String: Any]] = [],
        entry: String
    ) -> Agent {
        let json: [String: Any] = [
            "edges": plain.map { ["from": $0.0, "to": $0.1] },
            "conditional_edges": conditional,
        ]
        let edges = String(decoding: try! JSONSerialization.data(withJSONObject: json), as: UTF8.self)
        return Agent(
            graphId: "g", name: "Test", isDefault: false, entryPoint: entry, maxIterations: 10, edges: edges,
            nodes: nodes.map { id, type, name, config in
                AgentNode(nodeId: id, nodeType: type, name: name, config: String(decoding: try! JSONSerialization.data(withJSONObject: config), as: UTF8.self))
            }
        )
    }
}
