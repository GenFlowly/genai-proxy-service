import SwiftUI

/// A template with its variables (TemplateField.tsx): the text keeps its `{key}`
/// placeholders exactly; under it, each placeholder as a tag (tap it to pick which part it
/// reads, or to remove it), and "+ Variable" adds one where the cursor is.
struct TemplateFieldView: View {
    @ObservedObject var model: AgentEditorModel
    let stepId: String
    let value: String
    var label: String?
    var placeholder = ""
    let testId: String
    let onChange: (String) -> Void

    @State private var text = ""
    @State private var selection: TextSelection?
    @State private var pickerOpen = false
    @State private var openTag: OpenTag?
    @FocusState private var focused: Bool

    struct OpenTag: Identifiable {
        let index: Int
        var key: String
        var id: String { "\(index)-\(key)" }
    }

    /// What this step can read; nil while the check hasn't seen it.
    private var readable: [ReadableKey]? { model.readableKeys?[stepId] }
    private var later: [ReadableKey] { model.readableKeys.map { StepVariables.laterValues(stepId, $0) } ?? [] }
    private var offered: [ReadableKey] {
        readable ?? StepVariables.runValues((model.graph.inputName ?? "").isEmpty ? L("agentEditor.steps.question") : model.graph.inputName!)
    }
    private var known: [ReadableKey] { offered + later }

    private func canRead(_ key: String) -> Bool {
        guard let readable else { return true }
        let head = String(key.split(separator: ".").first ?? "")
        return StepVariables.sourceOf(key, readable) != nil || StepVariables.unlistedRunValues.contains(head)
    }

    private func tagColor(_ key: String) -> Color {
        StepTypeInfo.tagColor(StepVariables.sourceOf(key, known)?.sourceType ?? StepVariables.builtinSource)
    }

