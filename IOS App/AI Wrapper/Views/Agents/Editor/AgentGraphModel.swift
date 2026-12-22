import Foundation

// The agent editor's graph, as the web's AgentEditor holds it (component library
// GraphEditorWidget/types.ts and serialization.ts). Configs and edges are JSON text; every
// edit parses and writes them the way JavaScript does, so the iOS editor saves the same
// text the web editor would.

/// A JSON object with JavaScript's key order: insertion order, except that keys which are
/// array indexes ("0", "12") come first in ascending order. Setting a key it has keeps its
/// place; setting nil removes it.
nonisolated struct JSObject: Equatable {
    private(set) var pairs: [(String, JSONValue)] = []

    init() {}

    init(_ pairs: [(String, JSONValue)]) {
        for (key, value) in pairs { self[key] = value }
    }

    /// The object `value` holds, normalized as `JSON.parse` would leave it; nil for anything else.
    init?(_ value: JSONValue?) {
        guard case .object(let pairs)? = value?.jsNormalized else { return nil }
        self.pairs = pairs
    }

    var keys: [String] { pairs.map(\.0) }
    var isEmpty: Bool { pairs.isEmpty }

    subscript(key: String) -> JSONValue? {
        get { pairs.first { $0.0 == key }?.1 }
        set {
            if let index = pairs.firstIndex(where: { $0.0 == key }) {
                if let newValue { pairs[index].1 = newValue } else { pairs.remove(at: index) }
            } else if let newValue {
                if let order = Self.arrayIndex(key) {
                    let at = pairs.firstIndex { Self.arrayIndex($0.0).map { $0 > order } ?? true } ?? pairs.count
                    pairs.insert((key, newValue), at: at)
                } else {
                    pairs.append((key, newValue))
                }
            }
        }
    }

    func string(_ key: String) -> String? { self[key]?.string }
    func number(_ key: String) -> Double? { self[key]?.double }
    func object(_ key: String) -> JSObject? { JSObject(self[key]) }
    /// The strings a list holds; nil when the key isn't a list.
    func strings(_ key: String) -> [String]? { self[key]?.array.map { $0.compactMap(\.string) } }

    /// `{ ...this, ...patch }` where a nil value deletes the key.
    func patched(_ patch: [(String, JSONValue?)]) -> JSObject {
        var next = self
        for (key, value) in patch { next[key] = value }
        return next
    }

    var json: JSONValue { .object(pairs) }
    var jsonText: String { json.jsStringify }

    static func == (lhs: JSObject, rhs: JSObject) -> Bool { lhs.json == rhs.json }

    /// The canonical array index a key names, as JavaScript orders them first.
    private static func arrayIndex(_ key: String) -> UInt32? {
        guard let first = key.utf8.first, first >= 0x30, first <= 0x39 else { return nil }
        if key == "0" { return 0 }
        guard first != 0x30, key.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }), let value = UInt32(key), value < UInt32.max else { return nil }
        return value
    }
}

