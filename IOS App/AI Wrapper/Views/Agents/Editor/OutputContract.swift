import Foundation

// "Response": an LLM step's output contract, the config's `output` list
// (AgentStepsWidget/outputContract.ts). Each field is {key, label, type, description?,
// choices?, fields?, ids?, audit?}; the runtime compiles the list to a JSON schema.

/// One field of the contract, kept as the object the config stores so its keys keep the order
/// the web editor writes them in.
nonisolated struct OutputField: Equatable {
    var raw: JSObject

    static let types = ["text", "number", "list", "choice"]

    init(raw: JSObject) { self.raw = raw }

    init(key: String, label: String, type: String) {
        raw = JSObject([("key", .string(key)), ("label", .string(label)), ("type", .string(type))])
    }

    var key: String {
        get { raw.string("key") ?? "" }
        set { raw["key"] = .string(newValue) }
    }
    var label: String {
        get { raw.string("label") ?? "" }
        set { raw["label"] = .string(newValue) }
    }
    var type: String { raw.string("type") ?? "text" }
    var description: String? {
        get { raw.string("description") }
        set { raw["description"] = newValue.map { .string($0) } }
    }
    var choices: [String]? {
        get { raw.strings("choices") }
        set { raw["choices"] = newValue.map { .strings($0) } }
    }
    var fields: [OutputField]? {
        get { raw["fields"]?.array.map { $0.compactMap { JSObject($0).map(OutputField.init(raw:)) } } }
        set { raw["fields"] = newValue.map { .array($0.map(\.raw.json)) } }
    }
    var ids: [String]? {
        get { raw.strings("ids") }
        set { raw["ids"] = newValue.map { .strings($0) } }
    }
    var audit: Bool {
        get { raw["audit"]?.boolean == true }
        set { raw["audit"] = newValue ? .bool(true) : nil }
    }
}

