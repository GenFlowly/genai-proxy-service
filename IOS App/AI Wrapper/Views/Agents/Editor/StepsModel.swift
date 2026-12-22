import Foundation

// The Steps view's reading of an agent graph and its edits (AgentStepsWidget/stepsModel.ts).

/// A route block's lane: the steps on it, or the step it goes back to.
nonisolated struct RouteLane: Equatable {
    var label: String
    var rows: [StepRow]
    /// The lane goes to a step placed elsewhere (e.g. back up the list).
    var jumpsTo: String?
    /// The lane ends the run instead of meeting the other lanes.
    var endsRun: Bool
}

nonisolated struct RouteRow: Equatable {
    var fromId: String
    var conditionKey: String
    var conditionType: String
    var lanes: [RouteLane]
    /// Where the lanes meet again; nil when they never do.
    var mergeId: String?
}

/// The steps from the entry point to END, top to bottom. A routing step is followed by a
/// route block with one lane per route.
nonisolated indirect enum StepRow: Equatable {
    case step(String)
    case route(RouteRow)

    var stepId: String? { if case .step(let id) = self { return id }; return nil }
    var routeRow: RouteRow? { if case .route(let row) = self { return row }; return nil }
}

nonisolated struct StepsLayout: Equatable {
    var rows: [StepRow]
    /// LLM step id → the Tools steps its tool loop runs.
    var toolsOf: [String: [String]]
    /// Steps on no path from the entry point.
    var unplaced: [String]
}

/// Where "Add a step" puts the new step.
nonisolated enum InsertPosition: Equatable {
    case start
    case after(String)
    case lane(fromId: String, label: String)
    case afterRoute(fromId: String)
}