nonisolated extension JSONValue {
    static func str(_ text: String) -> JSONValue { .string(text) }
    static func num(_ value: Double) -> JSONValue { .number(jsNumber(value)) }
    static func num(_ value: Int) -> JSONValue { .number(String(value)) }
    static func strings(_ list: [String]) -> JSONValue { .array(list.map { .string($0) }) }

    /// The value as `JSON.parse` gives it to JavaScript: numbers in their shortest form and
    /// objects in JavaScript's key order.
    var jsNormalized: JSONValue {
        switch self {
        case .number(let text): return .number(Self.jsNumber(Double(text) ?? .nan))
        case .array(let items): return .array(items.map(\.jsNormalized))
        case .object(let pairs): return JSObject(pairs.map { ($0.0, $0.1.jsNormalized) }).json
        default: return self
        }
    }

    /// `JSON.stringify(value)`.
    var jsStringify: String {
        switch self {
        case .null: return "null"
        case .bool(let value): return value ? "true" : "false"
        case .number(let text): return text
        case .string(let text): return Self.jsQuote(text)
        case .array(let items): return "[" + items.map(\.jsStringify).joined(separator: ",") + "]"
        case .object(let pairs):
            return "{" + JSObject(pairs).pairs.map { Self.jsQuote($0.0) + ":" + $0.1.jsStringify }.joined(separator: ",") + "}"
        }
    }

    /// `JSON.stringify(value, null, 2)`.
    func jsPretty(indent: Int = 0) -> String {
        let pad = String(repeating: "  ", count: indent + 1)
        let close = String(repeating: "  ", count: indent)
        switch self {
        case .array(let items) where !items.isEmpty:
            return "[\n" + items.map { pad + $0.jsPretty(indent: indent + 1) }.joined(separator: ",\n") + "\n\(close)]"
        case .object(let pairs) where !pairs.isEmpty:
            return "{\n" + JSObject(pairs).pairs.map { pad + Self.jsQuote($0.0) + ": " + $0.1.jsPretty(indent: indent + 1) }.joined(separator: ",\n") + "\n\(close)}"
        default:
            return jsStringify
        }
    }

    static func jsQuote(_ text: String) -> String {
        var out = "\""
        for scalar in text.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        return out + "\""
    }

    /// A number as JavaScript prints it (`String(x)`): its shortest digits, in plain notation
    /// from 1e-6 up to 1e21 and in exponent notation outside that.
    static func jsNumber(_ value: Double) -> String {
        guard value.isFinite else { return "null" }
        if value == 0 { return "0" }
        let negative = value < 0
        var text = "\(abs(value))"
        var exponent = 0
        if let e = text.firstIndex(where: { $0 == "e" || $0 == "E" }) {
            exponent = Int(text[text.index(after: e)...]) ?? 0
            text = String(text[..<e])
        }
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        let whole = String(parts[0])
        let fraction = parts.count > 1 ? String(parts[1]) : ""
        var digits = Array(whole + fraction)
        var point = whole.count + exponent
        while digits.first == "0", digits.count > 1 {
            digits.removeFirst()
            point -= 1
        }
        while digits.last == "0", digits.count > 1 { digits.removeLast() }
        let k = digits.count
        let n = point
        let s = String(digits)
        var out: String
        if k <= n && n <= 21 {
            out = s + String(repeating: "0", count: n - k)
        } else if 0 < n && n <= 21 {
            out = String(digits[0..<n]) + "." + String(digits[n...])
        } else if -6 < n && n <= 0 {
            out = "0." + String(repeating: "0", count: -n) + s
        } else {
            let e = n - 1
            let sign = e < 0 ? "-" : "+"
            out = (k == 1 ? s : String(digits[0]) + "." + String(digits[1...])) + "e" + sign + String(abs(e))
        }
        return negative ? "-" + out : out
    }
}

// MARK: - Graph (GraphEditorWidget/types.ts)

/// The terminal node a route or edge can lead to.
nonisolated let endNodeId = "__end__"
/// Ids of steps added in the editor, until a save stores them.
nonisolated let tempNodeIdPrefix = "new-"
nonisolated let toolExecutorNodeType = "TOOL_EXECUTOR"
nonisolated let approvalNodeType = "APPROVAL"
/// A `value` route that's taken when no other label matches.
nonisolated let defaultRouteLabel = "__default__"

nonisolated struct GraphNode: Equatable, Identifiable {
    var nodeId: String
    var nodeType: String
    var name: String
    /// JSON text.
    var config: String
    var id: String { nodeId }
}

nonisolated struct AgentGraph: Equatable {
    var graphId: String?
    var name: String
    var isDefault: Bool?
    var entryPoint: String
    var maxIterations: Int
    /// The agent's name for the person's message; nil reads "Prompt".
    var inputName: String?
    /// JSON text, see `EdgesJSON`.
    var edges: String
    /// JSON text, see `LayoutJSON`.
    var layout: String?
    var nodes: [GraphNode]

    func node(_ id: String) -> GraphNode? { nodes.first { $0.nodeId == id } }
}