nonisolated enum OutputContract {
    struct SchemaError: Error, Equatable, LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private static func fieldSchema(_ field: OutputField) -> JSObject {
        var schema = JSObject([("title", .string(field.label))])
        switch field.type {
        case "choice":
            schema["type"] = .string("string")
            schema["enum"] = .strings(field.choices ?? [])
        case "list":
            schema["type"] = .string("array")
            if let inner = field.fields, !inner.isEmpty {
                schema["items"] = fieldsToSchema(inner).json
            } else {
                schema["items"] = .object([("type", .string("string"))])
            }
        default:
            schema["type"] = .string(field.type == "number" ? "number" : "string")
        }
        if let description = field.description, !description.isEmpty { schema["description"] = .string(description) }
        if let ids = field.ids, !ids.isEmpty { schema["x-ids"] = .strings(ids) }
        if field.audit { schema["x-audit"] = .bool(true) }
        return schema
    }

    /// The schema the runtime checks replies against, with labels as titles.
    static func fieldsToSchema(_ fields: [OutputField]) -> JSObject {
        var properties = JSObject()
        for field in fields { properties[field.key] = fieldSchema(field).json }
        return JSObject([
            ("type", .string("object")),
            ("properties", properties.json),
            ("required", .strings(fields.map(\.key))),
            ("additionalProperties", .bool(false)),
        ])
    }

    /// "claims_out" → "Claims out".
    static func labelFromKey(_ key: String) -> String {
        let words = key.replacingOccurrences(of: "[_-]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        guard let first = words.first else { return key }
        return first.uppercased() + words.dropFirst()
    }

    static func isValidKey(_ key: String) -> Bool {
        key.range(of: "^[A-Za-z_][A-Za-z0-9_]*$", options: .regularExpression) != nil
    }

    /// A key for `label` that the fields at its level don't use yet: "Answer" → "answer".
    static func keyFromLabel(_ label: String, taken: [String] = []) -> String {
        var base = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .replacingOccurrences(of: "[^a-z0-9]+", with: "_", options: .regularExpression)
            .replacingOccurrences(of: "^_+|_+$", with: "", options: .regularExpression)
        if base.isEmpty { base = "field" }
        if base.first?.isNumber == true { base = "_" + base }
        var key = base
        var n = 2
        while taken.contains(key) {
            key = "\(base)_\(n)"
            n += 1
        }
        return key
    }

    private static func runtimeOptions(_ schema: JSObject, into field: inout OutputField) {
        let ids = schema.strings("x-ids") ?? []
        if !ids.isEmpty { field.raw["ids"] = .strings(ids) }
        if schema["x-audit"]?.boolean == true { field.raw["audit"] = .bool(true) }
    }

    private static func schemaToField(_ key: String, _ value: JSONValue) throws -> OutputField {
        guard let schema = JSObject(value) else { throw SchemaError(message: "\"\(key)\" must be an object.") }
        guard isValidKey(key) else {
            throw SchemaError(message: "\"\(key)\" isn't a valid name: use letters, digits and _, not starting with a digit.")
        }
        let title = schema.string("title")?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let label = title.isEmpty ? labelFromKey(key) : title
        func base(_ type: String) -> OutputField {
            var field = OutputField(key: key, label: label, type: type)
            if let description = schema.string("description"), !description.isEmpty { field.raw["description"] = .string(description) }
            runtimeOptions(schema, into: &field)
            return field
        }
        if let options = schema["enum"]?.array {
            let choices = options.compactMap(\.string)
            if choices.isEmpty { throw SchemaError(message: "\"\(key)\" needs choices.") }
            var field = base("choice")
            field.raw["choices"] = .strings(choices)
            return field
        }
        let type = schema.string("type")
        if type == "string" { return base("text") }
        if type == "number" || type == "integer" { return base("number") }
        if type == "array" {
            let items = schema.object("items")
            if items == nil || items?.string("type") == "string" { return base("list") }
            var field = base("list")
            field.raw["fields"] = .array(try schemaToFields(items!.json).map(\.raw.json))
            return field
        }
        throw SchemaError(message: "\"\(key)\" has type \(schema["type"]?.jsStringify ?? "undefined"); use string, number, array, or an enum.")
    }

    /// The fields an object schema describes; throws with what's wrong.
    static func schemaToFields(_ value: JSONValue) throws -> [OutputField] {
        guard let schema = JSObject(value), schema.string("type") == "object" else {
            throw SchemaError(message: "The schema must be an object with \"type\": \"object\".")
        }
        guard let properties = schema.object("properties"), !properties.isEmpty else {
            throw SchemaError(message: "The schema needs at least one property.")
        }
        return try properties.pairs.map { try schemaToField($0.0, $0.1) }
    }

    /// The fields a step's config holds; [] when it has no contract.
    static func outputFieldsOf(_ config: JSObject) -> [OutputField] {
        read(config["output"])
    }

    private static func read(_ value: JSONValue?) -> [OutputField] {
        guard let items = value?.array else { return [] }
        return items.compactMap { item in
            guard let f = JSObject(item), let key = f.string("key") else { return nil }
            let rawType = f.string("type") ?? ""
            let type = OutputField.types.contains(rawType) ? rawType : "text"
            var field = OutputField(key: key, label: f.string("label") ?? labelFromKey(key), type: type)
            if let description = f.string("description"), !description.isEmpty { field.raw["description"] = .string(description) }
            if type == "choice", let choices = f.strings("choices") { field.raw["choices"] = .strings(choices) }
            if type == "list", let inner = f["fields"]?.array, !inner.isEmpty { field.raw["fields"] = .array(read(f["fields"]).map(\.raw.json)) }
            if type == "list", let ids = f.strings("ids"), !ids.isEmpty { field.raw["ids"] = .strings(ids) }
            if f["audit"]?.boolean == true { field.raw["audit"] = .bool(true) }
            return field
        }
    }

    enum Creativity: String, CaseIterable {
        case none, low, medium, high

        var value: Double {
            switch self {
            case .none: return 0
            case .low: return 0.2
            case .medium: return 0.7
            case .high: return 1
            }
        }

        var label: String { L("agentEditor.creativity.\(rawValue)") }
    }

    /// The preset a stored temperature matches; "custom" for any other number, "default" for none.
    static func creativityOf(_ temperature: JSONValue?) -> String {
        guard let value = temperature?.double, case .number = temperature else { return "default" }
        return Creativity.allCases.first { abs($0.value - value) < 1e-9 }?.rawValue ?? "custom"
    }
}
