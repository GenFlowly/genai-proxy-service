import Foundation

// Route and Approval steps (AgentStepsWidget/routeModel.ts and approvalModel.ts).

/// A Route step's path: the rule it checks and its id in the route's edge.
nonisolated struct RoutePath: Equatable, Identifiable {
    /// The path's name in the route's edge; never shown.
    var id: String
    /// The value the rule reads, as a template names it (`verdict`, `item.vendor`).
    var key: String
    var op: String
    /// What the value is compared with; nil for is_empty and is_not_empty.
    var value: String?

    var json: JSONValue {
        var pairs: [(String, JSONValue)] = [("id", .string(id)), ("key", .string(key)), ("op", .string(op))]
        if let value { pairs.append(("value", .string(value))) }
        return .object(pairs)
    }
}

/// A Route step: no model call; it sends the run down the first path whose rule holds, else
/// down Otherwise. Its paths are its config's `paths`; its conditional edge (type "rules") maps
/// each path's id, and Otherwise (`__default__`), to the step the path goes to.
nonisolated enum RouteModel {
    static let nodeType = "ROUTE"
    static let ops = ["is", "is_not", "contains", "not_contains", "is_empty", "is_not_empty", "greater_than", "less_than"]
    /// The rules that need no value to compare with.
    static let valuelessOps = ["is_empty", "is_not_empty"]

    static func isRouteStep(_ node: GraphNode?) -> Bool { node?.nodeType == nodeType }

    /// A Route step's paths, in the order they are checked.
    static func pathsOf(_ node: GraphNode?) -> [RoutePath] {
        guard let node, let raw = AgentGraph.config(of: node)["paths"]?.array else { return [] }
        return raw.compactMap { item in
            guard let p = JSObject(item), let id = p.string("id"), !id.isEmpty else { return nil }
            let op = p.string("op").flatMap { ops.contains($0) ? $0 : nil } ?? "is"
            var path = RoutePath(id: id, key: p.string("key") ?? "", op: op)
            if !valuelessOps.contains(op), let value = p["value"], !value.isNull {
                switch value {
                case .string(let text): path.value = text
                case .number(let text): path.value = text
                case .bool(let flag): path.value = flag ? "true" : "false"
                default: path.value = value.jsStringify
                }
            }
            return path
        }
    }

    /// A path id no path of the step has yet.
    static func freshPathId(_ paths: [RoutePath]) -> String {
        let taken = Set(paths.map(\.id))
        var n = paths.count + 1
        while taken.contains("path_\(n)") { n += 1 }
        return "path_\(n)"
    }

    /// Gives a Route step (just placed on the path) its two lanes, both going where it went.
    static func routeLanes(_ graph: AgentGraph, _ id: String) -> AgentGraph {
        let ids = pathsOf(graph.node(id)).map(\.id)
        return StepsModel.applyConditional(graph, id, StepsModel.Conditional(key: "", type: "rules", routes: ids + [defaultRouteLabel]))
    }

    /// A new Route step at `position`, with one blank path and Otherwise.
    static func insertRouteStep(_ graph: AgentGraph, _ name: String, _ position: InsertPosition) -> (graph: AgentGraph, node: GraphNode) {
        let config = JSONValue.object([("paths", .array([RoutePath(id: "path_1", key: "", op: "is", value: "").json]))]).jsStringify
        let node = StepsModel.newStep(graph, nodeType, name, config)
        return (routeLanes(StepsModel.insertStep(graph, node, position), node.nodeId), node)
    }

    /// Sets a Route step's paths. A path keeps where it goes; a new one goes where the lanes
    /// meet again (else where Otherwise goes); a removed one's lane goes with it.
    static func setRoutePaths(_ graph: AgentGraph, _ id: String, _ paths: [RoutePath]) -> AgentGraph {
        guard graph.node(id) != nil else { return graph }
        let cond = graph.edgesJSON.conditional(from: id)
        let routes = cond?.routes ?? JSObject()
        let meet = StepsModel.routeRowOf(graph, id)?.mergeId ?? routes[defaultRouteLabel]?.string ?? endNodeId
        let withConfig = graph.patchingConfig(id, [("paths", .array(paths.map(\.json)))])
        var edges = withConfig.edgesJSON
        var ordered = JSObject()
        for path in paths { ordered[path.id] = .string(routes[path.id]?.string ?? meet) }
        ordered[defaultRouteLabel] = .string(routes[defaultRouteLabel]?.string ?? meet)
        edges.conditionalEdges = edges.conditionalEdges.filter { $0.from != id }
            + [ConditionalEdge(from: id, conditionKey: "", conditionType: "rules", routes: ordered)]
        edges.edges = edges.edges.filter { $0.from != id }
        return withConfig.withEdges(edges)
    }

    private static func pathsFromCondition(_ cond: ConditionalEdge) -> (paths: [RoutePath], routes: JSObject) {
        let key = cond.conditionKey ?? ""
        if cond.type == "value" {
            let labels = cond.routes.keys.filter { $0 != defaultRouteLabel }
            var routes = JSObject()
            for label in labels { routes[label] = cond.routes[label] }
            routes[defaultRouteLabel] = cond.routes[defaultRouteLabel] ?? cond.routes.pairs.first?.1 ?? .string(endNodeId)
            return (labels.map { RoutePath(id: $0, key: key, op: "is", value: $0) }, routes)
        }
        return (
            [RoutePath(id: "true", key: key, op: cond.type == "list_empty" ? "is_empty" : "is_not_empty")],
            JSObject([("true", cond.routes["true"] ?? .string(endNodeId)), (defaultRouteLabel, cond.routes["false"] ?? .string(endNodeId))])
        )
    }

    /// Moves routing a step does itself (by a value, yes/no or an empty list) into a Route
    /// step right after it, with the same paths.
    static func withRouteSteps(_ graph: AgentGraph) -> AgentGraph {
        var edges = graph.edgesJSON
        let legacy = edges.conditionalEdges.filter { cond in
            !["tool_route", "rules", "approval"].contains(cond.conditionType ?? "") && !isRouteStep(graph.node(cond.from))
        }
        if legacy.isEmpty { return graph }
        var nodes = graph.nodes
        for cond in legacy {
            let nodeId = nextTempNodeId(nodes.map(\.nodeId))
            let (paths, routes) = pathsFromCondition(cond)
            let name = StepChoice.uniqueStepName(
                L("agentEditor.route.routeBy", ["name": StepVariables.variableLabel(cond.conditionKey ?? "", [])]),
                taken: nodes.map(\.name)
            )
            nodes.append(GraphNode(nodeId: nodeId, nodeType: nodeType, name: name, config: JSONValue.object([("paths", .array(paths.map(\.json)))]).jsStringify))
            if let index = edges.conditionalEdges.firstIndex(of: cond) { edges.conditionalEdges.remove(at: index) }
            edges.conditionalEdges.append(ConditionalEdge(from: nodeId, conditionKey: "", conditionType: "rules", routes: routes))
            edges.edges.append(PlainEdge(from: cond.from, to: nodeId))
        }
        var out = graph.withEdges(edges)
        out.nodes = nodes
        return out
    }
}

