import Foundation

// Flow steps in the Steps view (AgentStepsWidget/flowModel.ts): For each and Loop hold a list
// of steps, Parallel holds branches of them. The steps inside have no edges of their own; the
// flow step's config orders them.

nonisolated struct FlowPlace: Equatable {
    var flowId: String
    /// The Parallel branch; nil for For each and Loop.
    var branch: Int?
    var index: Int
}

nonisolated enum FlowModel {
    /// A flow step's chains: Parallel's branches, or the one list of a For each or Loop.
    static func chainsOf(_ node: GraphNode?) -> [[String]] {
        guard let node, StepsModel.flowNodeTypes.contains(node.nodeType) else { return [] }
        let config = AgentGraph.config(of: node)
        if node.nodeType == "PARALLEL" {
            return (config["branches"]?.array ?? []).map { $0.array?.compactMap(\.string) ?? [] }
        }
        return [config.strings("steps") ?? []]
    }

    private static func withChains(_ node: GraphNode, _ chains: [[String]]) -> GraphNode {
        var config = AgentGraph.config(of: node)
        if node.nodeType == "PARALLEL" {
            config["branches"] = .array(chains.map { .strings($0) })
        } else {
            config["steps"] = .strings(chains.first ?? [])
        }
        var next = node
        next.config = config.jsonText
        return next
    }

    /// Where a step sits inside a flow step, or nil for a top-level step.
    static func placeOf(_ graph: AgentGraph, _ id: String) -> FlowPlace? {
        for node in graph.nodes {
            for (c, chain) in chainsOf(node).enumerated() {
                if let index = chain.firstIndex(of: id) {
                    return FlowPlace(flowId: node.nodeId, branch: node.nodeType == "PARALLEL" ? c : nil, index: index)
                }
            }
        }
        return nil
    }

    /// The flow steps a step sits inside, outermost first.
    static func flowsAround(_ graph: AgentGraph, _ id: String) -> [String] {
        var around: [String] = []
        var seen: Set<String> = [id]
        var place = placeOf(graph, id)
        while let current = place, !seen.contains(current.flowId) {
            seen.insert(current.flowId)
            around.insert(current.flowId, at: 0)
            place = placeOf(graph, current.flowId)
        }
        return around
    }

    /// Whether a step runs on its item's vendor and model: it sits in a For each whose items
    /// each name a vendor and a model.
    static func runsOnItemModel(_ graph: AgentGraph, _ id: String) -> Bool {
        guard let place = placeOf(graph, id), let owner = graph.node(place.flowId), owner.nodeType == "FOR_EACH" else { return false }
        guard let items = AgentGraph.config(of: owner)["items"]?.array, !items.isEmpty else { return false }
        return items.allSatisfy { item in
            guard let object = JSObject(item) else { return false }
            return object["vendor"] != nil && object["model"] != nil
        }
    }

    private static func editChains(_ graph: AgentGraph, _ flowId: String, _ edit: ([[String]]) -> [[String]]) -> AgentGraph {
        var next = graph
        next.nodes = graph.nodes.map { $0.nodeId == flowId ? withChains($0, edit(chainsOf($0))) : $0 }
        return next
    }

    private static func inChain(_ place: FlowPlace, _ graph: AgentGraph) -> [String] {
        let chains = chainsOf(graph.node(place.flowId))
        let c = place.branch ?? 0
        return chains.indices.contains(c) ? chains[c] : []
    }

    /// Adds a new step inside a flow step at `place`.
    static func insertIntoFlow(_ graph: AgentGraph, _ node: GraphNode, _ place: FlowPlace) -> AgentGraph {
        var withNode = graph
        if !graph.nodes.contains(where: { $0.nodeId == node.nodeId }) { withNode.nodes.append(node) }
        return editChains(withNode, place.flowId) { chains in
            var chains = chains
            let c = place.branch ?? 0
            while chains.count <= c { chains.append([]) }
            chains[c].insert(node.nodeId, at: min(max(0, place.index), chains[c].count))
            return chains
        }
    }

    /// Takes a step out of its flow step's list; the node stays in the graph.
    private static func unlist(_ graph: AgentGraph, _ id: String) -> AgentGraph {
        guard let place = placeOf(graph, id) else { return graph }
        return editChains(graph, place.flowId) { chains in chains.map { $0.filter { $0 != id } } }
    }

    /// Removes a step: one inside a flow step leaves its list; a top-level one leaves the path.
    static func removeAnyStep(_ graph: AgentGraph, _ id: String) -> AgentGraph {
        if placeOf(graph, id) == nil { return StepsModel.removeStep(graph, id) }
        var unlisted = unlist(graph, id)
        unlisted.nodes = unlisted.nodes.filter { $0.nodeId != id }
        return unlisted
    }

    /// The top-level row next to a top-level step, when it is a flow step.
    private static func neighbourFlow(_ graph: AgentGraph, _ id: String, up: Bool) -> String? {
        let order = StepsModel.buildSteps(graph).rows.map { $0.stepId ?? "" }
        guard let at = order.firstIndex(of: id) else { return nil }
        let index = up ? at - 1 : at + 1
        guard order.indices.contains(index), let node = graph.node(order[index]), StepsModel.flowNodeTypes.contains(node.nodeType) else { return nil }
        return node.nodeId
    }

    /// Steps a flow step may hold.
    private static let innerKinds = ["GENERATION", "QUERY_ANALYZER", "QUERY_REWRITER", "RESULT_RANKER", "RESPONSE_GENERATOR", "MEMORY"]

    private static func canHold(_ graph: AgentGraph, _ id: String) -> Bool {
        guard let node = graph.node(id) else { return false }
        return innerKinds.contains(node.nodeType)
            && AgentGraph.config(of: node).string("output_key") != "generated_response"
            && (StepsModel.buildSteps(graph).toolsOf[id] ?? []).isEmpty
    }

    static func canMoveAnyStep(_ graph: AgentGraph, _ id: String, up: Bool) -> Bool {
        if placeOf(graph, id) != nil { return true }
        if neighbourFlow(graph, id, up: up) != nil, canHold(graph, id) { return true }
        return StepsModel.canMoveStep(graph, id, up: up)
    }

    /// Moves a step one place. A top-level step moving onto a flow step goes inside it (first
    /// going down, last going up); a step inside moves within its list, and past either end
    /// it moves out, before or after the flow step.
    static func moveAnyStep(_ graph: AgentGraph, _ id: String, up: Bool) -> AgentGraph {
        guard let node = graph.node(id) else { return graph }
        if let place = placeOf(graph, id) {
            let chain = inChain(place, graph)
            let to = place.index + (up ? -1 : 1)
            if to >= 0 && to < chain.count {
                return editChains(graph, place.flowId) { chains in
                    var chains = chains
                    chains[place.branch ?? 0].swapAt(place.index, to)
                    return chains
                }
            }
            let out = unlist(graph, id)
            if !up { return StepsModel.insertStep(out, node, .after(place.flowId)) }
            let order = StepsModel.buildSteps(out).rows.compactMap(\.stepId)
            let before = order.firstIndex(of: place.flowId).flatMap { $0 > 0 ? order[$0 - 1] : nil }
            return StepsModel.insertStep(out, node, before.map { .after($0) } ?? .start)
        }
        if let flowId = neighbourFlow(graph, id, up: up), canHold(graph, id) {
            let off = StepsModel.removeStep(graph, id)
            let flow = off.node(flowId)
            let index = up ? (chainsOf(flow).first ?? []).count : 0
            return insertIntoFlow(off, node, FlowPlace(flowId: flowId, branch: flow?.nodeType == "PARALLEL" ? 0 : nil, index: index))
        }
        return StepsModel.moveStep(graph, id, up: up)
    }

    private static func uniqueKey(_ base: String, _ taken: inout Set<String>) -> String {
        var clean = base.lowercased()
            .replacingOccurrences(of: "[^a-z0-9]+", with: "_", options: .regularExpression)
            .replacingOccurrences(of: "^_+|_+$", with: "", options: .regularExpression)
        if clean.isEmpty { clean = "result" }
        var key = clean
        var n = 2
        while taken.contains(key) {
            key = "\(clean)_\(n)"
            n += 1
        }
        taken.insert(key)
        return key
    }

    /// A key for a step's output that no step writes yet: "result", "result_2"…
    static func freshKey(_ graph: AgentGraph, _ base: String) -> String {
        var taken = keysInUse(graph)
        return uniqueKey(base, &taken)
    }

    /// The names steps write their values under, and the run's own.
    static func keysInUse(_ graph: AgentGraph) -> Set<String> {
        var keys = Set(StepVariables.reservedKeys)
        for node in graph.nodes {
            let config = AgentGraph.config(of: node)
            for key in ["output_key", "saves"] {
                if let value = config.string(key) { keys.insert(value) }
            }
            for field in OutputContract.outputFieldsOf(config) { keys.insert(field.key) }
            if let blind = config.string("blind") {
                keys.insert(blind)
                keys.insert("\(blind)_key")
            }
        }
        return keys
    }

    /// A new flow step with what it needs to be valid: an LLM step inside (two branches for
    /// Parallel), the key its results go to, and a Loop's exit route and pass cap.
    static func newFlow(_ graph: AgentGraph, _ nodeType: String, _ name: String, innerName: String) -> (graph: AgentGraph, flow: GraphNode) {
        var taken = keysInUse(graph)
        var next = graph
        func inner(_ label: String, _ key: String, _ template: String) -> GraphNode {
            let node = StepsModel.newStep(next, "GENERATION", label, JSObject([
                ("input_template", .string(template)), ("response_format", .string("text")), ("output_key", .string(key)),
            ]).jsonText)
            next.nodes.append(node)
            return node
        }
        if nodeType == "PARALLEL" {
            let a = inner("\(innerName) 1", uniqueKey("branch_1", &taken), "{original_query}")
            let b = inner("\(innerName) 2", uniqueKey("branch_2", &taken), "{original_query}")
            let flow = StepsModel.newStep(next, nodeType, name, JSObject([
                ("branches", .array([.strings([a.nodeId]), .strings([b.nodeId])])),
                ("join", .strings([AgentGraph.config(of: a).string("output_key") ?? "", AgentGraph.config(of: b).string("output_key") ?? ""])),
            ]).jsonText)
            return (next, flow)
        }
        if nodeType == "FOR_EACH" {
            let step = inner(innerName, uniqueKey("result", &taken), "{item}")
            let flow = StepsModel.newStep(next, nodeType, name, JSObject([
                ("steps", .strings([step.nodeId])), ("items", .array([])), ("saves", .string(uniqueKey("results", &taken))),
            ]).jsonText)
            return (next, flow)
        }
        let step = inner(innerName, uniqueKey("verdict", &taken), "{original_query}")
        let flow = StepsModel.newStep(next, nodeType, name, JSObject([
            ("steps", .strings([step.nodeId])),
            ("exit", .object([("key", .string(AgentGraph.config(of: step).string("output_key") ?? "")), ("type", .string("value")), ("value", .string("approved"))])),
            ("maxPasses", .num(3)),
        ]).jsonText)
        return (next, flow)
    }

    /// Keeps a Parallel step's join on the keys its branches write.
    static func withJoin(_ graph: AgentGraph, _ flowId: String) -> AgentGraph {
        guard let flow = graph.node(flowId), flow.nodeType == "PARALLEL" else { return graph }
        let join = chainsOf(flow).flatMap { $0 }.compactMap { graph.config($0).string("output_key") }.filter { !$0.isEmpty }
        return graph.patchingConfig(flowId, [("join", .strings(join))])
    }

    /// Sets keys of a flow step's config (nil removes one).
    static func setFlowConfig(_ graph: AgentGraph, _ flowId: String, _ patch: [(String, JSONValue?)]) -> AgentGraph {
        graph.patchingConfig(flowId, patch)
    }

    /// Adds a Parallel branch with one LLM step.
    static func addBranch(_ graph: AgentGraph, _ flowId: String, innerName: String) -> AgentGraph {
        guard let flow = graph.node(flowId), flow.nodeType == "PARALLEL" else { return graph }
        var taken = keysInUse(graph)
        let branch = chainsOf(flow).count
        let node = StepsModel.newStep(graph, "GENERATION", "\(innerName) \(branch + 1)", JSObject([
            ("input_template", .string("{original_query}")), ("response_format", .string("text")),
            ("output_key", .string(uniqueKey("branch_\(branch + 1)", &taken))),
        ]).jsonText)
        return withJoin(insertIntoFlow(graph, node, FlowPlace(flowId: flowId, branch: branch, index: 0)), flowId)
    }

    /// A For each step's results shuffled and without vendor names, named after its results.
    static func blindOn(_ graph: AgentGraph, _ flowId: String) -> AgentGraph {
        guard let node = graph.node(flowId) else { return graph }
        let saves = AgentGraph.config(of: node).string("saves") ?? ""
        let base = "\(saves.isEmpty ? "results" : saves)_blind"
        return setFlowConfig(graph, flowId, [("blind", .string(freshKey(graph, base)))])
    }

    /// Renames the value a step writes under `from` after `label`, and every step that reads it.
    static func renameValue(_ graph: AgentGraph, _ from: String, _ label: String) -> AgentGraph {
        if label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return graph }
        return renameKeyReferences(graph, from, renamedKey(graph, from, label))
    }

    /// The key `label` gives a value now named `from`, clear of every other name.
    static func renamedKey(_ graph: AgentGraph, _ from: String, _ label: String, alsoFree: [String] = []) -> String {
        let free = [from] + alsoFree
        let taken = keysInUse(graph).filter { !free.contains($0) }
        return OutputContract.keyFromLabel(label, taken: Array(taken))
    }

    /// Renames a For each step's blind results after `label`, and the steps that read them.
    static func renameBlind(_ graph: AgentGraph, _ flowId: String, _ label: String) -> AgentGraph {
        guard let current = graph.config(flowId).string("blind"), !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return graph }
        let key = renamedKey(graph, current, label, alsoFree: ["\(current)_key"])
        if key == current { return graph }
        return renameKeyReferences(
            renameKeyReferences(setFlowConfig(graph, flowId, [("blind", .string(key))]), "\(current)_key", "\(key)_key"),
            current, key
        )
    }

    /// Points every step that reads `from` at `to`: its placeholders and the config values
    /// that name it. `only` limits it to some steps.
    static func renameKeyReferences(_ graph: AgentGraph, _ from: String, _ to: String, only: (String) -> Bool = { _ in true }) -> AgentGraph {
        if from == to { return graph }
        guard let pattern = try? NSRegularExpression(pattern: "\\{" + NSRegularExpression.escapedPattern(for: from) + "(?=[.}])") else { return graph }
        let template = NSRegularExpression.escapedTemplate(for: "{\(to)")
        func rewrite(_ value: JSONValue) -> JSONValue {
            switch value {
            case .string(let text):
                if text == from { return .string(to) }
                return .string(pattern.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: template))
            case .array(let items): return .array(items.map(rewrite))
            case .object(let pairs): return .object(pairs.map { ($0.0, rewrite($0.1)) })
            default: return value
            }
        }
        var next = graph
        next.nodes = graph.nodes.map { node in
            guard only(node.nodeId) else { return node }
            let config = AgentGraph.config(of: node)
            let rewritten = rewrite(config.json).jsStringify
            if rewritten == config.jsonText { return node }
            var updated = node
            updated.config = rewritten
            return updated
        }
        return next
    }
}