nonisolated struct PlainEdge: Equatable {
    var from: String
    var to: String
}

nonisolated struct ConditionalEdge: Equatable {
    var from: String
    /// nil when the edge has none, as a stored tool loop's may not: it stays left out.
    var conditionKey: String?
    /// nil when the edge doesn't say, which reads as `bool`.
    var conditionType: String?
    /// Route label → target node id (or `__end__`), in JavaScript's key order.
    var routes: JSObject

    var type: String { conditionType ?? "bool" }
    func target(_ label: String) -> String? { routes[label]?.string }
    mutating func setTarget(_ label: String, _ target: String?) { routes[label] = target.map { .string($0) } }
    var targets: [String] { routes.pairs.compactMap { $0.1.string } }
}

nonisolated struct EdgesJSON: Equatable {
    var edges: [PlainEdge] = []
    var conditionalEdges: [ConditionalEdge] = []

    /// parseEdgesJson: anything malformed reads as no edges.
    static func parse(_ text: String?) -> EdgesJSON {
        guard let text, let object = JSObject(JSONValue.parse(text)) else { return EdgesJSON() }
        let plain: [PlainEdge] = (object["edges"]?.array ?? []).compactMap { item in
            guard let edge = JSObject(item), let from = edge.string("from"), let to = edge.string("to") else { return nil }
            return PlainEdge(from: from, to: to)
        }
        let conditional: [ConditionalEdge] = (object["conditional_edges"]?.array ?? []).compactMap { item in
            guard let edge = JSObject(item), let from = edge.string("from") else { return nil }
            return ConditionalEdge(
                from: from,
                conditionKey: edge.string("condition_key"),
                conditionType: edge.string("condition_type"),
                routes: edge.object("routes") ?? JSObject()
            )
        }
        return EdgesJSON(edges: plain, conditionalEdges: conditional)
    }

    func conditional(from id: String) -> ConditionalEdge? { conditionalEdges.first { $0.from == id } }
    func plain(from id: String) -> PlainEdge? { edges.first { $0.from == id } }

    var json: JSONValue {
        .object([
            ("edges", .array(edges.map { .object([("from", .string($0.from)), ("to", .string($0.to))]) })),
            ("conditional_edges", .array(conditionalEdges.map { edge in
                var pairs: [(String, JSONValue)] = [("from", .string(edge.from))]
                if let key = edge.conditionKey { pairs.append(("condition_key", .string(key))) }
                if let type = edge.conditionType { pairs.append(("condition_type", .string(type))) }
                pairs.append(("routes", edge.routes.json))
                return .object(pairs)
            })),
        ])
    }

    var text: String { json.jsStringify }
}

nonisolated struct LayoutPosition: Equatable {
    var x: Double
    var y: Double
}

nonisolated enum LayoutJSON {
    /// parseLayoutJson: node id → stored canvas position.
    static func positions(_ text: String?) -> [String: LayoutPosition] {
        guard let text, let object = JSObject(JSONValue.parse(text)), let positions = object.object("positions") else { return [:] }
        var out: [String: LayoutPosition] = [:]
        for (id, value) in positions.pairs {
            guard let position = JSObject(value) else { continue }
            out[id] = LayoutPosition(x: position.number("x") ?? .nan, y: position.number("y") ?? .nan)
        }
        return out
    }
}

nonisolated extension AgentGraph {
    var edgesJSON: EdgesJSON { EdgesJSON.parse(edges) }

    func withEdges(_ next: EdgesJSON) -> AgentGraph {
        var graph = self
        graph.edges = next.text
        return graph
    }

    /// The step settings' parse of a node's config: an object, else `{}`.
    static func config(of node: GraphNode?) -> JSObject {
        guard let node else { return JSObject() }
        return JSObject(JSONValue.parse(node.config.isEmpty ? "{}" : node.config)) ?? JSObject()
    }

    func config(_ id: String) -> JSObject { Self.config(of: node(id)) }

    func settingConfig(_ id: String, _ config: String) -> AgentGraph {
        var graph = self
        graph.nodes = nodes.map { $0.nodeId == id ? GraphNode(nodeId: $0.nodeId, nodeType: $0.nodeType, name: $0.name, config: config) : $0 }
        return graph
    }

    /// Sets keys of a step's config; a nil value removes one.
    func patchingConfig(_ id: String, _ patch: [(String, JSONValue?)]) -> AgentGraph {
        guard node(id) != nil else { return self }
        return settingConfig(id, config(id).patched(patch).jsonText)
    }
}

