import Foundation

// Variables: the `{key}` and `{item.field}` placeholders in a step's templates, shown as tags
// (AgentStepsWidget/variables.ts). What a step may read, and how each value is named, comes
// from the server's agent check.

/// A value a step can read, as the agent check reports it.
nonisolated struct ReadableKey: Codable, Equatable, Hashable {
    var key: String
    var label: String
    /// The step that writes it; nil for the run's own values.
    var sourceStepId: String?
    /// That step's type, or "BUILTIN" for the run's own values.
    var sourceType: String
    /// An object's or list's fields, e.g. an item's vendor and model.
    var fields: [String]?
}

/// Step id → the values it can read.
typealias ReadableKeys = [String: [ReadableKey]]

nonisolated enum StepVariables {
    static let builtinSource = "BUILTIN"
    /// The run value that holds the person's message.
    static let inputKey = "original_query"

    /// Run values every template may read that the check doesn't list.
    static let unlistedRunValues = [
        "query", "context", "chunks_text", "web_context", "rewritten_query", "customer_id", "client",
        "data_type", "request_source", "query_intent", "needs_rewrite", "llm_provider", "llm_model",
        "request_system_prompt", "memories_block", "web_search_answer", "turn_id", "agent_depth",
        "error", "loop_pass", "item_index",
    ]

    /// Names a step's value can't take: the run's own values.
    static let reservedKeys = ["original_query", "current_date", "item", "generated_response", "memories", "loop_capped"] + unlistedRunValues

    enum Part: Equatable {
        case text(String)
        case variable(String)
    }

    private static let placeholder = try! NSRegularExpression(pattern: #"(?<!\{)\{([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)\}(?!\})"#)

    /// `{key}` and `{a.b}`, as the runtime fills them; `{{name}}` and section markers stay text.
    static func parseTemplate(_ text: String) -> [Part] {
        let ns = text as NSString
        var parts: [Part] = []
        var last = 0
        for match in placeholder.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            if match.range.location > last {
                parts.append(.text(ns.substring(with: NSRange(location: last, length: match.range.location - last))))
            }
            parts.append(.variable(ns.substring(with: match.range(at: 1))))
            last = match.range.location + match.range.length
        }
        if last < ns.length { parts.append(.text(ns.substring(from: last))) }
        return parts
    }

    static func serializeTemplate(_ parts: [Part]) -> String {
        parts.map {
            switch $0 {
            case .text(let text): return text
            case .variable(let key): return "{\(key)}"
            }
        }.joined()
    }

    static func humanize(_ key: String) -> String {
        let words = key.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
        guard let first = words.first else { return key }
        return first.uppercased() + words.dropFirst()
    }

    private static let nameFields = ["vendor", "name"]

    /// How "Use which part" names a field.
    static func partLabel(_ field: String) -> String {
        nameFields.contains(field) ? L("agentEditor.variables.name") : humanize(field)
    }

    /// Where a placeholder's value comes from; nil when the step can't read it.
    static func sourceOf(_ key: String, _ readable: [ReadableKey]) -> ReadableKey? {
        let head = String(key.split(separator: ".", omittingEmptySubsequences: false).first ?? "")
        return readable.first { $0.key == head }
    }

    /// The tag's name: the value's label, then the part ("Item › Model").
    static func variableLabel(_ key: String, _ known: [ReadableKey]) -> String {
        let pieces = key.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        let head = pieces.first ?? key
        let base = known.first { $0.key == head }?.label ?? humanize(head)
        let rest = Array(pieces.dropFirst())
        if rest.isEmpty { return base }
        if nameFields.contains(rest.joined(separator: ".")) { return base }
        return ([base] + rest.map(humanize)).joined(separator: " › ")
    }

    struct VariablePart: Equatable {
        let key: String
        let label: String
    }

    /// "Use which part": each field of the value, then Everything; none for a plain value.
    static func partsOf(_ key: String, _ known: [ReadableKey]) -> [VariablePart] {
        let head = String(key.split(separator: ".", omittingEmptySubsequences: false).first ?? "")
        let fields = known.first { $0.key == head }?.fields ?? []
        if fields.isEmpty { return [] }
        return fields.filter { !$0.contains(".") }.map { VariablePart(key: "\(head).\($0)", label: partLabel($0)) }
            + [VariablePart(key: head, label: L("agentEditor.variables.everything"))]
    }

    /// Puts `key` in place of the `index`th placeholder; nil removes it.
    static func replaceVariable(_ text: String, index: Int, key: String?) -> String {
        var seen = -1
        return serializeTemplate(parseTemplate(text).flatMap { part -> [Part] in
            guard case .variable = part else { return [part] }
            seen += 1
            if seen != index { return [part] }
            return key.map { [.variable($0)] } ?? []
        })
    }

    struct VariableGroup: Equatable {
        let sourceStepId: String?
        let sourceType: String
        var values: [ReadableKey]
    }

    /// Values grouped by the step that writes them, in the order the check lists them.
    static func groupBySource(_ values: [ReadableKey]) -> [VariableGroup] {
        var groups: [VariableGroup] = []
        for value in values {
            if let index = groups.firstIndex(where: { $0.sourceStepId == value.sourceStepId }) {
                groups[index].values.append(value)
            } else {
                groups.append(VariableGroup(sourceStepId: value.sourceStepId, sourceType: value.sourceType, values: [value]))
            }
        }
        return groups
    }

    /// Values other steps can read but this one can't: they come later in the flow.
    static func laterValues(_ stepId: String, _ readableKeys: ReadableKeys) -> [ReadableKey] {
        let own = Set((readableKeys[stepId] ?? []).map(\.key))
        var later: [ReadableKey] = []
        for (id, values) in readableKeys.sorted(by: { $0.key < $1.key }) where id != stepId {
            for value in values where !own.contains(value.key) && value.key != "item" && value.sourceStepId != stepId && !later.contains(where: { $0.key == value.key }) {
                later.append(value)
            }
        }
        return later
    }

    /// The check's values, with the person's message under the agent's own name.
    static func withInputName(_ keys: ReadableKeys?, _ inputName: String?) -> ReadableKeys? {
        guard let keys, let inputName, !inputName.isEmpty else { return keys }
        return keys.mapValues { values in values.map { $0.key == inputKey ? ReadableKey(key: $0.key, label: inputName, sourceStepId: $0.sourceStepId, sourceType: $0.sourceType, fields: $0.fields) : $0 } }
    }

    /// The run's labelled values, for a step the agent check hasn't seen yet.
    static func runValues(_ inputName: String) -> [ReadableKey] {
        [
            ReadableKey(key: inputKey, label: inputName, sourceType: builtinSource),
            ReadableKey(key: "current_date", label: L("agentEditor.variables.today"), sourceType: builtinSource),
        ]
    }
}
