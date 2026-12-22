import SwiftUI

/// "Tools it may call": every built-in tool with its switch, "Ask before using" under one that
/// is on, the web search budget, the similarity threshold, and the helpers.
struct LlmToolsPane: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    private var graph: AgentGraph { model.graph }

    /// The tools that are on, as the tab's count and the digest count them.
    static func onCount(_ model: AgentEditorModel, _ id: String) -> Int {
        let graph = model.graph
        let names = StepTools.names(graph, id)
        return usable(graph, id, names).filter { StepTools.isOn(names, $0) }.count
    }

    static func toolsOnNames(_ model: AgentEditorModel, _ id: String, _ names: [String]) -> [String] {
        StepTools.all.filter { StepTools.isOn(names, $0) }.map(\.name)
    }

    /// Every step lists every tool; one it can't turn on stays on the list, greyed, and one
    /// already on stays switchable so it can be turned off.
    static func usable(_ graph: AgentGraph, _ id: String, _ names: [String]) -> [StepTool] {
        StepTools.all.filter { StepTools.unavailable(graph, id, $0) == nil || StepTools.isOn(names, $0) }
    }

    var body: some View {
        let graph = graph
        let names = StepTools.names(graph, id)
        let asked = StepTools.askBeforeNames(graph, id)
        let answering = StepTools.isAnsweringStep(graph, id)
        let source = StepTools.source(graph, id)
        let blocked: String? = {
            if case .blocked(let reason) = source {
                return reason == .routes ? L("agentEditor.llm.toolsBlockedRoutes") : L("agentEditor.llm.toolsBlockedParallel")
            }
            return nil
        }()
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                EditorLabel(answering ? L("agentEditor.llm.toolsTitle") : L("agentEditor.llm.stepToolsTitle"))
                Spacer()
                if blocked == nil {
                    Text(L("agentEditor.llm.toolsCount", ["on": Self.onCount(model, id), "total": Self.usable(graph, id, names).count]))
                        .webText(12.5).foregroundStyle(AppTheme.textMuted)
                        .accessibilityIdentifier("agent-steps-llm-\(id)-tools-count")
                }
            }
            if blocked == nil && !answering { EditorHint(text: L("agentEditor.llm.stepToolsNote")) }
            if let blocked { EditorHint(text: blocked).accessibilityIdentifier("agent-steps-llm-\(id)-tools-blocked") }
            VStack(spacing: 0) {
                ForEach(StepTools.all) { tool in
                    toolRow(tool, names: names, asked: asked)
                    if tool.id != StepTools.all.last?.id { Rectangle().fill(AppTheme.borderSubtle).frame(height: 1) }
                }
            }
            .padding(.horizontal, 12)
            .background(AppTheme.background, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        }
    }

    @ViewBuilder
    private func toolRow(_ tool: StepTool, names: [String], asked: [String]) -> some View {
        let on = StepTools.isOn(names, tool)
        let why = StepTools.unavailable(graph, id, tool)
        let off = why != nil && !on
        let reason: String? = why == .innerHelpers ? L("agentEditor.llm.toolUnavailableInnerHelpers") : why == .innerAskUser ? L("agentEditor.llm.toolUnavailableInnerAskUser") : nil
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        Text(tool.label).webText(14, 500).foregroundStyle(off ? AppTheme.textMuted : AppTheme.textPrimary)
                        InfoDot(text: tool.meaning)
                    }
                    Text(tool.names.joined(separator: " · ")).webText(sfMono: 11).foregroundStyle(AppTheme.textMuted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                SettingsSwitch(isOn: on, disabled: off, label: tool.label) { value in toggle(tool, value) }
                    .accessibilityIdentifier("agent-steps-llm-\(id)-tool-\(tool.id)")
            }
            if on && StepTools.canAskBefore(graph, id, tool) {
                askRow(key: "tool-\(tool.id)", label: tool.label, on: StepTools.isAskedBefore(asked, tool)) { value in
                    model.change(StepTools.setAskBefore(model.graph, id, tool, value))
                }
            }
            if let reason { EditorHint(text: reason).accessibilityIdentifier("agent-steps-llm-\(id)-tool-\(tool.id)-reason") }
            if tool.id == "web" && on { searchesRow }
            if tool.id == "similarity" && on { thresholdRow }
            if tool.id == "helpers" && on { HelperCardsView(model: model, id: id) }
        }
        .padding(.vertical, 10)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-llm-\(id)-tool-row-\(tool.id)")
    }

    func askRow(key: String, label: String, on: Bool, onToggle: @escaping (Bool) -> Void) -> some View {
        HStack(spacing: 8) {
            SettingsSwitch(isOn: on, label: "\(L("agentEditor.llm.askBefore")): \(label)", onChange: onToggle)
                .accessibilityIdentifier("agent-steps-llm-\(id)-\(key)-ask")
            Text(L("agentEditor.llm.askBefore")).webText(13).foregroundStyle(AppTheme.textPrimary)
            if on { Text(L("agentEditor.llm.askBeforeOn")).webText(12).foregroundStyle(AppTheme.textMuted).lineLimit(2) }
        }
        .padding(.leading, 4)
    }

    private func toggle(_ tool: StepTool, _ on: Bool) {
        let graph = model.graph
        var next = StepTools.setTool(graph, id, tool, on)
        if !on && StepTools.isAnsweringStep(graph, id) {
            next = StepTools.setHarnessPrompt(next, id, WorkingRules.dropRulesOf(StepTools.harnessPrompt(graph, id), tool: tool.id))
        }
        if !on && tool.id == "helpers" { next = HelperLibraryModel.setHelperIds(next, id, []) }
        model.change(next)
    }

    private var searchesRow: some View {
        let inFlow = StepTools.isInFlow(graph, id)
        return HStack(spacing: 8) {
            EditorLabel(inFlow ? L("agentEditor.llm.searchesPerBranch") : L("agentEditor.llm.searchesPerTurn"),
                        info: inFlow ? L("agentEditor.llm.searchesPerBranchHint") : L("agentEditor.llm.searchesPerTurnHint", ["cap": searchCapShown]))
            Spacer()
            EditorNumberField(value: StepTools.searchesPerTurn(graph, id), width: 76, id: "agent-steps-llm-\(id)-searches", accessibility: L("agentEditor.llm.searchesPerTurn")) { value in
                guard let value else { return }
                let count = Int(GraphCanonical.jsRound(value))
                if count >= 1 && count <= 20 { model.change(StepTools.setSearchesPerTurn(model.graph, id, count)) }
            }
        }
    }

    private var searchCapShown: String { "5" }

    private var thresholdRow: some View {
        HStack(spacing: 8) {
            EditorLabel(L("agentEditor.llm.similarityThreshold"), info: L("agentEditor.llm.similarityThresholdHint"))
            Spacer()
            EditorNumberField(value: StepTools.similarityThreshold(graph, id), width: 76, id: "agent-steps-llm-\(id)-similarity-threshold", accessibility: L("agentEditor.llm.similarityThreshold")) { value in
                guard let value, value >= 0, value <= 1 else { return }
                model.change(StepTools.setSimilarityThreshold(model.graph, id, value))
            }
        }
    }
}