    private func sourceName(_ source: ReadableKey?) -> String {
        guard let step = source?.sourceStepId else { return L("agentEditor.template.start") }
        return model.stepName(step)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if let label { EditorLabel(label) }
                Spacer(minLength: 8)
                EditorLink(text: L("agentEditor.template.addVariable"), id: "\(testId)-picker-toggle") { pickerOpen = true }
            }
            ZStack(alignment: .topLeading) {
                if text.isEmpty {
                    Text(placeholder).webText(14, lineHeight: 20).foregroundStyle(AppTheme.textMuted)
                        .padding(.horizontal, 13).padding(.vertical, 10).allowsHitTesting(false)
                }
                TextEditor(text: $text, selection: $selection)
                    .focused($focused)
                    .font(.system(size: 14))
                    .foregroundStyle(AppTheme.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .scrollContentBackground(.hidden)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .accessibilityLabel(label ?? placeholder)
                    .accessibilityIdentifier("\(testId)-editor")
            }
            .frame(minHeight: 88)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
            let keys = placeholders
            if !keys.isEmpty {
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(Array(keys.enumerated()), id: \.offset) { index, key in
                        Button { openTag = OpenTag(index: index, key: key) } label: {
                            VariableTagView(label: StepVariables.variableLabel(key, known), color: tagColor(key), error: !canRead(key))
                        }
                        .buttonStyle(WebPressStyle())
                        .accessibilityIdentifier("\(testId)-tag-\(index)")
                    }
                }
            }
            if readable == nil { EditorHint(text: L("agentEditor.template.saveToSee")) }
        }
        .onAppear { text = value }
        .onChange(of: value) { _, new in if new != text { text = new } }
        .onChange(of: text) { _, new in if new != value { onChange(new) } }
        .sheet(isPresented: $pickerOpen) { picker }
        .sheet(item: $openTag) { tag in tagSheet(tag) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
    }

    private var placeholders: [String] {
        StepVariables.parseTemplate(text).compactMap { if case .variable(let key) = $0 { return key }; return nil }
    }

    /// A value's tags: an item's parts one by one, anything else whole.
    private func choices(_ value: ReadableKey) -> [String] {
        if value.key == "item", let fields = value.fields, !fields.isEmpty {
            return fields.filter { !$0.contains(".") && $0 != "result" && $0 != "error" }.map { "item.\($0)" }
        }
        return [value.key]
    }

    private func insert(_ key: String) {
        let token = "{\(key)}"
        if case .selection(let range)? = selection?.indices, range.lowerBound >= text.startIndex, range.upperBound <= text.endIndex {
            text.replaceSubrange(range, with: token)
        } else {
            text += token
        }
        pickerOpen = false
    }

    private var picker: some View {
        NavigationStack {
            VariablePickerList(
                groups: StepVariables.groupBySource(offered),
                later: later,
                known: known,
                choices: choices,
                groupTitle: { group in group.sourceStepId.map(model.stepName) ?? L("agentEditor.template.start") },
                laterFrom: { sourceName($0) },
                testId: testId,
                onPick: insert
            )
            .navigationTitle(L("agentEditor.template.pickerTitle"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L("agentEditor.template.done")) { pickerOpen = false }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func tagSheet(_ tag: OpenTag) -> some View {
        let source = StepVariables.sourceOf(tag.key, known)
        let parts = StepVariables.partsOf(tag.key, known)
        return VStack(alignment: .leading, spacing: 14) {
            VariableTagView(label: StepVariables.variableLabel(tag.key, known), color: tagColor(tag.key), error: !canRead(tag.key))
            Text(!canRead(tag.key) ? L("agentEditor.template.notAvailableLong")
                 : source?.sourceStepId != nil ? L("agentEditor.template.comesFrom", ["step": sourceName(source)])
                 : L("agentEditor.template.comesFromRun"))
                .webText(13.5, lineHeight: 19).foregroundStyle(canRead(tag.key) ? AppTheme.textMuted : AppTheme.danger)
            if !parts.isEmpty {
                EditorLabel(L("agentEditor.template.useWhichPart"))
                ForEach(parts, id: \.key) { part in
                    WebRadio(isOn: part.key == tag.key, label: part.label) {
                        text = StepVariables.replaceVariable(text, index: tag.index, key: part.key)
                        openTag = OpenTag(index: tag.index, key: part.key)
                    }
                    .accessibilityIdentifier("\(testId)-part-\(part.key)")
                }
            }
            HStack {
                EditorLink(text: L("agentEditor.template.remove"), id: "\(testId)-tag-remove") {
                    text = StepVariables.replaceVariable(text, index: tag.index, key: nil)
                    openTag = nil
                }
                Spacer()
                EditorLink(text: L("agentEditor.template.done"), id: "\(testId)-tag-done") { openTag = nil }
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .presentationDetents([.height(parts.isEmpty ? 220 : 220 + CGFloat(parts.count) * 36)])
    }
}

/// "Choose a variable": the values this step can read, grouped by the step that writes them,
/// then the ones only later steps can read, greyed.
struct VariablePickerList: View {
    let groups: [StepVariables.VariableGroup]
    let later: [ReadableKey]
    let known: [ReadableKey]
    let choices: (ReadableKey) -> [String]
    let groupTitle: (StepVariables.VariableGroup) -> String
    let laterFrom: (ReadableKey) -> String
    let testId: String
    let onPick: (String) -> Void

    @State private var search = ""

    private func matches(_ key: String) -> Bool {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        return query.isEmpty || StepVariables.variableLabel(key, known).lowercased().contains(query)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                InputTextWithHint(placeholder: L("agentEditor.template.search"), text: $search)
                EditorHint(text: L("agentEditor.template.pickerNote"))
                Text(L("agentEditor.template.earlier")).webText(12, 700).foregroundStyle(AppTheme.textMuted)
                ForEach(groups, id: \.sourceStepId) { group in
                    let keys = group.values.flatMap(choices).filter(matches)
                    if !keys.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(groupTitle(group)).webText(13, 600).foregroundStyle(AppTheme.textPrimary)
                            FlowLayout(spacing: 6, lineSpacing: 6) {
                                ForEach(keys, id: \.self) { key in
                                    Button { onPick(key) } label: {
                                        VariableTagView(label: StepVariables.variableLabel(key, known), color: StepTypeInfo.tagColor(StepVariables.sourceOf(key, known)?.sourceType ?? StepVariables.builtinSource))
                                    }
                                    .buttonStyle(WebPressStyle())
                                    .accessibilityIdentifier("\(testId)-pick-\(key)")
                                }
                            }
                        }
                    }
                }
                let laterShown = later.filter { matches($0.key) }
                if !laterShown.isEmpty {
                    HStack(spacing: 5) {
                        Text(L("agentEditor.template.later")).webText(12, 700).foregroundStyle(AppTheme.textMuted)
                        InfoDot(text: L("agentEditor.template.laterNote"))
                    }
                    ForEach(laterShown, id: \.key) { value in
                        HStack(spacing: 8) {
                            VariableTagView(label: StepVariables.variableLabel(value.key, known), color: StepTypeInfo.tagColor(value.sourceType), disabled: true)
                            Text(L("agentEditor.template.laterFrom", ["step": laterFrom(value)])).webText(12.5).foregroundStyle(AppTheme.textMuted)
                        }
                    }
                }
                if !groups.contains(where: { $0.values.flatMap(choices).contains(where: matches) }) && laterShown.isEmpty {
                    EditorHint(text: L("agentEditor.template.noMatches"))
                }
            }
            .padding(16)
        }
        .background(AppTheme.background)
    }
}
