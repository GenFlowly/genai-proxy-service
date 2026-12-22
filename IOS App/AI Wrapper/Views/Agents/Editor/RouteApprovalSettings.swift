import SwiftUI

/// An Approval step's settings.
struct ApprovalSettingsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    var body: some View { EmptyView() }
}

/// A Route step's settings.
struct RouteSettingsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    var body: some View { EmptyView() }

    /// "Verdict is approved", "Evidence is empty": a path's rule as the route block names its lane.
    static func ruleText(_ path: RoutePath, _ known: [ReadableKey]) -> String {
        let subject = path.key.isEmpty ? "…" : StepVariables.variableLabel(path.key, known)
        let op = L("agentEditor.route.op.\(path.op)")
        if RouteModel.valuelessOps.contains(path.op) { return "\(subject) \(op)" }
        let value = (path.value ?? "").trimmingCharacters(in: .whitespaces).isEmpty ? "…" : path.value ?? ""
        return "\(subject) \(op) \(value)"
    }
}

/// A flow step's steps and settings.
struct FlowStepBody: View {
    @ObservedObject var model: AgentEditorModel
    let node: GraphNode

    var body: some View { EmptyView() }
}
