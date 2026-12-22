#if DEBUG
import Foundation

/// Canned agents for `--mock-agents` launches and the agent-path tests: the boards' System
/// default, the claim comparison template, a 100-step pipeline, an agent of your own and a
/// coding agent.
enum AgentFixtures {
    static var all: [Agent] { [systemDefault, claimComparison, hundredSteps, deepResearch, fixTheBuild] }

    private static func node(_ id: String, _ type: String, _ name: String, _ config: [String: Any] = [:]) -> AgentNode {
        let data = (try? JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])) ?? Data("{}".utf8)
        return AgentNode(nodeId: id, nodeType: type, name: name, config: String(decoding: data, as: UTF8.self))
    }

    private static func edges(_ plain: [(String, String)], _ conditional: [[String: Any]] = []) -> String {
        let json: [String: Any] = [
            "edges": plain.map { ["from": $0.0, "to": $0.1] },
            "conditional_edges": conditional,
        ]
        let data = (try? JSONSerialization.data(withJSONObject: json, options: [.sortedKeys])) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    private static func toolLoop(_ from: String, _ tools: String, next: String = AgentPath.endId) -> [String: Any] {
        ["from": from, "condition_key": "tool_route", "condition_type": "tool_route",
         "routes": ["builtin": tools, "caller": AgentPath.endId, "none": next]]
    }

    static let eightTools = [
        "search_knowledge_base", "web_search", "generate_pdf", "write_todos",
        "fs_write", "fs_read", "fs_list", "spawn_agent",
    ]

    static var systemDefault: Agent {
        Agent(
            graphId: "GRP7C7B8B103694", name: "Agent", isDefault: true, entryPoint: "mem", maxIterations: 40,
            edges: edges([("mem", "agent"), ("tools", "agent")], [toolLoop("agent", "tools")]),
            nodes: [
                node("mem", "MEMORY", "Memory"),
                node("agent", "RESPONSE_GENERATOR", "Agent"),
                node("tools", "TOOL_EXECUTOR", "Tools", [
                    "tools": eightTools,
                    "subagents": [["name": "researcher"], ["name": "critic"], ["name": "writer"]],
                ]),
            ],
            isSystem: true, category: "CONVERSATION",
            createdAt: "2026-10-08T17:02:11Z", updatedAt: "2026-10-08T17:02:11Z",
            usageCount: 1284, lastUsedAt: "2026-11-28T22:31:00Z"
        )
    }

    /// For each vendor → Extract → Align → For each claim → Report → Reviewer, which
    /// approves (the end) or sends a fixable report to Revise once.
    static var claimComparison: Agent {
        Agent(
            graphId: "GRPCLAIMTEMPLATE", name: "Claim comparison", isDefault: false, entryPoint: "vendors", maxIterations: 20,
            edges: edges(
                [("vendors", "extract"), ("extract", "align"), ("align", "claims"), ("claims", "report"),
                 ("report", "reviewer"), ("revise", AgentPath.endId)],
                [["from": "reviewer", "condition_key": "verdict", "condition_type": "value",
                  "routes": ["approved": AgentPath.endId, "fixable": "revise"]]]
            ),
            nodes: [
                node("vendors", "FOR_EACH", "For each vendor", [
                    "items": [
                        ["vendor": "openai", "model": "gpt-5.4-nano"],
                        ["vendor": "xai", "model": "grok-4.3"],
                        ["vendor": "anthropic", "model": "claude-haiku-5-5"],
                    ],
                    "steps": ["answer"], "saves": "answers",
                ]),
                node("answer", "GENERATION", "Answer + claims", ["output_key": "answer"]),
                node("extract", "GENERATION", "Extract", ["output_key": "claims"]),
                node("align", "GENERATION", "Align", ["output_key": "groups", "tools": ["similarity"]]),
                node("claims", "FOR_EACH", "For each claim", ["itemsFrom": "claims", "steps": ["check"], "saves": "evidence"]),
                node("check", "GENERATION", "Check evidence", ["output_key": "evidence", "tools": ["web_search"]]),
                node("report", "GENERATION", "Report"),
                node("reviewer", "GENERATION", "Reviewer", ["output_key": "verdict"]),
                node("revise", "GENERATION", "Revise"),
            ],
            isSystem: true, category: "CONVERSATION",
            createdAt: "2026-11-29T09:00:00Z", updatedAt: "2026-11-29T09:00:00Z",
            usageCount: 0, isTemplate: true
        )
    }

    /// Intake → 92 plain steps (three of them call tools), a For each and a Loop → Writer
    /// (calls 8 tools) → Final check: 100 steps.
    static var hundredSteps: Agent {
        var nodes = [node("intake", "GENERATION", "Intake", ["output_key": "brief"])]
        var plain: [(String, String)] = []
        var conditional: [[String: Any]] = []
        var previous = "intake"
        for index in 1...92 {
            let id = "s\(index)"
            nodes.append(node(id, "GENERATION", "Step \(index)", ["output_key": "note\(index)"]))
            if [10, 40, 70].contains(index) {
                let tools = "t\(index)"
                nodes.append(node(tools, "TOOL_EXECUTOR", "Tools", ["tools": ["web_search"]]))
                plain.append((tools, id))
                conditional.append(toolLoop(id, tools, next: index == 92 ? "each" : "s\(index + 1)"))
            } else {
                plain.append((id, index == 92 ? "each" : "s\(index + 1)"))
            }
            if index == 1 { plain.append((previous, id)) }
            previous = id
        }
        nodes += [
            node("each", "FOR_EACH", "For each source", ["itemsFrom": "sources", "steps": ["summarize"], "saves": "summaries"]),
            node("summarize", "GENERATION", "Summarize", ["output_key": "summary"]),
            node("polish", "LOOP", "Polish loop", ["steps": ["critique", "revise"], "maxPasses": 3]),
            node("critique", "GENERATION", "Critique", ["output_key": "critique"]),
            node("revise", "GENERATION", "Revise", ["output_key": "draft"]),
            node("writer", "GENERATION", "Writer"),
            node("writerTools", "TOOL_EXECUTOR", "Tools", ["tools": eightTools]),
            node("final", "HUMAN_INPUT", "Final check", ["prompt": "Send this?"]),
        ]
        plain += [("each", "polish"), ("polish", "writer"), ("writerTools", "writer"), ("final", AgentPath.endId)]
        conditional.append(toolLoop("writer", "writerTools", next: "final"))
        return Agent(
            graphId: "GRPHUNDREDSTEPS", name: "Hundred-step pipeline", isDefault: false, entryPoint: "intake", maxIterations: 100,
            edges: edges(plain, conditional), nodes: nodes,
            isSystem: false, category: "CONVERSATION",
            createdAt: "2026-11-20T10:00:00Z", updatedAt: "2026-11-27T10:00:00Z",
            usageCount: 0
        )
    }

    static var deepResearch: Agent {
        Agent(
            graphId: "GRPDEEPRESEARCH", name: "Deep research", isDefault: false, entryPoint: "classify", maxIterations: 25,
            edges: edges(
                [("classify", "plan"), ("plan", "gather"), ("gather", "drafting"), ("drafting", "review"),
                 ("tools", "gather"), ("review", AgentPath.endId)],
                [toolLoop("gather", "tools", next: "drafting")]
            ),
            nodes: [
                node("classify", "GENERATION", "Classify", ["output_key": "kind"]),
                node("plan", "GENERATION", "Plan", ["output_key": "plan"]),
                node("gather", "GENERATION", "Gather", ["output_key": "notes"]),
                node("tools", "TOOL_EXECUTOR", "Tools", ["tools": ["web_search", "search_knowledge_base"]]),
                node("drafting", "GENERATION", "Drafting"),
                node("review", "HUMAN_INPUT", "Review", ["prompt": "Publish this?"]),
            ],
            isSystem: false, category: "CONVERSATION",
            createdAt: "2026-11-02T10:00:00Z", updatedAt: "2026-11-27T10:00:00Z",
            usageCount: 12, lastUsedAt: "2026-11-27T18:00:00Z"
        )
    }

    /// Plan → a Coding agent step → Report. Its stored category is from before Code existed;
    /// the coding step still makes it a Code agent.
    static var fixTheBuild: Agent {
        Agent(
            graphId: "GRPFIXTHEBUILD", name: "Fix the build", isDefault: false, entryPoint: "plan", maxIterations: 10,
            edges: edges([("plan", "code"), ("code", "report"), ("report", AgentPath.endId)]),
            nodes: [
                node("plan", "GENERATION", "Plan the fix", ["output_key": "plan"]),
                node("code", Agent.codingAgentNodeType, "Make the change", ["agent": "claude-code", "workspace": "web-app", "max_level": "edit"]),
                node("report", "GENERATION", "Report"),
            ],
            isSystem: false, category: "CONVERSATION",
            createdAt: "2026-12-10T10:00:00Z", updatedAt: "2026-12-18T10:00:00Z",
            usageCount: 3, lastUsedAt: "2026-12-18T16:00:00Z"
        )
    }
}
#endif