nonisolated struct ApprovalSettingsValue: Equatable {
    /// The earlier step whose response the person reads; "" until picked.
    var show: String
    var question: String
    /// The LLM step that rewrites on Ask for changes; "" for none.
    var sendBack: String
    var rounds: Int
}

/// An Approval step: no model call; it shows an earlier step's response and waits. Its
/// conditional edge (type "approval") sends Approved and Not approved on, and Ask for changes
/// back to its Send back step.
nonisolated enum ApprovalModel {
    static let defaultQuestion = "Approve this?"
    static let defaultRounds = 3
    static let maxRounds = 5

    static func approvalOf(_ node: GraphNode?) -> ApprovalSettingsValue {
        let config = AgentGraph.config(of: node)
        let rounds: Int
        if case .number? = config["max_rounds"], let value = config.number("max_rounds"), value == value.rounded() {
            rounds = Int(value)
        } else {
            rounds = defaultRounds
        }
        return ApprovalSettingsValue(
            show: config.string("show") ?? "",
            question: config.string("question") ?? "",
            sendBack: config.string("send_back") ?? "",
            rounds: rounds
        )
    }

    /// Every step that runs before `id`, Approval steps' Ask for changes routes left out.
    static func stepsBefore(_ graph: AgentGraph, _ id: String) -> Set<String> {
        let edges = graph.edgesJSON
        var into: [String: [String]] = [:]
        func link(_ from: String, _ to: String) {
            if !to.isEmpty { into[to, default: []].append(from) }
        }
        for edge in edges.edges { link(edge.from, edge.to) }
        for cond in edges.conditionalEdges {
            for (label, to) in cond.routes.pairs {
                if cond.conditionType == "approval" && label == "changes" { continue }
                link(cond.from, to.string ?? "")
            }
        }
        var seen = Set<String>()
        var stack = into[id] ?? []
        while let next = stack.popLast() {
            if next != id && !seen.contains(next) {
                seen.insert(next)
                stack.append(contentsOf: into[next] ?? [])
            }
        }
        return seen
    }

    /// What an Approval step can show (earlier steps that write a response) and send back to
    /// (earlier LLM steps, up to the one it shows), top to bottom.
    static func choices(_ graph: AgentGraph, _ id: String, show: String) -> (show: [GraphNode], sendBack: [GraphNode]) {
        let before = stepsBefore(graph, id)
        let beforeShow = show.isEmpty ? Set<String>() : stepsBefore(graph, show)
        let earlier = StepsModel.flattenRows(StepsModel.buildSteps(graph).rows).compactMap(\.stepId)
            .filter { before.contains($0) }.compactMap { graph.node($0) }
        let kind = { (node: GraphNode) in StepTypeInfo.kind(node.nodeType) ?? "llm" }
        return (
            earlier.filter { kind($0) == "llm" || kind($0) == "coding" },
            earlier.filter { kind($0) == "llm" && ($0.nodeId == show || beforeShow.contains($0.nodeId)) }
        )
    }

    /// An Approval step's decisions: Approved and Not approved go on where the step went.
    static let decisions = StepsModel.Conditional(key: "", type: "approval", routes: ["approved", "not_approved"])

    /// Writes the step's settings, and its Ask for changes route to its Send back step. A step
    /// without its decisions' edge gets one.
    static func setApproval(_ graph: AgentGraph, _ id: String, _ value: ApprovalSettingsValue) -> AgentGraph {
        func put(_ text: String) -> JSONValue? { text.isEmpty ? nil : .string(text) }
        var next = graph.patchingConfig(id, [
            ("show", put(value.show)),
            ("question", put(value.question)),
            ("send_back", put(value.sendBack)),
            ("max_rounds", .num(value.rounds)),
        ])
        if next.edgesJSON.conditional(from: id) == nil {
            next = StepsModel.applyConditional(next, id, decisions)
        }
        var edges = next.edgesJSON
        guard let index = edges.conditionalEdges.firstIndex(where: { $0.from == id }) else { return next }
        edges.conditionalEdges[index].setTarget("changes", value.sendBack.isEmpty ? nil : value.sendBack)
        return next.withEdges(edges)
    }

    /// A new Approval step at `position`: it shows the nearest earlier step with a response and
    /// sends back to it when that's an LLM step; Approved and Not approved both go on.
    static func insertApprovalStep(_ graph: AgentGraph, _ name: String, _ position: InsertPosition) -> (graph: AgentGraph, node: GraphNode) {
        let config = JSONValue.object([("question", .string(defaultQuestion)), ("max_rounds", .num(defaultRounds))]).jsStringify
        let node = StepsModel.newStep(graph, approvalNodeType, name, config)
        var next = StepsModel.applyConditional(StepsModel.insertStep(graph, node, position), node.nodeId, decisions)
        let shown = choices(next, node.nodeId, show: "").show.last
        let show = shown?.nodeId ?? ""
        next = setApproval(next, node.nodeId, ApprovalSettingsValue(
            show: show,
            question: defaultQuestion,
            sendBack: shown.map { (StepTypeInfo.kind($0.nodeType) ?? "llm") == "llm" } == true ? show : "",
            rounds: defaultRounds
        ))
        return (next, next.node(node.nodeId) ?? node)
    }
}
