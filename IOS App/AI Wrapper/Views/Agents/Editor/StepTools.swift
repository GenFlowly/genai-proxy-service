import Foundation

// "Tools it may call": an LLM step's built-in tool switches (AgentStepsWidget/stepTools.ts).

nonisolated struct StepTool: Equatable, Identifiable {
    let id: String
    /// The runtime tool names the switch turns on together.
    let names: [String]

    var label: String { L("agentEditor.tools.\(id).label") }
    /// In "Uses …" and "Turn on … in Tools".
    var name: String { L("agentEditor.tools.\(id).name") }
    var meaning: String { L("agentEditor.tools.\(id).meaning") }
}

nonisolated enum StepToolsSource: Equatable {
    /// The step's own `tools` list.
    case own
    /// The answering step without a list runs what its loop's Tools steps run.
    case loop([String])
    /// The step can't call tools where it is.
    case blocked(BlockedReason)

    enum BlockedReason: String { case routes, parallel }
}

/// Why a step can't turn a tool on where it is.
nonisolated enum ToolUnavailable: String, Equatable {
    case routes, parallel, innerHelpers, innerAskUser
}

nonisolated enum StepTools {
    /// "Tools it may call", in order.
    static let all: [StepTool] = [
        StepTool(id: "knowledge", names: ["search_knowledge_base"]),
        StepTool(id: "web", names: ["web_search"]),
        StepTool(id: "pdf", names: ["generate_pdf"]),
        StepTool(id: "todos", names: ["write_todos"]),
        StepTool(id: "files", names: ["fs_write", "fs_read", "fs_list"]),
        StepTool(id: "helpers", names: ["spawn_agent"]),
        StepTool(id: "memories", names: ["search_memories"]),
        StepTool(id: "turns", names: ["read_conversation_turn"]),
        StepTool(id: "similarity", names: ["similarity"]),
        StepTool(id: "askUser", names: ["ask_user"]),
    ]

    static func tool(_ id: String) -> StepTool { all.first { $0.id == id }! }

    /// What a Tools step with no `tools` list runs.
    static let unlistedToolsStepRuns = ["generate_pdf", "web_search", "search_knowledge_base"]
    static let defaultSearchesPerTurn = 3
    static let defaultSimilarityThreshold = 0.85

    /// The step writes the answer: its output goes back to the chat.
    static func isAnsweringStep(_ graph: AgentGraph, _ id: String) -> Bool {
        graph.config(id).string("output_key") == "generated_response"
    }

    /// The flow step (Parallel, For each, Loop) holding the step, if any.
    static func ownerOf(_ graph: AgentGraph, _ id: String) -> GraphNode? {
        graph.nodes.first { StepsModel.flowStepIds($0).contains(id) }
    }

    /// The Tools steps the step's tool loop runs, when no other step uses them.
    private static func ownLoop(_ graph: AgentGraph, _ id: String) -> [String] {
        let loop = StepsModel.buildSteps(graph).toolsOf[id] ?? []
        let edges = graph.edgesJSON
        return loop.filter { tool in !edges.conditionalEdges.contains { $0.from != id && $0.target("builtin") == tool } }
    }

    /// Where the step's tool switches read and write.
    static func source(_ graph: AgentGraph, _ id: String) -> StepToolsSource {
        if let owner = ownerOf(graph, id) {
            return owner.nodeType == "PARALLEL" ? .blocked(.parallel) : .own
        }
        let listed = graph.config(id).strings("tools") != nil
        let loop = ownLoop(graph, id)
        if !listed, isAnsweringStep(graph, id), !loop.isEmpty { return .loop(loop) }
        let hasLoop = !(StepsModel.buildSteps(graph).toolsOf[id] ?? []).isEmpty
        let routes = graph.edgesJSON.conditionalEdges.contains { $0.from == id && $0.conditionType != "tool_route" }
        return routes && !hasLoop ? .blocked(.routes) : .own
    }

    /// The runtime tool names the step may call.
    static func names(_ graph: AgentGraph, _ id: String) -> [String] {
        switch source(graph, id) {
        case .blocked: return []
        case .own: return graph.config(id).strings("tools") ?? []
        case .loop(let toolsSteps):
            var names: [String] = []
            for tools in toolsSteps {
                for name in graph.config(tools).strings("tools") ?? unlistedToolsStepRuns where !names.contains(name) {
                    names.append(name)
                }
            }
            return names
        }
    }

    static func isOn(_ names: [String], _ tool: StepTool) -> Bool {
        tool.names.contains { names.contains($0) }
    }

    static func unavailable(_ graph: AgentGraph, _ id: String, _ tool: StepTool) -> ToolUnavailable? {
        if case .blocked(let reason) = source(graph, id) { return reason == .routes ? .routes : .parallel }
        if ownerOf(graph, id) != nil {
            if tool.id == "helpers" { return .innerHelpers }
            if tool.id == "askUser" { return .innerAskUser }
        }
        return nil
    }

    /// Gives a top-level step a tool loop: a Tools step its `builtin` route runs, then back.
    private static func wireToolLoop(_ graph: AgentGraph, _ id: String) -> AgentGraph {
        var edges = graph.edgesJSON
        let next = edges.plain(from: id)?.to ?? endNodeId
        let names = graph.nodes.map(\.name)
        var name = "Tools"
        var n = 2
        while names.contains(name) {
            name = "Tools \(n)"
            n += 1
        }
        let tools = StepsModel.newStep(graph, toolExecutorNodeType, name, #"{"tools":[]}"#)
        let route = ConditionalEdge(
            from: id, conditionKey: "tool_calls", conditionType: "tool_route",
            routes: JSObject([
                ("builtin", .string(tools.nodeId)),
                ("caller", .string(isAnsweringStep(graph, id) ? endNodeId : next)),
                ("none", .string(next)),
            ])
        )
        edges.edges = edges.edges.filter { $0.from != id } + [PlainEdge(from: tools.nodeId, to: id)]
        edges.conditionalEdges.append(route)
        var out = graph.withEdges(edges)
        out.nodes.append(tools)
        return out
    }

    /// Takes the step's own tool loop away: the step goes straight on.
    private static func unwireToolLoop(_ graph: AgentGraph, _ id: String) -> AgentGraph {
        let loop = ownLoop(graph, id)
        if loop.isEmpty { return graph }
        var edges = graph.edgesJSON
        let route = edges.conditionalEdges.first { $0.from == id && $0.conditionType == "tool_route" }
        let none = route?.target("none") ?? ""
        let next = none.isEmpty ? endNodeId : none
        edges.conditionalEdges = edges.conditionalEdges.filter { $0 != route }
        edges.edges = edges.edges.filter { !loop.contains($0.from) && !loop.contains($0.to) } + [PlainEdge(from: id, to: next)]
        var out = graph.withEdges(edges)
        out.nodes = graph.nodes.filter { !loop.contains($0.nodeId) }
        return out
    }

    private static func listOrNil(_ names: [String]) -> JSONValue? { names.isEmpty ? nil : .strings(names) }

    /// Sets the runtime tool names the step may call. A step with its own list keeps them
    /// there, and a top-level one gets a tool loop with its first tool and loses it with its
    /// last. The answering step without a list keeps them on its loop's Tools step.
    static func setNames(_ graph: AgentGraph, _ id: String, _ names: [String]) -> AgentGraph {
        let source = source(graph, id)
        if case .blocked = source { return graph }
        let askBefore = listOrNil(askBeforeNames(graph, id).filter { names.contains($0) })
        if case .loop(let toolsSteps) = source {
            return toolsSteps.reduce(graph) { $0.patchingConfig($1, [("tools", .strings(names)), ("ask_before", askBefore)]) }
        }
        let next = graph.patchingConfig(id, [("tools", .strings(names)), ("ask_before", askBefore)])
        if ownerOf(graph, id) != nil { return next }
        let hasLoop = !(StepsModel.buildSteps(next).toolsOf[id] ?? []).isEmpty
        if !names.isEmpty && !hasLoop { return wireToolLoop(next, id) }
        if names.isEmpty && hasLoop { return unwireToolLoop(next, id) }
        return next
    }

    /// The runtime tool names the step asks the person about before each call.
    static func askBeforeNames(_ graph: AgentGraph, _ id: String) -> [String] {
        switch source(graph, id) {
        case .blocked: return []
        case .own: return graph.config(id).strings("ask_before") ?? []
        case .loop(let toolsSteps):
            var names: [String] = []
            for tools in toolsSteps {
                for name in graph.config(tools).strings("ask_before") ?? [] where !names.contains(name) { names.append(name) }
            }
            return names
        }
    }

    /// Whether the tool's calls can wait for the person's approval here.
    static func canAskBefore(_ graph: AgentGraph, _ id: String, _ tool: StepTool) -> Bool {
        if tool.id == "askUser" || ownerOf(graph, id) != nil { return false }
        if case .blocked = source(graph, id) { return false }
        return true
    }

    static func isAskedBefore(_ names: [String], _ tool: StepTool) -> Bool {
        tool.names.contains { names.contains($0) }
    }

    /// Turns a tool's "Ask before using" on or off, where the step's tool list lives.
    static func setAskBefore(_ graph: AgentGraph, _ id: String, _ tool: StepTool, _ on: Bool) -> AgentGraph {
        let source = source(graph, id)
        if case .blocked = source { return graph }
        let kept = askBeforeNames(graph, id).filter { !tool.names.contains($0) }
        let askBefore = listOrNil(on ? kept + tool.names : kept)
        if case .loop(let toolsSteps) = source {
            return toolsSteps.reduce(graph) { $0.patchingConfig($1, [("ask_before", askBefore)]) }
        }
        return graph.patchingConfig(id, [("ask_before", askBefore)])
    }

    /// Turns one switch on or off, keeping every other name in the list.
    static func setTool(_ graph: AgentGraph, _ id: String, _ tool: StepTool, _ on: Bool) -> AgentGraph {
        let names = names(graph, id).filter { !tool.names.contains($0) }
        return setNames(graph, id, on ? names + tool.names : names)
    }

    /// The config that holds a tool setting: the step's own, or its loop's first Tools step.
    private static func holder(_ graph: AgentGraph, _ id: String) -> (config: JSObject, loop: Bool) {
        if case .loop(let toolsSteps) = source(graph, id) {
            return (graph.config(toolsSteps.first ?? ""), true)
        }
        return (graph.config(id), false)
    }

    /// Writes a tool setting where the step's tools live: `ownKey` on the step, `loopKey` on
    /// each Tools step of its loop.
    static func setToolSetting(_ graph: AgentGraph, _ id: String, ownKey: String, loopKey: String, _ value: JSONValue?) -> AgentGraph {
        switch source(graph, id) {
        case .blocked: return graph
        case .loop(let toolsSteps): return toolsSteps.reduce(graph) { $0.patchingConfig($1, [(loopKey, value)]) }
        case .own: return graph.patchingConfig(id, [(ownKey, value)])
        }
    }

    /// A tool setting where the step's tools live, or nil when it has none.
    static func toolSetting(_ graph: AgentGraph, _ id: String, ownKey: String, loopKey: String) -> JSONValue? {
        let (config, loop) = holder(graph, id)
        return config[loop ? loopKey : ownKey]
    }

    /// Web searches per turn (per branch inside a For each): the step's own budget, or its loop's.
    static func searchesPerTurn(_ graph: AgentGraph, _ id: String) -> Double {
        let value = toolSetting(graph, id, ownKey: "maxWebSearches", loopKey: "max_web_searches")?.double ?? .nan
        return value.isFinite && value > 0 ? value : Double(defaultSearchesPerTurn)
    }

    static func setSearchesPerTurn(_ graph: AgentGraph, _ id: String, _ count: Int) -> AgentGraph {
        setToolSetting(graph, id, ownKey: "maxWebSearches", loopKey: "max_web_searches", .num(count))
    }

    /// The cosine similarity at which Similarity counts two texts as the same.
    static func similarityThreshold(_ graph: AgentGraph, _ id: String) -> Double {
        let value = toolSetting(graph, id, ownKey: "similarityThreshold", loopKey: "similarity_threshold")
        if let number = value?.double, case .number? = value, number >= 0, number <= 1 { return number }
        return defaultSimilarityThreshold
    }

    static func setSimilarityThreshold(_ graph: AgentGraph, _ id: String, _ threshold: Double) -> AgentGraph {
        setToolSetting(graph, id, ownKey: "similarityThreshold", loopKey: "similarity_threshold", .num(threshold))
    }

    /// The step runs inside a For each or Loop step: budgets are per branch.
    static func isInFlow(_ graph: AgentGraph, _ id: String) -> Bool { ownerOf(graph, id) != nil }

    /// The step calls tools in a loop (its own, or the hidden one inside a flow step).
    static func callsTools(_ graph: AgentGraph, _ id: String) -> Bool { !names(graph, id).isEmpty }

    /// The working rules of the step: its `harness_prompt`.
    static func harnessPrompt(_ graph: AgentGraph, _ id: String) -> String {
        graph.config(id).string("harness_prompt") ?? ""
    }

    static func setHarnessPrompt(_ graph: AgentGraph, _ id: String, _ prompt: String) -> AgentGraph {
        graph.patchingConfig(id, [("harness_prompt", prompt.isEmpty ? nil : .string(prompt))])
    }
}
