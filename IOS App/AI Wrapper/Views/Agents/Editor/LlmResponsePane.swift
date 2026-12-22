import SwiftUI

/// "Response": the answering step's note, the name a step's reply is saved as, and the fields
/// the reply must have.
struct LlmResponsePane: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    /// With no fields, the step's reply goes under its output_key; the answering step's reply
    /// is the answer, which has no name to change.
    static func savedAs(_ graph: AgentGraph, _ id: String) -> String {
        let config = graph.config(id)
        guard !StepTools.isAnsweringStep(graph, id), OutputContract.outputFieldsOf(config).isEmpty,
              let key = config.string("output_key"), key != "generated_response" else { return "" }
        return key
    }

    var body: some View {
        let graph = model.graph
        let config = graph.config(id)
        let answering = StepTools.isAnsweringStep(graph, id)
        let fields = OutputContract.outputFieldsOf(config)
        let savedAs = Self.savedAs(graph, id)
        VStack(alignment: .leading, spacing: 12) {
            answersSwitch
            if answering && fields.isEmpty {
                EditorHint(text: L("agentEditor.llm.answerHasNoFields")).accessibilityIdentifier("agent-steps-llm-\(id)-answer-note")
            }
            if !savedAs.isEmpty {
                HStack(spacing: 8) {
                    EditorLabel(L("agentEditor.llm.savedAs"), info: L("agentEditor.llm.savedAsNote"))
                    NameField(
                        value: StepVariables.variableLabel(savedAs, model.readableKeys?[id] ?? []),
                        color: StepTypeInfo.color(graph.node(id)?.nodeType ?? ""),
                        accessibility: L("agentEditor.llm.savedAs"),
                        id: "agent-steps-llm-\(id)-saved-as"
                    ) { name in
                        let key = FlowModel.renamedKey(model.graph, savedAs, name)
                        guard key != savedAs else { return }
                        model.change(FlowModel.renameValue(model.graph, savedAs, name))
                        model.renamed(from: savedAs, to: key, label: StepVariables.variableLabel(key, []))
                    }
                }
            }
            OutputFieldsEditorView(
                fields: fields,
                taken: Array(FlowModel.keysInUse(graph)).filter { key in !fields.contains { $0.key == key } },
                testId: "agent-steps-llm-\(id)-output"
            ) { next, rename in setOutputFields(next, rename) }
        }
    }

    /// "Answers the person", on a top-level step: it's on and fixed on the step that answers.
    @ViewBuilder
    private var answersSwitch: some View {
        if AnsweringStep.canAnswer(model.graph, id) {
            let answering = StepTools.isAnsweringStep(model.graph, id)
            EditorSwitchRow(label: L("agentEditor.llm.answers"), info: L("agentEditor.llm.answersHint"), isOn: answering, disabled: answering, id: "agent-steps-llm-\(id)-answers") { on in
                guard on else { return }
                let made = AnsweringStep.make(model.graph, id)
                model.change(made.graph)
                for rename in made.renames {
                    model.renamed(from: rename.from, to: rename.to, label: StepVariables.variableLabel(rename.to, []))
                }
            }
        }
    }

    private func setOutputFields(_ fields: [OutputField], _ rename: OutputFieldsEditorView.Rename?) {
        let graph = model.graph
        var config = graph.config(id)
        config["output"] = fields.isEmpty ? nil : .array(fields.map(\.raw.json))
        var updated = graph.settingConfig(id, config.jsonText)
        if let rename, rename.from != rename.to {
            updated = FlowModel.renameKeyReferences(updated, rename.from, rename.to)
        }
        model.change(updated)
        if let rename { model.renamed(from: rename.from, to: rename.to, label: rename.label) }
    }
}

/// "Response": one row per field; lists hold fields, choices their values; JSON both ways
/// (OutputFieldsEditor.tsx).
struct OutputFieldsEditorView: View {
    /// A field renamed in place: the value it wrote as `from` is now `to`, shown as `label`.
    struct Rename: Equatable {
        let from: String
        let to: String
        let label: String
    }

    let fields: [OutputField]
    /// Names a field can't take: values the rest of the agent writes.
    var taken: [String] = []
    let testId: String
    let onChange: ([OutputField], Rename?) -> Void

