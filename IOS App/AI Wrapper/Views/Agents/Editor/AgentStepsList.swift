import SwiftUI

/// Where "Add a step" puts the new step: on the path, or inside a flow step.
enum StepPosition: Equatable {
    case path(InsertPosition)
    case flow(FlowPlace)
}

/// An agent as a list of steps, top to bottom (AgentSteps.tsx): Start, one card per step
/// (open it to edit), routes as lanes after the step that routes, and End. "Add a step" sits
/// between rows.
struct AgentStepsList: View {
    @ObservedObject var model: AgentEditorModel

    private var layout: StepsLayout { StepsModel.buildSteps(model.graph) }

    var body: some View {
        let layout = layout
        VStack(alignment: .leading, spacing: 0) {
            startRow
            AddStepConnector(model: model, position: .path(.start), key: "start")
            StepRows(model: model, rows: layout.rows, topLevel: true)
            if case .route? = layout.rows.last { StepConnectorLine() }
            endRow
            if !layout.unplaced.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    EditorLabel(L("agentEditor.steps.notConnected"), info: L("agentEditor.steps.notConnectedHint"))
                    ForEach(layout.unplaced, id: \.self) { id in
                        StepCard(model: model, id: id, topLevel: false)
                    }
                }
                .padding(.top, 20)
                .accessibilityIdentifier("agent-steps-unplaced")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps")
    }

    private var inputName: String {
        let name = model.graph.inputName ?? ""
        return name.isEmpty ? L("agentEditor.steps.question") : name
    }

    private var startRow: some View {
        FlowLayout(spacing: 8, lineSpacing: 6) {
            EndPill(text: L("agentEditor.steps.start"), filled: true)
            Text(L("agentEditor.steps.startText")).webText(14).foregroundStyle(AppTheme.textPrimary)
            if model.readOnly {
                VariableTagView(label: inputName, color: AppTheme.success)
            } else {
                NameField(value: inputName, color: AppTheme.success, maxLength: 40, accessibility: L("agentEditor.steps.inputName"), id: "agent-steps-start-name") { name in
                    let single = name.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                    guard single != inputName else { return }
                    var next = model.graph
                    next.inputName = single == L("agentEditor.steps.question") ? nil : single
                    model.change(next)
                }
            }
        }
        .padding(.vertical, 6)
    }

    private var endRow: some View {
        HStack(spacing: 8) {
            EndPill(text: L("agentEditor.steps.end"), filled: false)
            Text(L("agentEditor.steps.endText")).webText(14).foregroundStyle(AppTheme.textMuted)
        }
        .padding(.vertical, 6)
        .accessibilityIdentifier("agent-steps-end")
    }
}

/// START and END: the ends of the list.
struct EndPill: View {
    let text: String
    let filled: Bool

    var body: some View {
        Text(text)
            .webText(11, 700, lineHeight: 11)
            .kerning(0.5)
            .foregroundStyle(filled ? AppTheme.textInverse : AppTheme.textPrimary)
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(filled ? AppTheme.textPrimary : AppTheme.surfaceInset, in: Capsule())
            .overlay(Capsule().strokeBorder(AppTheme.textPrimary, lineWidth: filled ? 0 : 1.5))
    }
}

/// The line between two rows.
struct StepConnectorLine: View {
    var body: some View {
        Rectangle().fill(AppTheme.border).frame(width: 2, height: 16).padding(.leading, 18)
    }
}

/// Rows of steps and route blocks, with "Add a step" after each step that doesn't route.
struct StepRows: View {
    @ObservedObject var model: AgentEditorModel
    let rows: [StepRow]
    let topLevel: Bool

    var body: some View {
        ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
            switch row {
            case .route(let route):
                RouteBlock(model: model, row: route)
                if route.mergeId != nil, index + 1 < rows.count {
                    AddStepConnector(model: model, position: .path(.afterRoute(fromId: route.fromId)), key: "after-route-\(route.fromId)")
                }
            case .step(let id):
                StepCard(model: model, id: id, topLevel: topLevel)
                let routesNext: Bool = {
                    guard index + 1 < rows.count, case .route(let next) = rows[index + 1] else { return false }
                    return next.fromId == id
                }()
                if !routesNext {
                    AddStepConnector(model: model, position: .path(.after(id)), key: id)
                }
            }
        }
    }
}

/// The connector between rows, with "Add a step" and its menu of step types.
struct AddStepConnector: View {
    @ObservedObject var model: AgentEditorModel
    let position: StepPosition
    let key: String

