import Foundation

/// Which step answers the person (AgentStepsWidget/answeringStep.ts).
nonisolated enum AnsweringStep {
    /// The value the answering step writes: the answer the person sees.
    static let answerKey = "generated_response"

    /// A step can be made the answering one where it runs on its own: not inside a flow step.
    static func canAnswer(_ graph: AgentGraph, _ id: String) -> Bool {
        graph.node(id) != nil && FlowModel.placeOf(graph, id) == nil
    }

    /// Tools the caller runs end the turn when the answer is being written, else go on.
    private static func withCallerRoute(_ graph: AgentGraph, _ id: String, answering: Bool) -> AgentGraph {
        var edges = graph.edgesJSON
        guard let index = edges.conditionalEdges.firstIndex(where: { $0.from == id && $0.conditionType == "tool_route" }) else { return graph }
        let none = edges.conditionalEdges[index].target("none") ?? ""
        let caller = answering ? endNodeId : (none.isEmpty ? endNodeId : none)
        if edges.conditionalEdges[index].target("caller") == caller { return graph }
        edges.conditionalEdges[index].setTarget("caller", caller)
        return graph.withEdges(edges)
    }

    /// Makes a top-level step the one that answers: it writes the answer, and the steps that
    /// read its value read the answer. A top-level step that answered in the same run keeps its
    /// response under a name of its own, after the step: the steps after it that read the answer
    /// read that name, and its tools move onto its own list. A step in another route lane keeps
    /// its answer: only one lane runs. `renames` lists the values renamed, in order.
    static func make(_ graph: AgentGraph, _ id: String) -> (graph: AgentGraph, renames: [(from: String, to: String)]) {
        guard let node = graph.node(id), canAnswer(graph, id), !StepTools.isAnsweringStep(graph, id) else { return (graph, []) }
        /// Whether `stepId` (or the flow step it sits in) runs after `other`.
        func runsAfter(_ stepId: String, _ other: String) -> Bool {
            ApprovalModel.stepsBefore(graph, FlowModel.flowsAround(graph, stepId).first ?? stepId).contains(other)
        }
        let previous = graph.nodes.filter { n in
            n.nodeId != id && FlowModel.placeOf(graph, n.nodeId) == nil && StepTools.isAnsweringStep(graph, n.nodeId)
                && (runsAfter(id, n.nodeId) || runsAfter(n.nodeId, id))
        }
        var next = graph
        var renames: [(from: String, to: String)] = []
        for p in previous {
            let loopTools: Bool = { if case .loop = StepTools.source(next, p.nodeId) { return true }; return false }()
            let tools = StepTools.names(next, p.nodeId)
            let asked = StepTools.askBeforeNames(next, p.nodeId)
            let key = FlowModel.freshKey(next, p.name)
            next = FlowModel.renameKeyReferences(next, answerKey, key) { runsAfter($0, p.nodeId) }
            var config = next.config(p.nodeId)
            config["output_key"] = .string(key)
            if loopTools {
                config["tools"] = .strings(tools)
                if !asked.isEmpty { config["ask_before"] = .strings(asked) }
            }
            next = withCallerRoute(next.settingConfig(p.nodeId, config.jsonText), p.nodeId, answering: false)
            renames.append((answerKey, key))
        }
        if let oldKey = AgentGraph.config(of: node).string("output_key"), !oldKey.isEmpty {
            next = FlowModel.renameKeyReferences(next, oldKey, answerKey)
            renames.append((oldKey, answerKey))
        }
        var config = next.config(id)
        config["output_key"] = .string(answerKey)
        next = next.settingConfig(id, config.jsonText)
        return (withCallerRoute(next, id, answering: true), renames)
    }
}

/// The account's own tools as the agent editor's Tools tab offers them (genai-react-app
/// utils/ownTools.ts): each active HTTP tool, named by its row, and each tool an active MCP
/// connector's manifest pins, named `<connector>_<tool>` under the connector's label.
nonisolated enum OwnTools {
    /// Runtime names are cut to this many characters, as the retrieval server cuts them.
    static let maxNameLength = 64

    /// An MCP tool's runtime name: `<connector>_<tool>`, every character of the tool's name that
    /// isn't a letter, digit or underscore made an underscore, lower case, at most 64 characters.
    static func mcpToolName(_ connector: String, _ tool: String) -> String {
        var cleaned = String(String.UnicodeScalarView(tool.unicodeScalars.map { scalar -> Unicode.Scalar in
            if scalar == "_" { return scalar }
            switch scalar.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
                 .decimalNumber, .letterNumber, .otherNumber:
                return scalar
            default:
                return "_"
            }
        }))
        while cleaned.hasPrefix("_") { cleaned.removeFirst() }
        while cleaned.hasSuffix("_") { cleaned.removeLast() }
        let name = "\(connector.trimmingCharacters(in: .whitespacesAndNewlines))_\(cleaned)".lowercased()
        return name.prefixUTF16(maxNameLength)
    }

    /// The tools an MCP connector's approved manifest pins: `[{name, description, inputSchema}]`.
    static func manifest(_ discoveredTools: String?) -> [(name: String, description: String?)] {
        guard let list = JSONValue.parse((discoveredTools ?? "").isEmpty ? "[]" : discoveredTools!)?.array else { return [] }
        return list.compactMap { entry in
            let object = JSObject(entry)
            let name = object?.string("name")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !name.isEmpty else { return nil }
            return (name, object?.string("description")?.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }

    @MainActor
    static func options(_ tools: [CustomerTool], _ connectors: [Connector]) -> [OwnToolOption] {
        let builtIn = Set(StepTools.builtInNames)
        var options: [OwnToolOption] = []
        func add(_ option: OwnToolOption) {
            if builtIn.contains(option.name) || options.contains(where: { $0.name == option.name }) { return }
            options.append(option)
        }
        for tool in tools where tool.status.rawValue == "active" {
            if tool.provider == "mcp" {
                let connector = connectors.first { $0.kind == "mcp" && $0.id == tool.name }?.label
                let group = (connector ?? "").isEmpty ? tool.name : connector!
                for entry in manifest(tool.discoveredTools) {
                    add(OwnToolOption(
                        name: mcpToolName(tool.name, entry.name), label: entry.name,
                        description: (entry.description ?? "").isEmpty ? nil : entry.description,
                        source: .init(kind: "mcp", name: group)
                    ))
                }
            } else if tool.provider == "http" {
                let spec = tool.origin == "openapi" ? connectors.first { $0.kind == "openapi" && $0.ref == tool.originRef } : nil
                add(OwnToolOption(
                    name: tool.name, label: tool.name,
                    description: tool.description.isEmpty ? nil : tool.description,
                    source: .init(kind: "http", name: spec?.label ?? tool.name)
                ))
            }
        }
        return options
    }
}

nonisolated extension String {
    /// `String.prototype.slice(0, n)`: the first n UTF-16 code units.
    func prefixUTF16(_ count: Int) -> String {
        let units = Array(utf16.prefix(count))
        return String(decoding: units, as: UTF16.self)
    }
}