/// The ordered route labels of a conditional edge (conditionRouteLabels).
nonisolated func conditionRouteLabels(_ edge: ConditionalEdge) -> [String] {
    switch edge.type {
    case "value", "rules": return edge.routes.keys
    case "tool_route": return ["builtin", "caller", "none"]
    case "approval": return ["approved", "changes", "not_approved"].filter { $0 != "changes" || edge.routes["changes"] != nil }
    default: return ["true", "false"]
    }
}

/// The next unused `new-<n>` id.
nonisolated func nextTempNodeId(_ existing: [String]) -> String {
    var highest = 0
    for id in existing where id.hasPrefix(tempNodeIdPrefix) {
        if let n = Int(id.dropFirst(tempNodeIdPrefix.count)), n > highest { highest = n }
    }
    return "\(tempNodeIdPrefix)\(highest + 1)"
}

// MARK: - Canonical form (serialization.ts graphToEditorState + editorStateToGraph)

nonisolated enum GraphCanonical {
    static let defaultMaxIterations = 25

    private struct StateEdge {
        let source: String
        let target: String
        /// nil for a plain edge, else the route label.
        let route: String?
    }

    /// The graph exactly as the Graph view serializes it, so a save from either view sends
    /// the same payload. Steps with no stored position get one from the layout.
    static func canonical(_ graph: AgentGraph) -> AgentGraph {
        let edgesJSON = graph.edgesJSON
        var conditionalByFrom: [String: ConditionalEdge] = [:]
        for edge in edgesJSON.conditionalEdges { conditionalByFrom[edge.from] = edge }

        var stateEdges: [StateEdge] = edgesJSON.edges.map { StateEdge(source: $0.from, target: $0.to, route: nil) }
        for edge in edgesJSON.conditionalEdges {
            for label in conditionRouteLabels(edge) {
                guard let target = edge.target(label), !target.isEmpty else { continue }
                stateEdges.append(StateEdge(source: edge.from, target: target, route: label))
            }
        }

        var plain: [PlainEdge] = []
        var conditional: [ConditionalEdge] = []
        for node in graph.nodes {
            let outgoing = stateEdges.filter { $0.source == node.nodeId }
            if let edge = conditionalByFrom[node.nodeId] {
                var routes = JSObject()
                for label in conditionRouteLabels(edge) {
                    routes[label] = .string(outgoing.first { $0.route == label }?.target ?? "")
                }
                conditional.append(ConditionalEdge(from: node.nodeId, conditionKey: edge.conditionKey, conditionType: edge.type == "bool" ? nil : edge.type, routes: routes))
            } else {
                plain.append(contentsOf: outgoing.map { PlainEdge(from: $0.source, to: $0.target) })
            }
        }

        let stored = LayoutJSON.positions(graph.layout)
        var positions: [String: LayoutPosition] = [:]
        let ids = graph.nodes.map(\.nodeId) + [endNodeId]
        for id in ids { positions[id] = stored[id] ?? LayoutPosition(x: 0, y: 0) }
        if !graph.nodes.allSatisfy({ stored[$0.nodeId] != nil }) {
            let laidOut = StepsAutoLayout.positions(ids: ids, edges: stateEdges.map { ($0.source, $0.target) })
            for id in ids where stored[id] == nil {
                if let placed = laidOut[id] { positions[id] = placed }
            }
        }
        var layout = JSObject()
        for id in ids {
            let position = positions[id] ?? LayoutPosition(x: 0, y: 0)
            layout[id] = .object([("x", .num(jsRound(position.x))), ("y", .num(jsRound(position.y)))])
        }

        var edgesOut = EdgesJSON()
        edgesOut.edges = plain
        edgesOut.conditionalEdges = conditional
        let edgesText = JSONValue.object([
            ("edges", .array(plain.map { .object([("from", .string($0.from)), ("to", .string($0.to))]) })),
            ("conditional_edges", .array(conditional.map { edge in
                var pairs: [(String, JSONValue)] = [("from", .string(edge.from))]
                if let key = edge.conditionKey { pairs.append(("condition_key", .string(key))) }
                pairs.append(("routes", edge.routes.json))
                if let type = edge.conditionType { pairs.append(("condition_type", .string(type))) }
                return .object(pairs)
            })),
        ]).jsStringify

        return AgentGraph(
            graphId: graph.graphId,
            name: graph.name,
            isDefault: graph.isDefault,
            entryPoint: graph.entryPoint,
            maxIterations: graph.maxIterations,
            inputName: (graph.inputName ?? "").isEmpty ? nil : graph.inputName,
            edges: edgesText,
            layout: JSONValue.object([("positions", layout.json)]).jsStringify,
            nodes: graph.nodes
        )
    }

    /// `Math.round`: halves go up.
    static func jsRound(_ value: Double) -> Double {
        guard value.isFinite else { return .nan }
        return (value + 0.5).rounded(.down)
    }
}