    @State private var jsonOpen = false
    @State private var draft = ""
    @State private var jsonError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            OutputFieldRows(fields: fields, taken: taken, depth: 0, testId: "\(testId)-field", onChange: onChange)
            HStack {
                EditorLink(text: L("agentEditor.output.addField"), id: "\(testId)-field-add") { add() }
                Spacer()
                EditorLink(text: jsonOpen ? L("agentEditor.output.hideJson") : L("agentEditor.output.editAsJson"), muted: true, id: "\(testId)-json-toggle") { jsonOpen.toggle() }
            }
            if jsonOpen {
                WebFieldTextArea(text: Binding(get: { draft }, set: editJson), rows: min(18, max(6, draft.components(separatedBy: "\n").count)), mono: true, hasError: jsonError != nil)
                    .accessibilityIdentifier("\(testId)-json")
                if let jsonError {
                    Text(L("agentEditor.output.jsonInvalid", ["problem": jsonError])).webText(12.5).foregroundStyle(AppTheme.danger)
                        .accessibilityIdentifier("\(testId)-json-error")
                }
            }
        }
        .onAppear { draft = Self.schemaText(fields) }
        .onChange(of: fields) { _, next in
            // Rows edited: the JSON follows, unless it already says the same.
            if let parsed = try? (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : OutputContract.schemaToFields(JSONValue.parse(draft) ?? .null)),
               Self.sorted(parsed) == Self.sorted(next) { return }
            if jsonError != nil, (try? OutputContract.schemaToFields(JSONValue.parse(draft) ?? .null)) == nil { return }
            draft = Self.schemaText(next)
            jsonError = nil
        }
    }

    private static func sorted(_ fields: [OutputField]) -> String {
        func sortKeys(_ value: JSONValue) -> JSONValue {
            switch value {
            case .object(let pairs): return .object(pairs.sorted { $0.0 < $1.0 }.map { ($0.0, sortKeys($0.1)) })
            case .array(let items): return .array(items.map(sortKeys))
            default: return value
            }
        }
        return sortKeys(.array(fields.map(\.raw.json))).jsStringify
    }

    static func schemaText(_ fields: [OutputField]) -> String {
        fields.isEmpty ? "" : OutputContract.fieldsToSchema(fields).json.jsPretty()
    }

    private func add() {
        let keys = fields.map(\.key)
        let labels = fields.map(\.label)
        var label = L("agentEditor.output.newField")
        var n = 2
        while labels.contains(label) {
            label = "\(L("agentEditor.output.newField")) \(n)"
            n += 1
        }
        onChange(fields + [OutputField(key: OutputContract.keyFromLabel(label, taken: keys), label: label, type: "text")], nil)
    }

    private func editJson(_ text: String) {
        draft = text
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            jsonError = nil
            onChange([], nil)
            return
        }
        do {
            guard let value = JSONValue.parse(text) else { throw OutputContract.SchemaError(message: L("agentEditor.output.notJson")) }
            let next = try OutputContract.schemaToFields(value)
            jsonError = nil
            onChange(next, nil)
        } catch {
            jsonError = error.localizedDescription
        }
    }
}

/// The rows of one level: a field's name, type and description; a choice's values; a list's
/// item fields one level in.
struct OutputFieldRows: View {
    let fields: [OutputField]
    var taken: [String] = []
    let depth: Int
    let testId: String
    let onChange: ([OutputField], OutputFieldsEditorView.Rename?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(fields.enumerated()), id: \.offset) { index, field in
                OutputFieldRow(fields: fields, index: index, taken: taken, depth: depth, testId: "\(testId)-\(field.key)", onChange: onChange)
            }
        }
        .padding(.leading, depth > 0 ? 14 : 0)
        .overlay(alignment: .leading) {
            if depth > 0 { Rectangle().fill(AppTheme.border).frame(width: 2) }
        }
    }
}

struct OutputFieldRow: View {
    let fields: [OutputField]
    let index: Int
    let taken: [String]
    let depth: Int
    let testId: String
    let onChange: ([OutputField], OutputFieldsEditorView.Rename?) -> Void

    @State private var label = ""
    @State private var editing: (label: String, follows: Bool)?
    @FocusState private var focused: Bool

    private var field: OutputField { fields[index] }
    private var others: [String] { fields.enumerated().filter { $0.offset != index }.map(\.element.key) }

    private func update(_ next: OutputField) {
        var list = fields
        list[index] = next
        onChange(list, nil)
    }