    private var choices: [StepChoice] {
        if case .flow = position { return StepChoice.inner }
        return StepChoice.offered
    }

    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(AppTheme.border).frame(width: 2, height: 36).padding(.leading, 18)
            if !model.readOnly {
                Menu {
                    Section(L("agentEditor.addStep.steps")) {
                        ForEach(choices.filter { $0.group == .steps }) { choice in
                            Button { add(choice) } label: {
                                Text(choice.label)
                                Text(choice.description)
                            }
                        }
                    }
                    if choices.contains(where: { $0.group == .flow }) {
                        Section(L("agentEditor.addStep.flow")) {
                            ForEach(choices.filter { $0.group == .flow }) { choice in
                                Button { add(choice) } label: {
                                    Text(choice.label)
                                    Text(choice.description)
                                }
                            }
                        }
                    }
                } label: {
                    Text("+ \(L("agentEditor.addStep.button"))")
                        .webText(12.5, 500)
                        .foregroundStyle(AppTheme.textPrimary)
                        .padding(.horizontal, 11)
                        .frame(height: 28)
                        .overlay(Capsule().strokeBorder(AppTheme.border, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .accessibilityIdentifier("agent-steps-add-\(key)")
            }
        }
    }

    private func add(_ choice: StepChoice) {
        let graph = model.graph
        let names = graph.nodes.map(\.name)
        let name = StepChoice.uniqueStepName(choice.label, taken: names)
        switch position {
        case .path(let insert):
            if choice.nodeType == approvalNodeType {
                let made = ApprovalModel.insertApprovalStep(graph, name, insert)
                model.change(made.graph)
                model.openStep(made.node.nodeId)
            } else if choice.nodeType == RouteModel.nodeType {
                let made = RouteModel.insertRouteStep(graph, name, insert)
                model.change(made.graph)
                model.openStep(made.node.nodeId)
            } else if StepsModel.flowNodeTypes.contains(choice.nodeType) {
                let made = FlowModel.newFlow(graph, choice.nodeType, name, innerName: L("agentEditor.steps.innerStep"))
                model.change(StepsModel.insertStep(made.graph, made.flow, insert))
                model.openStep(made.flow.nodeId)
            } else {
                let node = StepsModel.newStep(graph, choice.nodeType, name, StepTypeInfo.defaultConfig(choice.nodeType))
                model.change(StepsModel.insertStep(graph, node, insert))
                model.openStep(node.nodeId)
            }
        case .flow(let place):
            guard choice.group == .steps, choice.nodeType != approvalNodeType else { return }
            var config = StepTypeInfo.defaultConfig(choice.nodeType)
            if StepTypeInfo.kind(choice.nodeType) == "llm" {
                var object = JSObject(JSONValue.parse(config)) ?? JSObject()
                object["output_key"] = .string(FlowModel.freshKey(graph, "result"))
                config = object.jsonText
            }
            let node = StepsModel.newStep(graph, choice.nodeType, name, config)
            let next = FlowModel.insertIntoFlow(graph, node, place)
            model.change(next)
            model.openStep(node.nodeId, in: next)
        }
    }
}

/// A route block's lane label: "If [Verdict] is approved", the Approval decisions, or a Route
/// step's rule.
struct RouteBlock: View {
    @ObservedObject var model: AgentEditorModel
    let row: RouteRow

