import SwiftUI

/// What an agent tile draws: the agent's steps in plain words, from its entry point
/// along its main line. Tools aren't steps: a step that calls tools carries the loop
/// mark instead. A long path keeps its first step, the step that writes the answer and
/// its last step, and folds the rest (inner and branch-only steps too) into "+N steps".
struct AgentPath: Equatable {
    enum Kind: Equatable { case llm, memory, human, tools, forEach, loop, parallel, route, folded, other }

    struct Chip: Identifiable, Equatable {
        let id: String
        let kind: Kind
        let title: String
        /// The short line under the title ("LLM Loop", "Answers", "For each", "Loop · ≤ 3").
        let line: String
        let callsTools: Bool
        /// Tools the step may call; nil when its tools come per request and aren't listed.
        let toolCount: Int?
        /// The folded chip: how many of its steps call tools.
        let hiddenToolSteps: Int
    }

    struct ToolChip: Identifiable, Equatable {
        let id: String
        let label: String
    }

    let chips: [Chip]
    /// Every step, flow steps and the steps inside them included; Tools steps aren't steps.
    let stepCount: Int
    let callsTools: Bool
    let maxRounds: Int
    /// Every tool any step may call, in the order the agent lists them.
    let toolNames: [String]
    /// The tool chips: one per tool, the file tools as one "Files ×n" chip.
    let toolChips: [ToolChip]
    let toolStepCount: Int
    let helperCount: Int

    /// More than this many steps on the main line folds the path.
    static let unfoldedLimit = 3
}

private struct GraphEdges: Decodable {
    struct Plain: Decodable { let from: String; let to: String }
    struct Conditional: Decodable {
        let from: String
        let condition_type: String?
        let routes: [String: String]
    }
    let edges: [Plain]
    let conditional_edges: [Conditional]

    init(json: String) {
        let decoded = (try? JSONDecoder().decode(GraphEdges.self, from: Data(json.utf8)))
        edges = decoded?.edges ?? []
        conditional_edges = decoded?.conditional_edges ?? []
    }

    enum CodingKeys: String, CodingKey { case edges, conditional_edges }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        edges = (try? container.decode([Plain].self, forKey: .edges)) ?? []
        conditional_edges = (try? container.decode([Conditional].self, forKey: .conditional_edges)) ?? []
    }
}

extension AgentPath {
    static let endId = "__end__"
    private static let llmTypes: Set<String> = [
        "GENERATION", "QUERY_ANALYZER", "QUERY_REWRITER", "RESULT_RANKER", "RESPONSE_GENERATOR",
    ]
    private static let flowTypes: Set<String> = ["FOR_EACH", "LOOP", "PARALLEL"]