nonisolated enum StepsModel {
    static let flowNodeTypes = ["PARALLEL", "FOR_EACH", "LOOP"]

    /// The steps a flow step holds: its Parallel branches, or its For each / Loop steps.
    static func flowStepIds(_ node: GraphNode?) -> [String] {
        guard let node, flowNodeTypes.contains(node.nodeType) else { return [] }
        let config = AgentGraph.config(of: node)
        let branches = (config["branches"]?.array ?? []).flatMap { $0.array?.compactMap(\.string) ?? [] }
        return branches + (config.strings("steps") ?? [])
    }

    private static func isToolRoute(_ edge: ConditionalEdge) -> Bool { edge.conditionType == "tool_route" }

    /// Where a step goes next on the main line: its plain edge, or its tool loop's `none` route.
    static func nextOf(_ edges: EdgesJSON, _ id: String) -> String? {
        if let plain = edges.plain(from: id) { return plain.to }
        if let cond = edges.conditional(from: id), isToolRoute(cond) {
            let none = cond.target("none") ?? ""
            return none.isEmpty ? nil : none
        }
        return nil
    }

    private static func forwardPath(_ edges: EdgesJSON, _ start: String?) -> [String] {
        var path: [String] = []
        var current = start
        while let id = current, id != endNodeId, !path.contains(id) {
            path.append(id)
            current = nextOf(edges, id)
        }
        return path
    }

    static func buildSteps(_ graph: AgentGraph) -> StepsLayout {
        let edges = graph.edgesJSON
        let nodeById = Dictionary(graph.nodes.map { ($0.nodeId, $0) }, uniquingKeysWith: { first, _ in first })
        let inner = Set(graph.nodes.flatMap(flowStepIds))
        var placed = Set<String>()
        var toolsOf: [String: [String]] = [:]
        func isTools(_ id: String?) -> Bool {
            guard let id else { return false }
            return nodeById[id]?.nodeType == toolExecutorNodeType
        }

        func walk(_ start: String?, _ stopAt: Set<String>) -> [StepRow] {
            var rows: [StepRow] = []
            var current = start
            while let id = current, nodeById[id] != nil, !placed.contains(id), !stopAt.contains(id) {
                placed.insert(id)
                rows.append(.step(id))
                let cond = edges.conditional(from: id)
                if let cond, isToolRoute(cond) {
                    let tools = cond.target("builtin")
                    if isTools(tools), let tools, !placed.contains(tools) {
                        toolsOf[id] = [tools]
                        placed.insert(tools)
                    }
                    let none = cond.target("none") ?? ""
                    current = none.isEmpty ? nil : none
                    continue
                }
                guard let cond else {
                    current = nextOf(edges, id)
                    continue
                }
                let labels = conditionRouteLabels(cond)
                let paths = labels
                    .filter { !(cond.conditionType == "approval" && $0 == "changes") }
                    .map { forwardPath(edges, cond.target($0)) }
                let mergeId = paths.first?.first { pid in
                    pid != id && !placed.contains(pid) && paths.allSatisfy { $0.contains(pid) }
                }
                var stop = stopAt
                if let mergeId { stop.insert(mergeId) }
                var lanes: [RouteLane] = []
                for label in labels {
                    let target = cond.target(label)
                    var jumpsTo: String?
                    if let target, !target.isEmpty, target != endNodeId, target != mergeId, placed.contains(target) {
                        jumpsTo = target
                    }
                    let laneRows = jumpsTo != nil ? [] : walk((target ?? "").isEmpty ? nil : target, stop)
                    lanes.append(RouteLane(label: label, rows: laneRows, jumpsTo: jumpsTo, endsRun: mergeId == nil && jumpsTo == nil))
                }
                rows.append(.route(RouteRow(fromId: id, conditionKey: cond.conditionKey ?? "", conditionType: cond.type, lanes: lanes, mergeId: mergeId)))
                current = mergeId
            }
            return rows
        }

        let rows = walk(graph.entryPoint.isEmpty ? nil : graph.entryPoint, [])
        let unplaced = graph.nodes.map(\.nodeId).filter { !placed.contains($0) && !inner.contains($0) }
        return StepsLayout(rows: rows, toolsOf: toolsOf, unplaced: unplaced)
    }

    /// Every row, lanes included, depth first.
    static func flattenRows(_ rows: [StepRow]) -> [StepRow] {
        rows.flatMap { row -> [StepRow] in
            if case .route(let route) = row {
                return [row] + route.lanes.flatMap { flattenRows($0.rows) }
            }
            return [row]
        }
    }

    static func routeRowOf(_ graph: AgentGraph, _ fromId: String) -> RouteRow? {
        flattenRows(buildSteps(graph).rows).compactMap(\.routeRow).first { $0.fromId == fromId }
    }

    private struct Link: Equatable {
        let from: String
        var route: String?
    }

    private static func linksTo(_ edges: EdgesJSON, _ target: String) -> [Link] {
        var links = edges.edges.filter { $0.to == target }.map { Link(from: $0.from) }
        for cond in edges.conditionalEdges {
            for (route, to) in cond.routes.pairs where to.string == target {
                links.append(Link(from: cond.from, route: route))
            }
        }
        return links
    }

    private static func retarget(_ edges: inout EdgesJSON, _ links: [Link], _ to: String) {
        for link in links {
            if let route = link.route {
                if let index = edges.conditionalEdges.firstIndex(where: { $0.from == link.from }) {
                    edges.conditionalEdges[index].setTarget(route, to)
                }
            } else if let index = edges.edges.firstIndex(where: { $0.from == link.from }) {
                edges.edges[index].to = to
            }
        }
    }

    enum InsertError: Error { case noRoutes, routesNeverMeet, routingStep }

    private static func insertionPoint(_ graph: AgentGraph, _ edges: EdgesJSON, _ position: InsertPosition) throws -> (links: [Link], to: String) {
        switch position {
        case .lane(let fromId, let label):
            guard let cond = edges.conditional(from: fromId) else { throw InsertError.noRoutes }
            let target = cond.target(label) ?? ""
            return ([Link(from: fromId, route: label)], target.isEmpty ? endNodeId : target)
        case .afterRoute(let fromId):
            guard let mergeId = routeRowOf(graph, fromId)?.mergeId else { throw InsertError.routesNeverMeet }
            return (linksTo(edges, mergeId), mergeId)
        case .after(let id):
            if let plain = edges.plain(from: id) { return ([Link(from: id)], plain.to) }
            if let cond = edges.conditional(from: id) {
                if isToolRoute(cond) {
                    let none = cond.target("none") ?? ""
                    return ([Link(from: id, route: "none")], none.isEmpty ? endNodeId : none)
                }
                throw InsertError.routingStep
            }
            return ([], endNodeId)
        case .start:
            return ([], endNodeId)
        }
    }

    /// Points the step's way out (its plain edge, or its tool loop's `none` route) at `to`.
    private static func continueTo(_ edges: inout EdgesJSON, _ id: String, _ to: String) {
        if let index = edges.conditionalEdges.firstIndex(where: { $0.from == id && isToolRoute($0) }) {
            edges.conditionalEdges[index].setTarget("none", to)
            return
        }
        edges.edges = edges.edges.filter { $0.from != id }
        edges.edges.append(PlainEdge(from: id, to: to))
    }

    private static func attach(_ graph: AgentGraph, _ node: GraphNode, _ position: InsertPosition) throws -> AgentGraph {
        var edges = graph.edgesJSON
        var next = graph
        if !graph.nodes.contains(where: { $0.nodeId == node.nodeId }) { next.nodes.append(node) }
        if position == .start {
            continueTo(&edges, node.nodeId, graph.entryPoint.isEmpty ? endNodeId : graph.entryPoint)
            next.entryPoint = node.nodeId
            return next.withEdges(edges)
        }
        let point = try insertionPoint(graph, edges, position)
        if point.links.isEmpty, case .after(let id) = position {
            edges.edges.append(PlainEdge(from: id, to: node.nodeId))
        } else {
            retarget(&edges, point.links, node.nodeId)
        }
        continueTo(&edges, node.nodeId, point.to)
        return next.withEdges(edges)
    }

    /// A new step of `nodeType` named `name`, with `config` (JSON).
    static func newStep(_ graph: AgentGraph, _ nodeType: String, _ name: String, _ config: String = "{}") -> GraphNode {
        GraphNode(nodeId: nextTempNodeId(graph.nodes.map(\.nodeId)), nodeType: nodeType, name: name, config: config)
    }

    /// The graph with `node` placed at `position`; unchanged when it can't go there.
    static func insertStep(_ graph: AgentGraph, _ node: GraphNode, _ position: InsertPosition) -> AgentGraph {
        (try? attach(graph, node, position)) ?? graph
    }

    /// Takes a step off the path: every link into it now leads where it led (for a routing
    /// step, where its routes meet again, else its first route). With `keep`, the step stays
    /// in the graph with its tool loop; otherwise it goes, with its own tool loop and the
    /// steps inside it.
    private static func detach(_ graph: AgentGraph, _ id: String, keep: Bool) -> AgentGraph {
        var edges = graph.edgesJSON
        let layout = buildSteps(graph)
        let node = graph.node(id)
        let routing = edges.conditionalEdges.first { $0.from == id && !isToolRoute($0) }
        let next: String?
        if let routing {
            next = routeRowOf(graph, id)?.mergeId ?? routing.routes.pairs.first?.1.string
        } else {
            next = nextOf(edges, id)
        }
        let to = (next ?? "").isEmpty ? endNodeId : next!
        let tools = layout.toolsOf[id] ?? []
        retarget(&edges, linksTo(edges, id).filter { $0.from != id && !tools.contains($0.from) }, to)

        let shared = { (tool: String) in edges.conditionalEdges.contains { $0.from != id && $0.target("builtin") == tool } }
        let gone: Set<String> = keep ? [] : Set([id] + tools.filter { !shared($0) } + flowStepIds(node))
        if keep {
            edges.edges = edges.edges.filter { $0.from != id }
            if let index = edges.conditionalEdges.firstIndex(where: { $0.from == id && isToolRoute($0) }) {
                edges.conditionalEdges[index].setTarget("none", endNodeId)
            }
        }
        edges.edges = edges.edges.filter { !gone.contains($0.from) && !gone.contains($0.to) }
        edges.conditionalEdges = edges.conditionalEdges.filter { !gone.contains($0.from) }
        var out = graph.withEdges(edges)
        if graph.entryPoint == id { out.entryPoint = to == endNodeId ? "" : to }
        out.nodes = graph.nodes.filter { !gone.contains($0.nodeId) }
        return out
    }

    static func removeStep(_ graph: AgentGraph, _ id: String) -> AgentGraph {
        withoutLostApprovalSteps(detach(graph, id, keep: false))
    }

    /// An Approval step whose shown or Send back step is gone forgets it; without a Send back
    /// step it has no Ask for changes route.
    private static func withoutLostApprovalSteps(_ graph: AgentGraph) -> AgentGraph {
        let ids = Set(graph.nodes.map(\.nodeId))
        var edges = graph.edgesJSON
        var changed = false
        let nodes = graph.nodes.map { node -> GraphNode in
            guard node.nodeType == approvalNodeType else { return node }
            var config = AgentGraph.config(of: node)
            func lost(_ key: String) -> Bool {
                guard let value = config.string(key), !value.isEmpty else { return false }
                return !ids.contains(value)
            }
            let lostShow = lost("show")
            let lostSendBack = lost("send_back")
            guard lostShow || lostSendBack else { return node }
            if lostShow { config["show"] = nil }
            if lostSendBack {
                config["send_back"] = nil
                if let index = edges.conditionalEdges.firstIndex(where: { $0.from == node.nodeId }) {
                    edges.conditionalEdges[index].setTarget("changes", nil)
                }
            }
            changed = true
            var updated = node
            updated.config = config.jsonText
            return updated
        }
        guard changed else { return graph }
        var out = graph.withEdges(edges)
        out.nodes = nodes
        return out
    }

    private static func routes(_ graph: AgentGraph, _ id: String) -> Bool {
        graph.edgesJSON.conditionalEdges.contains { $0.from == id && !isToolRoute($0) }
    }

    /// The step a step can swap places with, or nil when it can't move that way.
    private static func swapTarget(_ graph: AgentGraph, _ id: String, _ up: Bool) -> String? {
        let order = buildSteps(graph).rows.map { $0.stepId ?? "" }
        guard let at = order.firstIndex(of: id) else { return nil }
        let index = up ? at - 1 : at + 1
        guard order.indices.contains(index) else { return nil }
        let other = order[index]
        if other.isEmpty || routes(graph, id) || routes(graph, other) { return nil }
        return other
    }

    static func canMoveStep(_ graph: AgentGraph, _ id: String, up: Bool) -> Bool {
        swapTarget(graph, id, up) != nil
    }

    /// Moves a top-level step one place up or down, past a neighbour that doesn't route.
    static func moveStep(_ graph: AgentGraph, _ id: String, up: Bool) -> AgentGraph {
        guard let other = swapTarget(graph, id, up), let node = graph.node(id) else { return graph }
        let detached = detach(graph, id, keep: true)
        if !up { return insertStep(detached, node, .after(other)) }
        let order = buildSteps(graph).rows.compactMap(\.stepId)
        let before = order.firstIndex(of: other).flatMap { $0 > 0 ? order[$0 - 1] : nil }
        return insertStep(detached, node, before.map { .after($0) } ?? .start)
    }

    static func renameStep(_ graph: AgentGraph, _ id: String, _ name: String) -> AgentGraph {
        var next = graph
        next.nodes = graph.nodes.map { $0.nodeId == id ? GraphNode(nodeId: $0.nodeId, nodeType: $0.nodeType, name: name, config: $0.config) : $0 }
        return next
    }

    /// The step's routing as the step settings edit it.
    struct Conditional: Equatable {
        var key: String
        var type: String
        var routes: [String]
    }

    static func conditionalOf(_ graph: AgentGraph, _ id: String) -> Conditional? {
        guard let cond = graph.edgesJSON.conditional(from: id) else { return nil }
        return Conditional(key: cond.conditionKey ?? "", type: cond.type, routes: conditionRouteLabels(cond))
    }

    /// Applies a routing change: routes keep their targets (renamed ones through `renames`); a
    /// new route goes where the step went before; turning routing off continues to the first
    /// route's target.
    static func applyConditional(_ graph: AgentGraph, _ id: String, _ conditional: Conditional?, renames: [String: String] = [:]) -> AgentGraph {
        var edges = graph.edgesJSON
        let old = edges.conditional(from: id)
        let plain = edges.plain(from: id)
        guard let conditional else {
            if let old {
                edges.conditionalEdges.removeAll { $0 == old }
                let first = old.targets.first { !$0.isEmpty } ?? endNodeId
                edges.edges.append(PlainEdge(from: id, to: first))
            }
            return graph.withEdges(edges)
        }
        let oldLabelOf = Dictionary(renames.map { ($0.value, $0.key) }, uniquingKeysWith: { first, _ in first })
        let fallback = plain?.to ?? endNodeId
        var routes = JSObject()
        for label in conditional.routes {
            let target = old?.target(label) ?? oldLabelOf[label].flatMap { old?.target($0) } ?? fallback
            routes[label] = .string(target)
        }
        let spec = ConditionalEdge(from: id, conditionKey: conditional.key, conditionType: conditional.type == "bool" ? nil : conditional.type, routes: routes)
        edges.conditionalEdges = edges.conditionalEdges.filter { $0 != old } + [spec]
        edges.edges = edges.edges.filter { $0.from != id }
        return graph.withEdges(edges)
    }

    /// Adds a route to a step that routes by value; it ends the run until a step is added to it.
    static func addRoute(_ graph: AgentGraph, _ id: String, _ label: String) -> AgentGraph {
        var edges = graph.edgesJSON
        let name = label.trimmingCharacters(in: .whitespaces)
        guard let index = edges.conditionalEdges.firstIndex(where: { $0.from == id }) else { return graph }
        let cond = edges.conditionalEdges[index]
        guard cond.conditionType == "value", !name.isEmpty, cond.routes[name] == nil else { return graph }
        var ordered = JSObject()
        for (label, to) in cond.routes.pairs where label != defaultRouteLabel { ordered[label] = to }
        ordered[name] = .string(endNodeId)
        if let fallback = cond.routes[defaultRouteLabel] { ordered[defaultRouteLabel] = fallback }
        edges.conditionalEdges[index].routes = ordered
        return graph.withEdges(edges)
    }

    /// A blank agent: no steps yet.
    static func blankGraph(_ name: String) -> AgentGraph {
        AgentGraph(name: name, entryPoint: "", maxIterations: GraphCanonical.defaultMaxIterations, edges: #"{"edges":[],"conditional_edges":[]}"#, nodes: [])
    }
}

// MARK: - Step choices (stepChoices.ts)

nonisolated struct StepChoice: Equatable, Identifiable {
    enum Group { case steps, flow }
    let nodeType: String
    let labelKey: String
    let descriptionKey: String
    let group: Group
    /// Offered only inside the Mac app, and never inside a flow step.
    var desktopOnly = false
    var id: String { nodeType }
    var label: String { L(labelKey) }
    var description: String { L(descriptionKey) }

    /// What "Add a step" offers, in order: the steps, then the flow steps.
    static let all: [StepChoice] = [
        StepChoice(nodeType: "GENERATION", labelKey: "agentEditor.choice.llm", descriptionKey: "agentEditor.choice.llmDescription", group: .steps),
        StepChoice(nodeType: "MEMORY", labelKey: "agentEditor.choice.memory", descriptionKey: "agentEditor.choice.memoryDescription", group: .steps),
        StepChoice(nodeType: approvalNodeType, labelKey: "agentEditor.choice.approval", descriptionKey: "agentEditor.choice.approvalDescription", group: .steps),
        StepChoice(nodeType: Agent.codingAgentNodeType, labelKey: "agentEditor.choice.coding", descriptionKey: "agentEditor.choice.codingDescription", group: .steps, desktopOnly: true),
        StepChoice(nodeType: "FOR_EACH", labelKey: "agentEditor.choice.forEach", descriptionKey: "agentEditor.choice.forEachDescription", group: .flow),
        StepChoice(nodeType: "PARALLEL", labelKey: "agentEditor.choice.parallel", descriptionKey: "agentEditor.choice.parallelDescription", group: .flow),
        StepChoice(nodeType: "LOOP", labelKey: "agentEditor.choice.loop", descriptionKey: "agentEditor.choice.loopDescription", group: .flow),
        StepChoice(nodeType: RouteModel.nodeType, labelKey: "agentEditor.choice.route", descriptionKey: "agentEditor.choice.routeDescription", group: .flow),
    ]

    /// What the phone app offers: a Mac-app-only step only in the Mac app.
    static var offered: [StepChoice] { all.filter { !$0.desktopOnly } }

    /// Steps a flow step may hold: LLM steps and Memory.
    static var inner: [StepChoice] {
        offered.filter { $0.group == .steps && $0.nodeType != "HUMAN_INPUT" && $0.nodeType != approvalNodeType && !$0.desktopOnly }
    }

    /// `base`, or `base 2`, `base 3`… whichever no step is named yet.
    static func uniqueStepName(_ base: String, taken: [String]) -> String {
        let names = Set(taken)
        if !names.contains(base) { return base }
        var n = 2
        while names.contains("\(base) \(n)") { n += 1 }
        return "\(base) \(n)"
    }
}