    @State private var addingRoute = false
    @State private var newRouteName = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            ForEach(row.lanes, id: \.label) { lane in
                VStack(alignment: .leading, spacing: 0) {
                    laneLabel(lane.label)
                    if lane.jumpsTo == nil {
                        AddStepConnector(model: model, position: .path(.lane(fromId: row.fromId, label: lane.label)), key: "lane-\(row.fromId)-\(lane.label)")
                    }
                    StepRows(model: model, rows: lane.rows, topLevel: false)
                    Text(laneEnd(lane)).webText(12.5).foregroundStyle(AppTheme.textMuted).padding(.top, 4)
                }
                .padding(.leading, 12)
                .padding(.vertical, 8)
                .overlay(alignment: .leading) { Rectangle().fill(StepTypeInfo.color(RouteModel.nodeType).opacity(0.5)).frame(width: 2) }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("agent-steps-lane-\(row.fromId)-\(lane.label)")
            }
            if !model.readOnly, row.conditionType == "value" { addRouteFooter }
        }
        .padding(12)
        .background(AppTheme.surfaceInset.opacity(0.5), in: RoundedRectangle(cornerRadius: DSRadius.lg))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.lg).strokeBorder(AppTheme.border, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-route-\(row.fromId)")
    }

    private var tag: (String) -> (label: String, color: Color) { model.tagInfo }

    @ViewBuilder
    private var header: some View {
        switch row.conditionType {
        case "approval": Text(L("agentEditor.steps.approvalAfter")).webText(13, 600).foregroundStyle(AppTheme.textMuted)
        case "rules": Text(L("agentEditor.steps.routePaths")).webText(13, 600).foregroundStyle(AppTheme.textMuted)
        default: TaggedText(text: "\(L("agentEditor.steps.routeBy")) {\(row.conditionKey)}", tag: tag, size: 13)
        }
    }

    @ViewBuilder
    private func laneLabel(_ label: String) -> some View {
        switch row.conditionType {
        case "approval":
            let names = ["approved": L("agentEditor.steps.approvalApproved"), "changes": L("agentEditor.steps.approvalChanges"), "not_approved": L("agentEditor.steps.approvalNotApproved")]
            Text("\(L("agentEditor.steps.routeIf")) \(names[label] ?? label)\(label == "not_approved" ? " \(L("agentEditor.steps.approvalNotApprovedNote"))" : "")")
                .webText(13, 600).foregroundStyle(AppTheme.textPrimary)
        case "rules":
            Text(label == defaultRouteLabel ? L("agentEditor.route.otherwise") : "\(L("agentEditor.steps.routeIf")) \(model.routePathName(row.fromId, label))")
                .webText(13, 600).foregroundStyle(AppTheme.textPrimary)
        default:
            if label == defaultRouteLabel {
                Text(L("agentEditor.steps.defaultRoute")).webText(13, 600).foregroundStyle(AppTheme.textPrimary)
            } else {
                TaggedText(text: "\(L("agentEditor.steps.routeIf")) {\(row.conditionKey)} \(L("agentEditor.steps.routeIs")) \(label)", tag: tag, size: 13, color: AppTheme.textPrimary)
            }
        }
    }

    private func laneEnd(_ lane: RouteLane) -> String {
        if let jumpsTo = lane.jumpsTo {
            let name = model.graph.node(jumpsTo)?.name ?? jumpsTo
            return row.conditionType == "approval" && lane.label == "changes"
                ? L("agentEditor.steps.approvalBackTo", ["name": name])
                : L("agentEditor.steps.laneGoesTo", ["name": name])
        }
        return lane.endsRun ? L("agentEditor.steps.laneEnds") : L("agentEditor.steps.laneContinues")
    }

    @ViewBuilder
    private var addRouteFooter: some View {
        if addingRoute {
            HStack(spacing: 8) {
                TextField(L("agentEditor.steps.newRoutePlaceholder"), text: $newRouteName)
                    .webText(14)
                    .padding(.horizontal, 10)
                    .frame(height: 34)
                    .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
                    .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                    .onSubmit(addRoute)
                    .accessibilityIdentifier("agent-steps-new-route-\(row.fromId)")
                PillButton(label: L("agentEditor.steps.addRoute"), size: .sm, minWidth: nil, action: addRoute)
            }
        } else {
            EditorLink(text: "+ \(L("agentEditor.steps.addRoute"))", id: "agent-steps-add-route-\(row.fromId)") { addingRoute = true }
        }
    }

    private func addRoute() {
        model.change(StepsModel.addRoute(model.graph, row.fromId, newRouteName))
        addingRoute = false
        newRouteName = ""
    }
}

extension AgentEditorModel {
    /// What a tag shows for `key`: its name and its writer's color.
    var tagInfo: (String) -> (label: String, color: Color) {
        let known = knownValues
        let graph = graph
        return { key in
            let source = StepVariables.sourceOf(key, known)
            let writer = source == nil ? Self.writerOf(graph, String(key.split(separator: ".").first ?? "")) : nil
            let sourceType = source?.sourceType ?? writer?.nodeType ?? StepVariables.builtinSource
            return (StepVariables.variableLabel(key, known), StepTypeInfo.tagColor(sourceType))
        }
    }

    /// The step whose config writes `key`, for a value the check hasn't named yet.
    static func writerOf(_ graph: AgentGraph, _ key: String) -> GraphNode? {
        graph.nodes.first { node in
            let config = AgentGraph.config(of: node)
            return config.string("output_key") == key || config.string("saves") == key || OutputContract.outputFieldsOf(config).contains { $0.key == key }
        }
    }

    /// What a Route step can check: the check's values there; before the check has seen the
    /// step, what the step before it reads and writes.
    func routeValues(_ id: String) -> [ReadableKey] {
        if let values = readableKeys?[id] { return values }
        let before = graph.edgesJSON.edges.first { $0.to == id }?.from
        guard let before else {
            return graph.entryPoint == id ? knownValues.filter { $0.sourceType == StepVariables.builtinSource } : knownValues
        }
        let read = readableKeys?[before] ?? []
        return read + knownValues.filter { value in value.sourceStepId == before && !read.contains { $0.key == value.key } }
    }

    /// A Route step's path by its rule ("Verdict is approved"), or Otherwise.
    func routePathName(_ id: String, _ label: String) -> String {
        if label == defaultRouteLabel { return L("agentEditor.route.otherwise") }
        guard let path = RouteModel.pathsOf(graph.node(id)).first(where: { $0.id == label }) else { return label }
        return RouteSettingsView.ruleText(path, routeValues(id))
    }

    func stepName(_ id: String) -> String { graph.node(id)?.name ?? id }
}