    init(agent: Agent) {
        let nodes = Dictionary(agent.nodes.map { ($0.nodeId, $0) }, uniquingKeysWith: { first, _ in first })
        let configs = nodes.mapValues { AgentPath.config(of: $0) }
        let graph = GraphEdges(json: agent.edges)
        let toolRouteOf = Dictionary(
            graph.conditional_edges.filter { $0.condition_type == "tool_route" }.map { ($0.from, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        let isTools: (String) -> Bool = { nodes[$0]?.nodeType == "TOOL_EXECUTOR" }

        let innerOf: (String) -> [String] = { id in
            guard let node = nodes[id], Self.flowTypes.contains(node.nodeType), let config = configs[id] else { return [] }
            let branches = (config["branches"] as? [[Any]] ?? []).flatMap { $0.compactMap { $0 as? String } }
            let steps = (config["steps"] as? [Any] ?? []).compactMap { $0 as? String }
            return branches + steps
        }
        let innerIds = Set(nodes.keys.flatMap(innerOf))

        // The tools a step lists itself, else those of the Tools step its tool loop runs.
        let toolsOf: (String) -> [String]? = { id in
            if let own = configs[id]?["tools"] as? [Any] { return own.compactMap { $0 as? String } }
            if let tools = toolRouteOf[id]?.routes["builtin"], isTools(tools) {
                return (configs[tools]?["tools"] as? [Any])?.compactMap { $0 as? String }
            }
            return nil
        }
        let stepCallsTools: (String) -> Bool = { id in
            guard let node = nodes[id], Self.llmTypes.contains(node.nodeType) else { return false }
            return toolRouteOf[id] != nil || !(toolsOf(id) ?? []).isEmpty
        }
        let callsTools: (String) -> Bool = { id in
            stepCallsTools(id) || innerOf(id).contains(where: stepCallsTools)
        }

        // The main line: plain edges, a tool loop's way out, and a routing step's first route.
        var mainLine: [String] = []
        var visited = Set<String>()
        var cursor: String? = agent.entryPoint
        while let id = cursor, id != Self.endId, nodes[id] != nil, !visited.contains(id) {
            visited.insert(id)
            if !isTools(id) && !innerIds.contains(id) { mainLine.append(id) }
            if let plain = graph.edges.first(where: { $0.from == id }) {
                cursor = plain.to
            } else if let route = graph.conditional_edges.first(where: { $0.from == id }) {
                // An Approval step goes on through Approved; Not approved and its way back to
                // the step it sends back to are side paths.
                cursor = route.condition_type == "tool_route" ? route.routes["none"]
                    : route.condition_type == "approval" ? route.routes["approved"]
                    : Self.mainRoute(route.routes)
            } else {
                cursor = nil
            }
        }

        let writesAnswerItself: (String) -> Bool = { id in
            guard let node = nodes[id] else { return false }
            if node.nodeType == "RESPONSE_GENERATOR" { return true }
            guard node.nodeType == "GENERATION" else { return false }
            let key = configs[id]?["output_key"] as? String ?? ""
            return key.isEmpty || key == "generated_response"
        }
        // A flow step writes the answer when a step inside it does.
        let writesAnswer: (String) -> Bool = { id in
            writesAnswerItself(id) || innerOf(id).contains(where: writesAnswerItself)
        }
        let answerId = mainLine.last(where: writesAnswer)

        let steps = agent.nodes.filter { !isTools($0.nodeId) }.map(\.nodeId)
        let shownIds: [String]
        if mainLine.count <= Self.unfoldedLimit {
            shownIds = mainLine
        } else {
            let keep = Set([mainLine.first, answerId, mainLine.last].compactMap { $0 })
            shownIds = mainLine.filter(keep.contains)
        }
        let covered = Set(shownIds + shownIds.flatMap(innerOf))
        let hidden = steps.filter { !covered.contains($0) }

        var chips: [Chip] = shownIds.compactMap { id in
            guard let node = nodes[id] else { return nil }
            return Self.chip(
                node: node,
                config: configs[id] ?? [:],
                isAnswer: id == answerId && Self.llmTypes.contains(node.nodeType),
                callsTools: callsTools(id),
                toolCount: Self.llmTypes.contains(node.nodeType) ? toolsOf(id)?.count : nil,
                innerCount: innerOf(id).count
            )
        }
        if !hidden.isEmpty {
            let folded = Chip(
                id: "folded",
                kind: .folded,
                title: L("agentsPage.agentTile.moreSteps", ["count": hidden.count]),
                line: "",
                callsTools: false,
                toolCount: nil,
                hiddenToolSteps: hidden.filter(stepCallsTools).count
            )
            chips.insert(folded, at: min(1, chips.count))
        }

        var names: [String] = []
        for id in agent.nodes.map(\.nodeId) where !isTools(id) {
            for name in toolsOf(id) ?? [] where !names.contains(name) { names.append(name) }
        }

        // Helpers from the account library, old inline helpers, and steps run as a helper.
        var helpers = Set<String>()
        for config in configs.values {
            for id in (config["helperIds"] as? [Any])?.compactMap({ $0 as? String }) ?? [] { helpers.insert(id) }
            for (index, subagent) in ((config["subagents"] as? [Any]) ?? []).enumerated() {
                let name = (subagent as? [String: Any])?["name"] as? String
                helpers.insert("subagent:\(name ?? String(index))")
            }
            if let helper = config["helper"] as? String, !helper.isEmpty { helpers.insert(helper) }
        }

        self.chips = chips
        stepCount = steps.count
        self.callsTools = steps.contains(where: stepCallsTools)
        maxRounds = agent.maxIterations
        toolNames = names
        toolChips = Self.toolChips(names)
        toolStepCount = steps.filter(stepCallsTools).count
        helperCount = helpers.count
    }

    /// Where a routing step's main line goes. A route that ends the run ends it there (a
    /// reviewer's "approved"), so the other routes are side paths; otherwise its first route,
    /// "true" before "false" and the default route last.
    static func mainRoute(_ routes: [String: String]) -> String? {
        if routes.values.contains(endId) { return nil }
        let rank: (String) -> Int = { $0 == "true" ? 0 : $0 == "__default__" ? 2 : 1 }
        let labels = routes.keys.sorted { (rank($0), $0) < (rank($1), $1) }
        return labels.first.flatMap { routes[$0] }
    }

    static func config(of node: AgentNode) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: Data(node.config.utf8))) as? [String: Any] ?? [:]
    }

