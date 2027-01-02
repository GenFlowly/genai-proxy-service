import SwiftUI

/// One step: its type's color, its name and a one-line summary; open it to edit its settings.
/// Move up, Move down and Remove sit in its ⋯ menu.
struct StepCard: View {
    @ObservedObject var model: AgentEditorModel
    let id: String
    let topLevel: Bool

    @State private var confirmingRemove = false

    var body: some View {
        if let node = model.graph.node(id) {
            card(node)
        }
    }

    private func card(_ node: GraphNode) -> some View {
        let known = StepTypeInfo.isKnown(node.nodeType)
        let locked = StepTypeInfo.desktopOnly(node.nodeType)
        let open = model.isOpen(id) && !model.readOnly && !locked
        let color = StepTypeInfo.color(node.nodeType)
        let issues = model.issues.filter { $0.nodeId == id }
        return VStack(alignment: .leading, spacing: 0) {
            header(node, open: open, locked: locked, color: color)
            if locked {
                Text(L("agentEditor.steps.desktopOnlyNote"))
                    .webText(13).foregroundStyle(AppTheme.textMuted)
                    .padding(.horizontal, 14).padding(.bottom, 12)
                    .accessibilityIdentifier("agent-steps-desktop-only-\(id)")
            }
            if let note = model.modelNote(node) {
                Text(note)
                    .webText(13, lineHeight: 18).foregroundStyle(AppTheme.danger)
                    .padding(.horizontal, 14).padding(.bottom, 10)
                    .accessibilityIdentifier("agent-steps-note-\(id)")
            }
            ForEach(issues, id: \.self) { issue in
                Text(issue.message)
                    .webText(13, lineHeight: 18).foregroundStyle(AppTheme.danger)
                    .padding(.horizontal, 14).padding(.bottom, 10)
                    .accessibilityIdentifier("agent-steps-issue-\(id)")
            }
            if StepsModel.flowNodeTypes.contains(node.nodeType), open || model.readOnly {
                FlowStepBody(model: model, node: node)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 12)
            }
            if open {
                Rectangle().fill(AppTheme.borderSubtle).frame(height: 1)
                settings(node, known: known)
                    .padding(14)
            }
        }
        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.lg))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: DSRadius.lg, bottomLeadingRadius: DSRadius.lg)
                .fill(known ? color : AppTheme.danger).frame(width: 3)
        }
        .overlay(RoundedRectangle(cornerRadius: DSRadius.lg).strokeBorder(known ? AppTheme.border : AppTheme.danger.opacity(0.6), lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-step-\(id)")
    }

    private func header(_ node: GraphNode, open: Bool, locked: Bool, color: Color) -> some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                if open {
                    StepNameField(name: node.name, id: id) { name in
                        model.change(StepsModel.renameStep(model.graph, id, name))
                    }
                } else {
                    Text(node.name).webText(15, 600).foregroundStyle(AppTheme.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                TaggedText(text: StepSummary.summary(model.graph, node, nameOf: model.stepName), tag: model.tagInfo, size: 12.5)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("agent-steps-summary-\(id)")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { if !model.readOnly && !locked { model.toggleStep(id) } }
            if !model.readOnly { actionsMenu(node) }
            if !model.readOnly && !locked {
                Button { model.toggleStep(id) } label: {
                    WebIcon(name: "alt-arrow-right", size: 14, color: AppTheme.textMuted)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(L(open ? "agentEditor.steps.collapse" : "agentEditor.steps.expand", ["name": node.name]))
                .accessibilityIdentifier("agent-steps-toggle-\(id)")
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 10)
        .confirmationDialog(L("agentEditor.steps.remove", ["name": node.name]), isPresented: $confirmingRemove, titleVisibility: .visible) {
            Button(L("agentEditor.steps.removeConfirm"), role: .destructive) {
                model.closeStep(id)
                model.change(FlowModel.removeAnyStep(model.graph, id))
            }
        }
    }

    private func actionsMenu(_ node: GraphNode) -> some View {
        let movable = topLevel || FlowModel.placeOf(model.graph, id) != nil
        return Menu {
            if movable {
                Button {
                    model.change(FlowModel.moveAnyStep(model.graph, id, up: true))
                } label: { Label(L("agentEditor.steps.moveUp"), systemImage: "arrow.up") }
                    .disabled(!FlowModel.canMoveAnyStep(model.graph, id, up: true))
                Button {
                    model.change(FlowModel.moveAnyStep(model.graph, id, up: false))
                } label: { Label(L("agentEditor.steps.moveDown"), systemImage: "arrow.down") }
                    .disabled(!FlowModel.canMoveAnyStep(model.graph, id, up: false))
            }
            Button(role: .destructive) { confirmingRemove = true } label: {
                Label(L("agentEditor.steps.remove", ["name": node.name]), systemImage: "trash")
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(AppTheme.textMuted)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(L("agentEditor.steps.actions", ["name": node.name]))
        .accessibilityIdentifier("agent-steps-actions-\(id)")
    }

    @ViewBuilder
    private func settings(_ node: GraphNode, known: Bool) -> some View {
        switch StepTypeInfo.kind(node.nodeType) {
        case "approval": ApprovalSettingsView(model: model, id: id)
        case "route": RouteSettingsView(model: model, id: id)
        case "llm": LlmStepSettingsView(model: model, id: id)
        case "flow": EmptyView()
        case nil: RawConfigEditor(model: model, id: id)
        default: StepConfigFields(model: model, id: id, fields: StepTypeInfo.configFields(node.nodeType))
        }
    }
}

/// The open step's name, renamed in place: Return or leaving keeps it; blank puts it back.
struct StepNameField: View {
    let name: String
    let id: String
    let onRename: (String) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField("", text: $text)
            .webText(15, 600)
            .foregroundStyle(AppTheme.textPrimary)
            .submitLabel(.done)
            .focused($focused)
            .padding(.horizontal, 8)
            .frame(height: 32)
            .background(AppTheme.background, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
            .accessibilityLabel(L("agentEditor.steps.rename", ["name": name]))
            .accessibilityIdentifier("agent-steps-name-\(id)")
            .onAppear { text = name }
            .onChange(of: name) { _, new in if !focused { text = new } }
            .onChange(of: focused) { _, isFocused in if !isFocused { commit() } }
            .onSubmit { focused = false }
    }

    private func commit() {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { text = name } else if trimmed != name { onRename(trimmed) }
    }
}

/// A step type the editor doesn't know: its config as JSON, applied when it parses.
struct RawConfigEditor: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    @State private var text = ""
    @State private var invalid = false

    var body: some View {
        EditorField(label: L("agentEditor.raw.label"), hint: invalid ? L("agentEditor.raw.invalid") : L("agentEditor.raw.hint")) {
            WebFieldTextArea(text: $text, rows: 8, mono: true, hasError: invalid)
                .accessibilityIdentifier("agent-steps-raw-\(id)")
        }
        .onAppear { text = AgentConfigJSON.pretty(model.graph.node(id)?.config ?? "{}") }
        .onChange(of: text) { _, new in
            guard let value = JSONValue.parse(new), case .object = value else {
                invalid = true
                return
            }
            invalid = false
            let compact = value.jsNormalized.jsStringify
            if compact != model.graph.node(id)?.config { model.change(model.graph.settingConfig(id, compact)) }
        }
    }
}

/// A step's own fields (Memory's counts, an LLM step's max output tokens), as numbers typed in.
struct StepConfigFields: View {
    @ObservedObject var model: AgentEditorModel
    let id: String
    let fields: [StepConfigField]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(fields, id: \.key) { field in
                EditorField(label: field.label, info: field.hint) {
                    EditorNumberField(
                        value: model.graph.config(id).number(field.key),
                        placeholder: field.placeholder,
                        min: field.min ?? -.infinity,
                        max: field.max ?? .infinity,
                        integer: field.integer,
                        id: "agent-steps-field-\(field.key)-\(id)",
                        accessibility: field.label
                    ) { value in
                        model.change(model.graph.patchingConfig(id, [(field.key, value.map { .num($0) })]))
                    }
                }
            }
        }
    }
}