    var body: some View {
        let field = field
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                TextField(L("agentEditor.output.name"), text: $label)
                    .webText(14, 600)
                    .foregroundStyle(depth > 0 ? AppTheme.textPrimary : AppTheme.primary)
                    .focused($focused)
                    .padding(.horizontal, 9).frame(height: 36)
                    .background(depth > 0 ? AppTheme.surface : AppTheme.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: DSRadius.md))
                    .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
                    .accessibilityLabel(L("agentEditor.output.name"))
                    .accessibilityIdentifier("\(testId)-label")
                InlineSelect(value: field.type, options: OutputField.types.map { .init(value: $0, label: L("agentEditor.output.type.\($0)")) }, id: "\(testId)-type") { setType($0) }
                Button {
                    var list = fields
                    list.remove(at: index)
                    onChange(list, nil)
                } label: {
                    WebIcon(name: "trash", size: 14, color: AppTheme.textMuted).frame(width: 32, height: 32)
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(L("agentEditor.output.remove", ["name": field.label]))
                .accessibilityIdentifier("\(testId)-remove")
            }
            TextField(L("agentEditor.output.descriptionPlaceholder"), text: Binding(get: { field.description ?? "" }, set: { text in
                var next = field
                next.description = text.isEmpty ? nil : text
                update(next)
            }))
            .webText(13.5)
            .padding(.horizontal, 9).frame(height: 34)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
            .accessibilityLabel(L("agentEditor.output.description"))
            .accessibilityIdentifier("\(testId)-description")
            if field.type == "choice" {
                HStack(spacing: 8) {
                    Text(L("agentEditor.output.choices")).webText(12.5, 600).foregroundStyle(AppTheme.textMuted)
                    ChoicesField(choices: field.choices ?? [], testId: "\(testId)-choices") { choices in
                        var next = field
                        next.choices = choices
                        update(next)
                    }
                }
            }
            if field.type == "list" {
                OutputFieldRows(fields: field.fields ?? [], depth: depth + 1, testId: testId) { inner, _ in
                    var next = field
                    let ids = Self.idsAfter(field, inner)
                    next.fields = inner.isEmpty ? nil : inner
                    next.ids = ids
                    update(next)
                }
                EditorLink(text: L("agentEditor.output.addField"), id: "\(testId)-add") {
                    let inner = field.fields ?? []
                    var label = L("agentEditor.output.newField")
                    var n = 2
                    while inner.map(\.label).contains(label) {
                        label = "\(L("agentEditor.output.newField")) \(n)"
                        n += 1
                    }
                    var next = field
                    next.fields = inner + [OutputField(key: OutputContract.keyFromLabel(label, taken: inner.map(\.key)), label: label, type: "text")]
                    update(next)
                }
                .padding(.leading, 14)
            }
        }
        .padding(10)
        .background(AppTheme.background, in: RoundedRectangle(cornerRadius: DSRadius.md))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.borderSubtle, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
        .onAppear { label = field.label }
        .onChange(of: field.label) { _, new in if !focused { label = new } }
        .onChange(of: focused) { _, isFocused in
            if isFocused {
                editing = (field.label, field.key == OutputContract.keyFromLabel(field.label, taken: others))
            } else {
                commitLabel()
            }
        }
        .onChange(of: label) { _, new in
            guard focused, new != field.label else { return }
            var next = field
            next.label = new
            if depth > 0, editing?.follows == true { next.key = OutputContract.keyFromLabel(new, taken: others) }
            update(next)
        }
    }

    /// A field's name is what later steps read: while it is typed only its label changes;
    /// leaving the field renames the value, so steps reading it follow.
    private func commitLabel() {
        guard let before = editing else { return }
        editing = nil
        let field = field
        if depth > 0 || field.label == before.label { return }
        if field.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            var restored = field
            restored.label = before.label
            label = before.label
            update(restored)
            return
        }
        let key = before.follows ? OutputContract.keyFromLabel(field.label, taken: taken + others) : field.key
        var list = fields
        var renamed = field
        renamed.key = key
        list[index] = renamed
        onChange(list, OutputFieldsEditorView.Rename(from: field.key, to: key, label: field.label))
    }

    private func setType(_ type: String) {
        let field = field
        var next = OutputField(key: field.key, label: field.label, type: type)
        if let description = field.description, !description.isEmpty { next.raw["description"] = .string(description) }
        if field.audit { next.raw["audit"] = .bool(true) }
        if type == "choice" { next.raw["choices"] = .strings(field.choices ?? []) }
        if type == "list", let inner = field.fields { next.fields = inner }
        if type == "list", let ids = field.ids { next.ids = ids }
        update(next)
    }

    /// A list's claim ids after its item fields changed: a renamed field's key follows it, a
    /// removed one drops out. None left removes `ids`.
    static func idsAfter(_ field: OutputField, _ inner: [OutputField]) -> [String]? {
        guard let ids = field.ids else { return nil }
        let before = field.fields ?? []
        var renamed: [String: String] = [:]
        if before.count == inner.count { for (b, a) in zip(before, inner) { renamed[b.key] = a.key } }
        let keys = Set(inner.map(\.key))
        let next = ids.map { renamed[$0] ?? $0 }.filter(keys.contains)
        return next.isEmpty ? nil : next
    }
}

/// A choice's values as typed: commas and spaces stay while the list is being written.
struct ChoicesField: View {
    let choices: [String]
    let testId: String
    let onChange: ([String]) -> Void

    @State private var draft = ""

    static func split(_ text: String) -> [String] {
        text.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    var body: some View {
        TextField(L("agentEditor.output.choicesPlaceholder"), text: $draft)
            .webText(13.5)
            .padding(.horizontal, 9).frame(height: 34)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
            .accessibilityLabel(L("agentEditor.output.choices"))
            .accessibilityIdentifier(testId)
            .onAppear { draft = choices.joined(separator: ", ") }
            .onChange(of: choices) { _, new in
                if Self.split(draft) != new { draft = new.joined(separator: ", ") }
            }
            .onChange(of: draft) { _, new in
                let next = Self.split(new)
                if next != choices { onChange(next) }
            }
    }
}