/// Positions for steps the Graph view hasn't placed: left to right by how far each is from the
/// start, stacked within a column. The web lays these out with dagre; this places them on the
/// same grid without its crossing minimization.
nonisolated enum StepsAutoLayout {
    static let nodeWidth: Double = 220
    static let nodeHeight: Double = 88
    static let endSize: Double = 64
    static let nodeGap: Double = 60
    static let rankGap: Double = 120

    static func positions(ids: [String], edges: [(String, String)]) -> [String: LayoutPosition] {
        let known = Set(ids)
        var adjacency: [String: [String]] = [:]
        for (from, to) in edges where known.contains(from) && known.contains(to) && from != to {
            adjacency[from, default: []].append(to)
        }
        // Back edges (a tool loop's way back) don't push a step right.
        var state: [String: Int] = [:]
        var forward: [String: [String]] = [:]
        func visit(_ id: String) {
            state[id] = 1
            for next in adjacency[id] ?? [] {
                if state[next] == 1 { continue }
                forward[id, default: []].append(next)
                if state[next] == nil { visit(next) }
            }
            state[id] = 2
        }
        for id in ids where state[id] == nil { visit(id) }
        var rank: [String: Int] = [:]
        var incoming: [String: Int] = [:]
        for (_, targets) in forward { for target in targets { incoming[target, default: 0] += 1 } }
        var queue = ids.filter { (incoming[$0] ?? 0) == 0 }
        for id in queue { rank[id] = 0 }
        var remaining = incoming
        while !queue.isEmpty {
            let id = queue.removeFirst()
            for next in forward[id] ?? [] {
                rank[next] = max(rank[next] ?? 0, (rank[id] ?? 0) + 1)
                remaining[next, default: 0] -= 1
                if remaining[next] == 0 { queue.append(next) }
            }
        }
        var columns: [Int: [String]] = [:]
        for id in ids { columns[rank[id] ?? 0, default: []].append(id) }
        var out: [String: LayoutPosition] = [:]
        var x = 0.0
        for column in columns.keys.sorted() {
            let members = columns[column] ?? []
            let widths = members.map { $0 == endNodeId ? endSize : nodeWidth }
            let heights = members.map { $0 == endNodeId ? endSize : nodeHeight }
            let columnWidth = widths.max() ?? nodeWidth
            let total = heights.reduce(0, +) + nodeGap * Double(max(0, members.count - 1))
            var y = -total / 2
            for (index, id) in members.enumerated() {
                let centerX = x + columnWidth / 2
                out[id] = LayoutPosition(x: centerX - widths[index] / 2, y: y)
                y += heights[index] + nodeGap
            }
            x += columnWidth + rankGap
        }
        return out
    }
}
