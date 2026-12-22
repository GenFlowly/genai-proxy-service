import SwiftUI

/// An Approval step's settings (ApprovalSettings.tsx): what it shows, what it asks, where Ask
/// for changes goes, and how many rounds.
struct ApprovalSettingsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    var body: some View {
        let graph = model.graph
        let value = ApprovalModel.approvalOf(graph.node(id))
        let showChoices = ApprovalModel.choices(graph, id, show: "").show
        let sendBackChoices = ApprovalModel.choices(graph, id, show: value.show).sendBack
        VStack(alignment: .leading, spacing: 14) {
            EditorField(label: L("agentEditor.approval.show"), hint: showChoices.isEmpty ? L("agentEditor.approval.noShow") : L("agentEditor.approval.showHint")) {
                PhoneFieldSelect(
                    value: value.show,
                    placeholder: L("agentEditor.approval.pickShow"),
                    options: (value.show.isEmpty || showChoices.contains { $0.nodeId == value.show } ? [] : [.init(value: value.show, label: value.show)])
                        + showChoices.map { .init(value: $0.nodeId, label: $0.name) }
                ) { show in pickShow(value, show) }
                .accessibilityIdentifier("agent-steps-approval-\(id)-show")
            }
            TemplateFieldView(
                model: model, stepId: id, value: value.question,
                label: L("agentEditor.approval.question"), placeholder: ApprovalModel.defaultQuestion,
                testId: "agent-steps-approval-question-\(id)"
            ) { text in
                var next = ApprovalModel.approvalOf(model.graph.node(id))
                next.question = text
                model.change(ApprovalModel.setApproval(model.graph, id, next))
            }
            EditorField(label: L("agentEditor.approval.sendBack"), hint: value.sendBack.isEmpty ? L("agentEditor.approval.nowhereHint") : L("agentEditor.approval.sendBackHint", ["name": sendBackChoices.first { $0.nodeId == value.sendBack }?.name ?? value.sendBack])) {
                PhoneFieldSelect(
                    value: value.sendBack,
                    options: [.init(value: "", label: L("agentEditor.approval.nowhere"))]
                        + (value.sendBack.isEmpty || sendBackChoices.contains { $0.nodeId == value.sendBack } ? [] : [.init(value: value.sendBack, label: value.sendBack)])
                        + sendBackChoices.map { .init(value: $0.nodeId, label: $0.name) }
                ) { sendBack in
                    var next = value
                    next.sendBack = sendBack
                    model.change(ApprovalModel.setApproval(model.graph, id, next))
                }
                .accessibilityIdentifier("agent-steps-approval-\(id)-send-back")
            }
            EditorField(label: L("agentEditor.approval.rounds")) {
                PhoneFieldSelect(value: String(value.rounds), options: (1...ApprovalModel.maxRounds).map { .init(value: String($0), label: String($0)) }) { rounds in
                    var next = value
                    next.rounds = Int(rounds) ?? ApprovalModel.defaultRounds
                    model.change(ApprovalModel.setApproval(model.graph, id, next))
                }
                .disabled(value.sendBack.isEmpty)
                .opacity(value.sendBack.isEmpty ? 0.6 : 1)
                .accessibilityIdentifier("agent-steps-approval-\(id)-rounds")
            }
            FlowLayout(spacing: 6, lineSpacing: 6) {
                Text(L("agentEditor.approval.saves")).webText(13, 600).foregroundStyle(AppTheme.textMuted)
                ForEach(["approved", "approval"], id: \.self) { key in
                    VariableTagView(label: StepVariables.variableLabel(key, model.knownValues), color: StepTypeInfo.color(approvalNodeType))
                }
            }
        }
    }

    private func pickShow(_ value: ApprovalSettingsValue, _ show: String) {
        let next = ApprovalModel.choices(model.graph, id, show: show).sendBack
        var updated = value
        updated.show = show
        updated.sendBack = next.contains { $0.nodeId == value.sendBack } ? value.sendBack : (next.first { $0.nodeId == show }?.nodeId ?? "")
        model.change(ApprovalModel.setApproval(model.graph, id, updated))
    }
}

