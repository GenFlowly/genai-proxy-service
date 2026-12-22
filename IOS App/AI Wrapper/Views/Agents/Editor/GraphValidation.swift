import Foundation

/// A problem that keeps an agent from being committed (GraphEditorWidget/validation.ts).
nonisolated struct GraphIssue: Equatable, Hashable {
    let code: String
    let message: String
    /// The step the issue is on, when it is on one.
    var nodeId: String?
}

/// The server's structural rules, checked before Commit so problems show on the steps.
nonisolated enum GraphValidation {
    private static let flowTypes: Set<String> = ["PARALLEL", "FOR_EACH", "LOOP"]

    private static func hasDirectedCycle(_ adjacency: [String: [String]], order: [String]) -> Bool {
        var state: [String: Int] = [:]
        for root in order where state[root] == nil {
            var stack: [(String, Int)] = [(root, 0)]
            state[root] = 1
            while !stack.isEmpty {
                let (node, next) = stack[stack.count - 1]
                let neighbors = adjacency[node] ?? []
                if next >= neighbors.count {
                    state[node] = 2
                    stack.removeLast()
                    continue
                }
                stack[stack.count - 1].1 += 1
                let target = neighbors[next]
                if state[target] == 1 { return true }
                if state[target] == nil {
                    state[target] = 1
                    stack.append((target, 0))
                }
            }
        }
        return false
    }

    /// The chains of steps a flow step's config holds: each branch, or its steps.
    private static func flowChains(_ config: String) -> [[String]] {
        guard let parsed = JSObject(JSONValue.parse(config.isEmpty ? "{}" : config)) else { return [] }
        if let branches = parsed["branches"]?.array {
            return branches.map { $0.array?.compactMap(\.string) ?? [] }.filter { !$0.isEmpty }
        }
        let steps = parsed.strings("steps") ?? []
        return steps.isEmpty ? [] : [steps]
    }

    static func validate(_ graph: AgentGraph) -> [GraphIssue] {
        var issues: [GraphIssue] = []
        func issue(_ code: String, _ key: String, _ args: [String: CustomStringConvertible] = [:], nodeId: String? = nil) {
            issues.append(GraphIssue(code: code, message: L("agentEditor.issue.\(key)", args), nodeId: nodeId))
        }

        if graph.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { issue("name-blank", "nameBlank") }
        if graph.maxIterations < 1 || graph.maxIterations > 100 { issue("max-iterations-range", "maxIterations") }
        if JSObject(JSONValue.parse(graph.edges)) == nil && JSONValue.parse(graph.edges)?.array == nil {
            issue("edges-json-invalid", "edgesInvalid")
        }
        let parsed = graph.edgesJSON
        let nodeIds = Set(graph.nodes.map(\.nodeId))
        let nodeName = { (id: String) in graph.node(id)?.name ?? id }
        let isValidTarget = { (id: String) in id == endNodeId || nodeIds.contains(id) }

        if graph.entryPoint.isEmpty {
            issue("entry-point-missing", "entryMissing")
        } else if !nodeIds.contains(graph.entryPoint) {
            issue("entry-point-unknown", "entryUnknown", ["id": graph.entryPoint])
        }

        for edge in parsed.edges {
            if !nodeIds.contains(edge.from) { issue("edge-from-unknown", "edgeFromUnknown", ["id": edge.from]) }
            if !isValidTarget(edge.to) { issue("edge-to-unknown", "edgeToUnknown", ["id": edge.to]) }
            if edge.from == edge.to { issue("self-loop", "selfLoop", ["name": nodeName(edge.from)]) }
        }

        for cond in parsed.conditionalEdges {
            if !nodeIds.contains(cond.from) { issue("edge-from-unknown", "conditionalFromUnknown", ["id": cond.from]) }
            let type = cond.type
            if !["tool_route", "rules", "approval"].contains(type), (cond.conditionKey ?? "").trimmingCharacters(in: .whitespaces).isEmpty {
                issue("condition-key-blank", "conditionKeyBlank", ["name": nodeName(cond.from)])
            }
            let declared = cond.routes.keys
            switch type {
            case "value":
                if declared.isEmpty {
                    issue("condition-routes-invalid", "valueNoRoutes", ["name": nodeName(cond.from)])
                } else if declared.contains(where: { $0.trimmingCharacters(in: .whitespaces).isEmpty }) {
                    issue("condition-routes-invalid", "valueBlankRoute", ["name": nodeName(cond.from)])
                }
            case "rules":
                if declared.count < 2 || !declared.contains(defaultRouteLabel) {
                    issue("condition-routes-invalid", "rulesRoutes", ["name": nodeName(cond.from)])
                }
            case "tool_route":
                let labels = ["builtin", "caller", "none"]
                if declared.count != labels.count || !labels.allSatisfy(declared.contains) {
                    issue("condition-routes-invalid", "toolRoutes", ["name": nodeName(cond.from)])
                }
            case "approval":
                if !["approved", "not_approved"].allSatisfy(declared.contains) || !declared.allSatisfy(["approved", "changes", "not_approved"].contains) {
                    issue("condition-routes-invalid", "approvalRoutes", ["name": nodeName(cond.from)])
                }
            default:
                if declared.count != 2 || !["true", "false"].allSatisfy(declared.contains) {
                    issue("condition-routes-invalid", "boolRoutes", ["name": nodeName(cond.from)])
                }
            }
            for route in conditionRouteLabels(cond) {
                let target = cond.target(route) ?? ""
                if target.isEmpty {
                    issue("route-target-missing", "routeMissing", ["name": nodeName(cond.from), "route": route])
                } else if !isValidTarget(target) {
                    issue("edge-to-unknown", "routeUnknown", ["route": route, "name": nodeName(cond.from), "id": target])
                }
            }
        }

        var plainCounts: [String: Int] = [:]
        var conditionalCounts: [String: Int] = [:]
        var froms: [String] = []
        for edge in parsed.edges {
            plainCounts[edge.from, default: 0] += 1
            if !froms.contains(edge.from) { froms.append(edge.from) }
        }
        for cond in parsed.conditionalEdges {
            conditionalCounts[cond.from, default: 0] += 1
            if !froms.contains(cond.from) { froms.append(cond.from) }
        }
        for from in froms {
            let plain = plainCounts[from] ?? 0
            let conditional = conditionalCounts[from] ?? 0
            if plain > 1 || conditional > 1 || (plain > 0 && conditional > 0) {
                issue("multiple-outgoing", "multipleOutgoing", ["name": nodeName(from)])
            }
        }

        var adjacency: [String: [String]] = [:]
        var order: [String] = []
        func addEdge(_ from: String, _ to: String) {
            if adjacency[from] == nil { order.append(from) }
            adjacency[from, default: []].append(to)
        }
        for edge in parsed.edges { addEdge(edge.from, edge.to) }
        for cond in parsed.conditionalEdges {
            for (label, target) in cond.routes.pairs {
                if cond.conditionType == "approval" && label == "changes" { continue }
                if let target = target.string, !target.isEmpty { addEdge(cond.from, target) }
            }
        }
        if hasDirectedCycle(adjacency, order: order) && !graph.nodes.contains(where: { $0.nodeType == toolExecutorNodeType }) {
            issue("cycle-needs-tools-step", "cycle")
        }

        for node in graph.nodes where node.nodeType == RouteModel.nodeType {
            guard let config = JSObject(JSONValue.parse(node.config.isEmpty ? "{}" : node.config)) else { continue }
            let list = config["paths"]?.array ?? []
            let blank = list.contains { item in
                let path = JSObject(item) ?? JSObject()
                let op = path["op"].map { $0.string ?? $0.jsStringify } ?? "is"
                let needsValue = !["is_empty", "is_not_empty"].contains(op)
                let key = path.string("key")?.trimmingCharacters(in: .whitespaces) ?? ""
                let value: String
                switch path["value"] {
                case .string(let text)?: value = text
                case .number(let text)?: value = text
                case .bool(let flag)?: value = flag ? "true" : "false"
                default: value = ""
                }
                return key.isEmpty || (needsValue && value.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            if list.isEmpty || blank {
                issue("route-path-invalid", list.isEmpty ? "routePathsMissing" : "routePathsBlank", ["name": node.name], nodeId: node.nodeId)
            }
        }

        for node in graph.nodes where flowTypes.contains(node.nodeType) {
            guard let config = JSObject(JSONValue.parse(node.config.isEmpty ? "{}" : node.config)) else { continue }
            let chains = flowChains(node.config)
            if node.nodeType == "PARALLEL" {
                let branches = config["branches"]?.array ?? []
                if branches.count < 2 || chains.count < branches.count {
                    issue("parallel-branches", "parallelBranches", ["name": node.name], nodeId: node.nodeId)
                }
                if (config["join"]?.array ?? []).isEmpty {
                    issue("parallel-join", "parallelJoin", ["name": node.name], nodeId: node.nodeId)
                }
                continue
            }
            if chains.isEmpty { issue("flow-steps-missing", "flowSteps", ["name": node.name], nodeId: node.nodeId) }
            if node.nodeType == "FOR_EACH" {
                let hasItems = config["items"]?.array != nil
                let hasFrom = !(config.string("itemsFrom")?.trimmingCharacters(in: .whitespaces) ?? "").isEmpty
                if hasItems == hasFrom { issue("for-each-items", "forEachItems", ["name": node.name], nodeId: node.nodeId) }
                let saves = config.string("saves")
                if saves == nil || !OutputContract.isValidKey(saves!) || saves == "generated_response" {
                    issue("for-each-saves", "forEachSaves", ["name": node.name], nodeId: node.nodeId)
                }
            } else {
                let exit = config.object("exit")
                if (exit?.string("key") ?? "").isEmpty { issue("loop-exit-missing", "loopExit", ["name": node.name], nodeId: node.nodeId) }
                let cap = config["maxPasses"]
                let capValue = cap?.double ?? .nan
                if case .number? = cap, capValue >= 1, capValue <= 10, capValue == capValue.rounded() {} else {
                    issue("loop-cap-missing", "loopCap", ["name": node.name], nodeId: node.nodeId)
                }
            }
        }

        var reach = adjacency
        for node in graph.nodes where flowTypes.contains(node.nodeType) {
            for chain in flowChains(node.config) {
                let all = [node.nodeId] + chain
                for i in 0..<(all.count - 1) { reach[all[i], default: []].append(all[i + 1]) }
            }
        }
        if !graph.entryPoint.isEmpty, nodeIds.contains(graph.entryPoint) {
            var visited = Set<String>()
            var queue = [graph.entryPoint]
            while !queue.isEmpty {
                let current = queue.removeFirst()
                if visited.contains(current) { continue }
                visited.insert(current)
                for next in reach[current] ?? [] where !visited.contains(next) { queue.append(next) }
            }
            let unreachable = graph.nodes.filter { !visited.contains($0.nodeId) }
            if !unreachable.isEmpty {
                issue("unreachable-nodes", "unreachable", ["names": unreachable.map(\.name).joined(separator: ", ")])
            }
        }
        return issues
    }
}
