import SwiftUI

/// An LLM step opened in the Steps view.
struct LlmStepSettingsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    var body: some View {
        StepConfigFields(model: model, id: id, fields: StepTypeInfo.configFields(model.graph.node(id)?.nodeType ?? ""))
    }
}