    private static func chip(
        node: AgentNode, config: [String: Any], isAnswer: Bool, callsTools: Bool, toolCount: Int?, innerCount: Int
    ) -> Chip {
        let kind: Kind
        var title = node.name
        let line: String
        switch node.nodeType {
        case let type where llmTypes.contains(type):
            kind = .llm
            line = L(isAnswer ? "agentsPage.agentTile.answers" : "agentsPage.agentTile.llmStep")
        case "MEMORY":
            kind = .memory
            line = L("agentsPage.agentTile.memory")
        case "HUMAN_INPUT":
            kind = .human
            line = L("agentsPage.agentTile.humanCheck")
        case "APPROVAL":
            kind = .human
            line = L("agentsPage.agentTile.approval")
        case "TOOL_EXECUTOR":
            kind = .tools
            line = L("agentsPage.agentTile.tools")
        case "FOR_EACH":
            kind = .forEach
            title = forEachTitle(name: node.name, config: config)
            line = L("agentsPage.agentTile.forEach")
        case "LOOP":
            kind = .loop
            line = L("agentsPage.agentTile.loop", ["cap": (config["maxPasses"] as? Int) ?? 1])
        case "PARALLEL":
            kind = .parallel
            line = L("agentsPage.agentTile.parallel")
        case "ROUTE":
            kind = .route
            line = L("agentsPage.agentTile.route")
        default:
            kind = .other
            line = L("agentsPage.agentTile.step")
        }
        return Chip(
            id: node.nodeId, kind: kind, title: title, line: line,
            callsTools: callsTools, toolCount: toolCount, hiddenToolSteps: 0
        )
    }

    /// A For each step named by its items: "3 vendors", "Each claim".
    static func forEachTitle(name: String, config: [String: Any]) -> String {
        var noun = ""
        let prefix = "for each "
        if name.lowercased().hasPrefix(prefix) {
            noun = String(name.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        } else if let from = config["itemsFrom"] as? String {
            noun = from.hasSuffix("s") ? String(from.dropLast()) : from
        } else if let keys = (config["items"] as? [[String: Any]])?.first?.keys.sorted(), !keys.isEmpty {
            // Items with a vendor are vendors, whatever else they carry (a model).
            noun = keys.contains("vendor") ? "vendor" : keys[0]
        }
        if noun.isEmpty { noun = L("agentsPage.agentTile.item") }
        if let items = config["items"] as? [Any] {
            let plural = items.count == 1 || noun.hasSuffix("s") ? noun : noun + "s"
            return "\(items.count) \(plural)"
        }
        return L("agentsPage.agentTile.eachItem", ["item": noun])
    }

    /// One chip per tool, the file tools grouped as "Files ×n", in the agent's order.
    static func toolChips(_ names: [String]) -> [ToolChip] {
        var chips: [ToolChip] = []
        let files = names.filter { $0.hasPrefix("fs_") }
        for name in names {
            if name.hasPrefix("fs_") {
                guard name == files.first else { continue }
                let label = files.count > 1
                    ? L("agentsPage.agentTile.toolFilesCount", ["count": files.count])
                    : L("agentsPage.agentTile.toolFiles")
                chips.append(ToolChip(id: "fs", label: label))
            } else {
                chips.append(ToolChip(id: name, label: toolLabel(name)))
            }
        }
        return chips
    }

    static func toolLabel(_ name: String) -> String {
        switch name {
        case "search_knowledge_base": return L("agentsPage.agentTile.toolKnowledge")
        case "search_memories": return L("agentsPage.agentTile.toolMemories")
        case "web_search": return L("agentsPage.agentTile.toolWebSearch")
        case "generate_pdf": return L("agentsPage.agentTile.toolPdf")
        case "write_todos": return L("agentsPage.agentTile.toolTodos")
        case "spawn_agent": return L("agentsPage.agentTile.toolHelpers")
        case "similarity": return L("agentsPage.agentTile.toolSimilarity")
        case "read_conversation_turn": return L("agentsPage.agentTile.toolReadTurn")
        default:
            let words = name.replacingOccurrences(of: "_", with: " ")
            return words.prefix(1).uppercased() + words.dropFirst()
        }
    }

    /// The collapsed tile's one line: "Memory → Agent ↻8 → End".
    var summaryLine: String {
        let parts = chips.map { chip -> String in
            if chip.kind == .llm, chip.callsTools {
                return chip.toolCount.map { "\(chip.title) ↻\($0)" } ?? "\(chip.title) ↻"
            }
            return chip.title
        }
        return (parts + [L("agentsPage.agentTile.end")]).joined(separator: " → ")
    }
}