/// A Route step's settings (RouteSettings.tsx): the values it can check, and its paths' rules
/// in the order they are checked.
struct RouteSettingsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    /// "Verdict is approved", "Evidence is empty": a path's rule as the route block names its lane.
    static func ruleText(_ path: RoutePath, _ known: [ReadableKey]) -> String {
        let subject = path.key.isEmpty ? "…" : StepVariables.variableLabel(path.key, known)
        let op = L("agentEditor.route.op.\(path.op)")
        if RouteModel.valuelessOps.contains(path.op) { return "\(subject) \(op)" }
        let value = (path.value ?? "").trimmingCharacters(in: .whitespaces).isEmpty ? "…" : path.value ?? ""
        return "\(subject) \(op) \(value)"
    }

    /// The values a rule can read: each readable value, and each of its fields.
    static func choices(_ known: [ReadableKey]) -> [(key: String, label: String)] {
        known.flatMap { value in
            [(value.key, value.label)] + (value.fields ?? []).filter { !$0.contains(".") }.map { ("\(value.key).\($0)", StepVariables.variableLabel("\(value.key).\($0)", known)) }
        }
    }

    var body: some View {
        let values = model.routeValues(id)
        let paths = RouteModel.pathsOf(model.graph.node(id))
        let choices = Self.choices(values)
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                EditorLabel(L("agentEditor.route.checks"), info: L("agentEditor.route.checksNote"))
                if values.isEmpty {
                    EditorHint(text: L("agentEditor.route.noValues"))
                } else {
                    FlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(values, id: \.key) { value in
                            VariableTagView(label: value.label, color: StepTypeInfo.tagColor(value.sourceType))
                        }
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("agent-steps-route-settings-\(id)-values")
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                EditorLabel(L("agentEditor.route.paths"), info: L("agentEditor.route.pathsNote"))
                ForEach(Array(paths.enumerated()), id: \.element.id) { index, path in
                    pathRow(index, path, paths: paths, values: values, choices: choices)
                }
                HStack(spacing: 8) {
                    Text(" ").frame(width: 22)
                    Text(L("agentEditor.route.otherwise")).webText(14, 600).foregroundStyle(AppTheme.textPrimary)
                    InfoDot(text: L("agentEditor.route.otherwiseNote"))
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("agent-steps-route-settings-\(id)-otherwise")
                EditorLink(text: L("agentEditor.route.addPath"), id: "agent-steps-route-settings-\(id)-add-path") {
                    set(paths + [RoutePath(id: RouteModel.freshPathId(paths), key: paths.last?.key ?? "", op: "is", value: "")])
                }
            }
        }
    }

    private func pathRow(_ index: Int, _ path: RoutePath, paths: [RoutePath], values: [ReadableKey], choices: [(key: String, label: String)]) -> some View {
        let rowId = "agent-steps-route-settings-\(id)-path-\(path.id)"
        let listed = choices.contains { $0.key == path.key }
        var keyOptions: [InputSelectWithHint.Option] = []
        if !listed && !path.key.isEmpty { keyOptions.append(.init(value: path.key, label: StepVariables.variableLabel(path.key, values))) }
        keyOptions += choices.map { .init(value: $0.key, label: $0.label) }
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("\(index + 1)").webText(12, 700).foregroundStyle(AppTheme.textMuted)
                    .frame(width: 22, height: 22).background(AppTheme.surfaceInset, in: Circle())
                Text(L("agentEditor.steps.routeIf")).webText(13, 600).foregroundStyle(AppTheme.textMuted)
                InlineSelect(value: path.key, placeholder: L("agentEditor.route.pickValue"), options: keyOptions, id: "\(rowId)-key") { key in
                    update(paths, index) { $0.key = key }
                }
                Spacer(minLength: 0)
                Button { move(paths, index, -1) } label: { Image(systemName: "arrow.up").frame(width: 28, height: 28) }
                    .disabled(index == 0).accessibilityLabel(L("agentEditor.route.moveUp")).accessibilityIdentifier("\(rowId)-up")
                Button { move(paths, index, 1) } label: { Image(systemName: "arrow.down").frame(width: 28, height: 28) }
                    .disabled(index == paths.count - 1).accessibilityLabel(L("agentEditor.route.moveDown")).accessibilityIdentifier("\(rowId)-down")
                Button { set(paths.enumerated().filter { $0.offset != index }.map(\.element)) } label: { WebIcon(name: "trash", size: 14, color: AppTheme.textMuted).frame(width: 28, height: 28) }
                    .disabled(paths.count == 1).opacity(paths.count == 1 ? 0.4 : 1)
                    .accessibilityLabel(L("agentEditor.route.removePath")).accessibilityIdentifier("\(rowId)-remove")
            }
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(AppTheme.textMuted)
            HStack(spacing: 8) {
                InlineSelect(value: path.op, options: RouteModel.ops.map { .init(value: $0, label: L("agentEditor.route.op.\($0)")) }, id: "\(rowId)-op") { op in
                    update(paths, index) { $0.op = op }
                }
                if !RouteModel.valuelessOps.contains(path.op) {
                    TextField(L("agentEditor.route.compareWith"), text: Binding(get: { path.value ?? "" }, set: { text in update(paths, index) { $0.value = text } }))
                        .webText(14).padding(.horizontal, 10).frame(height: 32)
                        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
                        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                        .accessibilityLabel(L("agentEditor.route.compareWith"))
                        .accessibilityIdentifier("\(rowId)-value")
                }
            }
            .padding(.leading, 30)
        }
        .padding(10)
        .background(AppTheme.background, in: RoundedRectangle(cornerRadius: DSRadius.md))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(rowId)
    }

    private func set(_ paths: [RoutePath]) {
        model.change(RouteModel.setRoutePaths(model.graph, id, paths))
    }

    private func update(_ paths: [RoutePath], _ index: Int, _ edit: (inout RoutePath) -> Void) {
        var next = paths
        edit(&next[index])
        if RouteModel.valuelessOps.contains(next[index].op) {
            next[index].value = nil
        } else if next[index].value == nil {
            next[index].value = ""
        }
        set(next)
    }

    private func move(_ paths: [RoutePath], _ index: Int, _ by: Int) {
        var next = paths
        next.swapAt(index, index + by)
        set(next)
    }
}
