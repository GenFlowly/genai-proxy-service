import SwiftUI

/// An LLM step opened in the Steps view (LlmStepSettings.tsx): its settings on tabs
/// (instruction and model, prompt, tools, response, and the answering step's working rules),
/// the round cap, and a line that sums up the tabs.
struct LlmStepSettingsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    enum Tab: String, CaseIterable { case instruction, prompt, tools, response, rules }

    @State private var tab: Tab = .prompt

    private var graph: AgentGraph { model.graph }
    private var config: JSObject { graph.config(id) }
    private var answering: Bool { StepTools.isAnsweringStep(graph, id) }

    var body: some View {
        let tabs = availableTabs
        let current = tabs.contains { $0.tab == tab } ? tab : .prompt
        VStack(alignment: .leading, spacing: 14) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(tabs, id: \.tab) { item in
                        Button { tab = item.tab } label: {
                            HStack(spacing: 5) {
                                Text(item.label).webText(13, current == item.tab ? 600 : 500)
                                if let count = item.count {
                                    Text(String(count)).webText(11, 600)
                                        .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 16)
                                        .background((current == item.tab ? AppTheme.textOnPrimary : AppTheme.textMuted).opacity(0.2), in: Capsule())
                                }
                            }
                            .foregroundStyle(current == item.tab ? AppTheme.textOnPrimary : AppTheme.textPrimary)
                            .padding(.horizontal, 11)
                            .frame(height: 30)
                            .background(current == item.tab ? AppTheme.primaryFill : AppTheme.surfaceInset, in: Capsule())
                        }
                        .buttonStyle(WebPressStyle())
                        .accessibilityAddTraits(current == item.tab ? .isSelected : [])
                        .accessibilityIdentifier("agent-steps-llm-\(id)-tab-\(item.tab.rawValue)")
                    }
                }
            }
            Group {
                switch current {
                case .instruction: LlmInstructionPane(model: model, id: id)
                case .prompt: LlmPromptPane(model: model, id: id)
                case .tools: LlmToolsPane(model: model, id: id)
                case .response: LlmResponsePane(model: model, id: id)
                case .rules: LlmRulesPane(model: model, id: id)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("agent-steps-llm-\(id)-panel-\(current.rawValue)")
            if StepTools.callsTools(graph, id) { LlmLoopBox(model: model, id: id) }
            Text(digest).webText(12.5, lineHeight: 17).foregroundStyle(AppTheme.textMuted)
                .padding(.top, 2)
                .accessibilityIdentifier("agent-steps-llm-\(id)-digest")
        }
    }

    private var availableTabs: [(tab: Tab, label: String, count: Int?)] {
        let blocked: Bool = { if case .blocked = StepTools.source(graph, id) { return true }; return false }()
        let fields = OutputContract.outputFieldsOf(config).count
        var tabs: [(tab: Tab, label: String, count: Int?)] = [
            (.instruction, L("agentEditor.llm.tabInstruction"), nil),
            (.prompt, L("agentEditor.llm.reads"), nil),
            (.tools, L("agentEditor.llm.tabTools"), blocked ? nil : LlmToolsPane.onCount(model, id)),
            (.response, L("agentEditor.llm.givesBack"), fields == 0 ? nil : fields),
        ]
        if answering {
            let prompt = StepTools.harnessPrompt(graph, id)
            tabs.append((.rules, L("agentEditor.llm.howItWorks"), WorkingRules.all.filter { WorkingRules.isRuleOn(prompt, $0.id) }.count))
        }
        return tabs
    }

    private var digest: String {
        let config = config
        let instructionId = config.string("instruction_id") ?? ""
        let ownPrompt = config.string("system_prompt") ?? ""
        let instructionName = model.instructions.first { $0.id == instructionId }?.name ?? instructionId
        let names = StepTools.names(graph, id)
        let blocked: Bool = { if case .blocked = StepTools.source(graph, id) { return true }; return false }()
        let toolsOn = LlmToolsPane.toolsOnNames(model, id, names)
        let fields = OutputContract.outputFieldsOf(config)
        let savedAs = LlmResponsePane.savedAs(graph, id)
        let helperId = config.string("helper") ?? ""
        let prompt = StepTools.harnessPrompt(graph, id)
        let parts: [String?] = [
            !instructionId.isEmpty ? instructionName : (ownPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? L("agentEditor.llm.noInstruction") : L("agentEditor.llm.inlineInstruction")),
            LlmInstructionPane.modelLabel(graph, id),
            helperId.isEmpty ? nil : L("agentEditor.llm.digestHelper", ["name": model.helpers.first { $0.id == helperId }?.name ?? helperId]),
            PromptPreview.includesHistory(config) ? L("agentEditor.llm.digestHistory") : nil,
            blocked ? nil : (toolsOn.isEmpty ? L("agentEditor.llm.digestNoTools") : toolsOn.joined(separator: ", ")),
            answering ? L("agentEditor.llm.digestRules", ["on": WorkingRules.all.filter { WorkingRules.isRuleOn(prompt, $0.id) }.count, "total": WorkingRules.all.count]) : nil,
            !fields.isEmpty
                ? L("agentEditor.llm.digestGivesBack", ["fields": fields.map(\.label).joined(separator: ", ")])
                : answering ? L("agentEditor.llm.digestAnswers")
                : savedAs.isEmpty ? nil : L("agentEditor.llm.digestSavedAs", ["name": StepVariables.variableLabel(savedAs, model.readableKeys?[id] ?? [])]),
        ]
        return parts.compactMap { $0 }.joined(separator: " · ")
    }
}

// MARK: - Instruction tab

/// The step's instruction and model (AgentMaker's node flavor for an LLM step).
struct LlmInstructionPane: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    @State private var vendor = ""
    @State private var modelName = ""
    @State private var seeded = false
    @State private var inlineOpen = false
    @State private var refresh: RefreshState = .idle

    enum RefreshState { case idle, busy, failed }

    private static let inlineValue = "__inline__"
    private static let createInlineValue = "__create_inline__"
    private static let createValue = "__create__"

    private var graph: AgentGraph { model.graph }
    private var config: JSObject { graph.config(id) }

    /// The model a step runs on, as its summary and digest name it.
    static func modelLabel(_ graph: AgentGraph, _ id: String) -> String {
        if FlowModel.runsOnItemModel(graph, id) { return L("agentEditor.llm.itemModel") }
        let config = graph.config(id)
        let preference = config.object("model_preference")?.string("model") ?? ""
        if !preference.isEmpty { return preference }
        let override = config.string("model_override") ?? ""
        return override.isEmpty ? L("agentEditor.platformDefault") : override
    }

    private func setConfig(_ patch: [(String, JSONValue?)]) {
        model.change(graph.patchingConfig(id, patch))
    }

    var body: some View {
        let config = config
        let answering = StepTools.isAnsweringStep(graph, id)
        VStack(alignment: .leading, spacing: 14) {
            if answering { EditorHint(text: L("agentEditor.llm.personaNote")) }
            helperField
            instructionSection(config)
            modelFields(config)
            StepConfigFields(model: model, id: id, fields: StepTypeInfo.configFields(graph.node(id)?.nodeType ?? ""))
        }
        .onAppear(perform: seed)
    }

    /// Vendor and model, seeded from the canonical model_preference (else a legacy bare
    /// model_override); the step remounts per node, so a one-time seed is enough.
    private func seed() {
        guard !seeded else { return }
        seeded = true
        let config = config
        if let preference = config.object("model_preference") {
            vendor = preference.string("vendor") ?? ""
            modelName = preference.string("model") ?? ""
        } else {
            vendor = ""
            modelName = config.string("model_override") ?? ""
        }
        inlineOpen = !(config.string("system_prompt") ?? "").isEmpty
        Task { await model.models(for: vendor) }
    }

    /// "Runs as a helper": the saved helper the step runs as (its instruction, model and round cap).
    private var helperField: some View {
        let helperId = config.string("helper") ?? ""
        let known = model.helpers.contains { $0.id == helperId }
        let options: [InputSelectWithHint.Option] = [.init(value: "", label: L("agentEditor.llm.noHelper"))]
            + model.helpers.map { .init(value: $0.id, label: $0.name) }
            + (helperId.isEmpty || known ? [] : [.init(value: helperId, label: L("agentEditor.llm.helperUnavailable", ["id": helperId]))])
        return VStack(alignment: .leading, spacing: 6) {
            InputSelectWithHint(hint: L("agentEditor.llm.runsAsHelper"), placeholder: L("agentEditor.llm.noHelper"), value: helperId, options: options, stacked: true) { value in
                setConfig([("helper", value.isEmpty ? nil : .string(value))])
            }
            .accessibilityIdentifier("agent-steps-llm-\(id)-helper")
            EditorHint(text: L("agentEditor.llm.runsAsHelperHint"))
        }
    }

    // MARK: Instruction

    @ViewBuilder
    private func instructionSection(_ config: JSObject) -> some View {
        let instructionId = config.string("instruction_id") ?? ""
        let version: Int? = { if case .number? = config["instruction_version"] { return config.number("instruction_version").map { Int($0) } }; return nil }()
        let systemPrompt = config.string("system_prompt") ?? ""
        let canInline = config.string("output_key") != "generated_response"
        let inline = canInline && instructionId.isEmpty && (inlineOpen || !systemPrompt.isEmpty)
        let selected = model.instructions.first { $0.id == instructionId }
        let options = instructionOptions(canInline: canInline, inline: inline, instructionId: instructionId, known: selected != nil)

        VStack(alignment: .leading, spacing: 10) {
            InputSelectWithHint(
                hint: L("agentEditor.llm.systemPrompt"),
                placeholder: L("agentEditor.llm.instructionNone"),
                value: instructionId.isEmpty ? (inline ? Self.inlineValue : "") : instructionId,
                options: options,
                stacked: true
            ) { value in pickInstruction(value, current: version) }
            .accessibilityIdentifier("agent-steps-llm-\(id)-instruction")

            if inline {
                WebFieldTextArea(
                    text: Binding(get: { model.graph.config(id).string("system_prompt") ?? "" }, set: { text in setConfig([("system_prompt", text.isEmpty ? nil : .string(text))]) }),
                    placeholder: L("agentEditor.llm.inlinePlaceholder"),
                    rows: 5
                )
                .accessibilityIdentifier("agent-steps-llm-\(id)-inline-instruction")
            }

            if !instructionId.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    WebRadio(isOn: version == nil, label: L("agentEditor.llm.followLatest")) {
                        setConfig([("instruction_version", .null)])
                    }
                    .accessibilityIdentifier("agent-steps-llm-\(id)-follow-latest")
                    HStack(spacing: 10) {
                        WebRadio(isOn: version != nil, label: L("agentEditor.llm.pinToVersion")) {
                            setConfig([("instruction_version", .num(selected?.latestVersion ?? 1))])
                        }
                        .accessibilityIdentifier("agent-steps-llm-\(id)-pin-version")
                        if let version {
                            EditorNumberField(value: Double(version), integer: true, width: 80, id: "agent-steps-llm-\(id)-version-input", accessibility: L("agentEditor.llm.pinToVersion")) { value in
                                setConfig([("instruction_version", .num(max(1, Int(value ?? 1))))])
                            }
                        }
                    }
                }
            }

            if let selected {
                if let text = selected.text(pinned: version) {
                    Text(text).webText(13, lineHeight: 19).foregroundStyle(AppTheme.textMuted)
                        .lineLimit(8)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(AppTheme.surfaceInset, in: RoundedRectangle(cornerRadius: DSRadius.md))
                        .accessibilityIdentifier("agent-steps-llm-\(id)-instruction-preview")
                } else {
                    EditorHint(text: L("agentEditor.llm.versionTextMissing", ["version": version ?? 0]))
                }
                HStack(spacing: 12) {
                    if !model.readOnly {
                        EditorLink(text: L("agentEditor.llm.editInstruction"), id: "agent-steps-llm-\(id)-instruction-edit") {
                            model.instructionScreen = .edit(selected.id)
                        }
                    }
                    EditorLink(text: refresh == .busy ? L("agentEditor.llm.refreshing") : L("agentEditor.llm.refresh"), disabled: refresh == .busy) {
                        Task {
                            refresh = .busy
                            await model.loadInstructions()
                            refresh = .idle
                        }
                    }
                }
            }
        }
        .task(id: "\(instructionId)#\(version ?? 0)#\(selected != nil)") {
            if let version, !instructionId.isEmpty { await model.loadVersionText(instructionId: instructionId, version: version) }
        }
    }

    private func instructionOptions(canInline: Bool, inline: Bool, instructionId: String, known: Bool) -> [InputSelectWithHint.Option] {
        var options: [InputSelectWithHint.Option] = []
        if canInline { options.append(.init(value: Self.createInlineValue, label: L("agentEditor.llm.createInline"))) }
        if inline { options.append(.init(value: Self.inlineValue, label: L("agentEditor.llm.inlineInstruction"))) }
        if !instructionId.isEmpty && !known { options.append(.init(value: instructionId, label: instructionId)) }
        // The answering step can't hold an inline instruction: a new one is made in Instructions.
        // First, like the inline one, so a long list of instructions doesn't hide it.
        if !canInline { options.insert(.init(value: Self.createValue, label: L("agentEditor.llm.createInstruction")), at: 0) }
        options += model.instructions.map { .init(value: $0.id, label: $0.name) }
        return options
    }

    private func pickInstruction(_ value: String, current version: Int?) {
        if value == Self.inlineValue { return }
        if value == Self.createValue {
            model.instructionScreen = .create
            return
        }
        if value == Self.createInlineValue {
            inlineOpen = true
            if !(config.string("instruction_id") ?? "").isEmpty {
                setConfig([("instruction_id", nil), ("instruction_version", nil)])
            }
            return
        }
        let option = model.instructions.first { $0.id == value }
        setConfig([
            ("instruction_id", .string(value)),
            ("instruction_version", version == nil ? .null : .num(option?.latestVersion ?? 1)),
            ("system_prompt", nil),
        ])
        inlineOpen = false
    }

    // MARK: Model fields

    private var vendorOptions: [(id: String, label: String)] {
        model.keyedVendors
    }

    @ViewBuilder
    private func modelFields(_ config: JSObject) -> some View {
        let fromItem = FlowModel.runsOnItemModel(graph, id)
        let models = vendor.isEmpty ? [] : (model.vendorModels[vendor] ?? [])
        let showModel = !vendor.isEmpty || !modelName.isEmpty
        let thinking = config.string("thinking_level") ?? ""
        VStack(alignment: .leading, spacing: 10) {
            if fromItem {
                InputTextWithHint(hint: L("agentEditor.llm.modelHint"), text: .constant(L("agentEditor.llm.itemModel")), stacked: true, readOnly: true)
                    .accessibilityIdentifier("agent-steps-llm-\(id)-model-from-item")
            } else {
                InputSelectWithHint(
                    hint: L("agentEditor.llm.vendorHint"),
                    placeholder: L("agentEditor.platformDefault"),
                    value: vendor,
                    options: [.init(value: "", label: L("agentEditor.platformDefault"))] + vendorOptions.map { .init(value: $0.id, label: $0.label) },
                    stacked: true
                ) { picked in
                    vendor = picked
                    modelName = ""
                    Task { await model.models(for: picked) }
                    applyModelPreference(picked, "")
                }
                .accessibilityIdentifier("agent-steps-llm-\(id)-vendor")
                if showModel {
                    if !vendor.isEmpty && (!models.isEmpty || !modelName.isEmpty) && !(models.isEmpty && model.vendorModels[vendor] == nil) {
                        let options = (modelName.isEmpty || models.contains(modelName) ? [] : [modelName]) + models
                        InputSelectWithHint(
                            hint: L("agentEditor.llm.modelHint"),
                            placeholder: L("agentEditor.llm.modelSelectPlaceholder"),
                            value: modelName,
                            options: options.map { .init(value: $0, label: $0) },
                            stacked: true
                        ) { picked in
                            modelName = picked
                            applyModelPreference(vendor, picked)
                        }
                        .accessibilityIdentifier("agent-steps-llm-\(id)-model")
                    } else {
                        InputTextWithHint(
                            hint: L("agentEditor.llm.modelHint"),
                            placeholder: vendor.isEmpty || model.vendorModels[vendor] != nil ? L("agentEditor.llm.modelPlaceholder") : L("agentEditor.llm.modelsLoading"),
                            text: Binding(get: { modelName }, set: { text in
                                modelName = text
                                applyModelPreference(vendor, text)
                            }),
                            stacked: true
                        )
                        .accessibilityIdentifier("agent-steps-llm-\(id)-model")
                    }
                }
            }
            InputSelectWithHint(
                hint: L("agentEditor.llm.reasoningHint"),
                placeholder: L("agentEditor.llm.vendorDefault"),
                value: thinking,
                options: [
                    .init(value: "", label: L("agentEditor.llm.vendorDefault")),
                    .init(value: "none", label: L("agentEditor.llm.reasoningNone")),
                    .init(value: "low", label: L("agentEditor.llm.reasoningLow")),
                    .init(value: "medium", label: L("agentEditor.llm.reasoningMedium")),
                    .init(value: "high", label: L("agentEditor.llm.reasoningHigh")),
                ],
                stacked: true
            ) { level in setConfig([("thinking_level", level.isEmpty ? nil : .string(level))]) }
            .accessibilityIdentifier("agent-steps-llm-\(id)-thinking")
            creativityField(config)
        }
    }

    /// model_preference {vendor, model} is the source of truth; the model is mirrored into
    /// model_override, the key the graph runtime reads.
    private func applyModelPreference(_ vendor: String, _ modelName: String) {
        let trimmed = modelName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !vendor.isEmpty && !trimmed.isEmpty {
            setConfig([("model_preference", .object([("vendor", .string(vendor)), ("model", .string(trimmed))])), ("model_override", .string(trimmed))])
        } else if vendor.isEmpty && !trimmed.isEmpty {
            setConfig([("model_preference", nil), ("model_override", .string(trimmed))])
        } else {
            setConfig([("model_preference", nil), ("model_override", nil)])
        }
    }

    private func creativityField(_ config: JSObject) -> some View {
        let creativity = OutputContract.creativityOf(config["temperature"])
        var options: [InputSelectWithHint.Option] = [.init(value: "default", label: L("agentEditor.llm.vendorDefault"))]
        options += OutputContract.Creativity.allCases.map { .init(value: $0.rawValue, label: $0.label) }
        if creativity == "custom" {
            options.append(.init(value: "custom", label: L("agentEditor.llm.creativityCustom", ["value": config["temperature"]?.jsStringify ?? ""])))
        }
        return VStack(alignment: .leading, spacing: 6) {
            InputSelectWithHint(hint: L("agentEditor.llm.creativity"), placeholder: L("agentEditor.llm.vendorDefault"), value: creativity, options: options, stacked: true) { value in
                if let preset = OutputContract.Creativity(rawValue: value) {
                    setConfig([("temperature", .num(preset.value))])
                } else if value == "default" {
                    setConfig([("temperature", nil)])
                }
            }
            .accessibilityIdentifier("agent-steps-llm-\(id)-creativity")
            EditorHint(text: L("agentEditor.llm.creativityHint"))
            temperatureField(config)
        }
    }

    /// The exact temperature beside the Creativity presets, from 0 to 2.
    private func temperatureField(_ config: JSObject) -> some View {
        let value: Double? = { if case .number? = config["temperature"] { return config.number("temperature") }; return nil }()
        return HStack(spacing: 8) {
            EditorLabel(L("agentEditor.llm.temperature"), info: L("agentEditor.llm.temperatureHint"))
            Spacer()
            EditorNumberField(value: value, min: 0, max: 2, width: 90, id: "agent-steps-llm-\(id)-temperature", accessibility: L("agentEditor.llm.temperature")) { next in
                setConfig([("temperature", next.map { .num($0) })])
            }
        }
    }
}

// MARK: - Prompt tab

struct LlmPromptPane: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    @State private var previewOpen = false
    @State private var sample = L("agentEditor.llm.previewSampleDefault")

    var body: some View {
        let config = model.graph.config(id)
        VStack(alignment: .leading, spacing: 12) {
            TemplateFieldView(
                model: model,
                stepId: id,
                value: config.string("input_template") ?? "",
                label: L("agentEditor.llm.promptTitle"),
                placeholder: L("agentEditor.llm.readsPlaceholder"),
                testId: "agent-steps-llm-\(id)-reads"
            ) { text in
                model.change(model.graph.patchingConfig(id, [("input_template", text.isEmpty ? nil : .string(text))]))
            }
            EditorSwitchRow(label: L("agentEditor.llm.history"), info: L("agentEditor.llm.historyHint"), isOn: PromptPreview.includesHistory(config), id: "agent-steps-llm-\(id)-history") { on in
                model.change(model.graph.patchingConfig(id, [("include_conversation_history", on ? nil : .bool(false))]))
            }
            EditorLink(text: previewOpen ? L("agentEditor.llm.hideWhatsSent") : L("agentEditor.llm.seeWhatsSent"), id: "agent-steps-llm-\(id)-preview-toggle") { previewOpen.toggle() }
            if previewOpen { previewPanel(config) }
        }
    }

    private func previewPanel(_ config: JSObject) -> some View {
        let answering = StepTools.isAnsweringStep(model.graph, id)
        let preview = PromptPreview.preview(config: config, answering: answering, instructions: model.instructions, known: model.readableKeys?[id] ?? [], sample: sample, today: PromptPreview.today())
        let instructionName = model.instructions.first { $0.id == (config.string("instruction_id") ?? "") }?.name ?? (config.string("instruction_id") ?? "")
        let names = StepTools.names(model.graph, id)
        let toolsOn = LlmToolsPane.toolsOnNames(model, id, names)
        return VStack(alignment: .leading, spacing: 10) {
            EditorField(label: L("agentEditor.llm.previewSample")) {
                InputTextWithHint(text: $sample, stacked: false)
            }
            VStack(alignment: .leading, spacing: 4) {
                EditorLabel(L("agentEditor.llm.previewSystem"))
                Group {
                    switch preview.source {
                    case .persona: Text(L("agentEditor.llm.previewPersona")).italic()
                    case .saved: Text(L("agentEditor.llm.previewSaved", ["name": instructionName])).italic() + Text("\n" + preview.system)
                    case .default: Text(L("agentEditor.llm.previewDefault")).italic() + Text("\n" + preview.system)
                    case .own: Text(preview.system)
                    }
                }
                .webText(13, lineHeight: 19).foregroundStyle(AppTheme.textPrimary)
                .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.surfaceInset, in: RoundedRectangle(cornerRadius: DSRadius.md))
            }
            VStack(alignment: .leading, spacing: 4) {
                EditorLabel(L("agentEditor.llm.previewMessage"))
                (Text(preview.history ? (answering ? L("agentEditor.llm.previewHistoryTurns") : L("agentEditor.llm.previewHistoryContext")) + "\n" : "").italic()
                    + preview.message.reduce(Text("")) { text, part in
                        switch part {
                        case .text(let value): return text + Text(value)
                        case .value(let label): return text + Text("‹\(label)›").foregroundColor(AppTheme.primary)
                        }
                    })
                    .webText(13, lineHeight: 19).foregroundStyle(AppTheme.textPrimary)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(AppTheme.surfaceInset, in: RoundedRectangle(cornerRadius: DSRadius.md))
                    .accessibilityIdentifier("agent-steps-llm-\(id)-preview-message")
            }
            if !OutputContract.outputFieldsOf(config).isEmpty { EditorHint(text: L("agentEditor.llm.previewReplyFormat")) }
            if !toolsOn.isEmpty { EditorHint(text: L("agentEditor.llm.previewTools", ["tools": toolsOn.joined(separator: ", ")])) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-llm-\(id)-preview")
    }
}

// MARK: - How it works tab

struct LlmRulesPane: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    @State private var showText = false

    var body: some View {
        let prompt = StepTools.harnessPrompt(model.graph, id)
        let names = StepTools.names(model.graph, id)
        let toolOn = { (toolId: String) in StepTools.isOn(names, StepTools.tool(toolId)) }
        VStack(alignment: .leading, spacing: 12) {
            EditorHint(text: L("agentEditor.llm.howItWorksIntro"))
            ForEach(WorkingRules.columns.flatMap { $0 }, id: \.self) { group in
                VStack(alignment: .leading, spacing: 2) {
                    Text(L("agentEditor.llm.group.\(group.rawValue)")).webText(12, 700).kerning(0.4).foregroundStyle(AppTheme.textMuted)
                    ForEach(WorkingRules.all.filter { $0.group == group }) { rule in
                        let tool = rule.needs.map(StepTools.tool)
                        let available = rule.needs.map(toolOn) ?? true
                        EditorSwitchRow(
                            label: rule.label,
                            info: tool.map { L(available ? "agentEditor.llm.usesTool" : "agentEditor.llm.needsTool", ["tool": $0.name]) },
                            isOn: available && WorkingRules.isRuleOn(prompt, rule.id),
                            disabled: !available,
                            id: "agent-steps-llm-\(id)-rule-\(rule.id)"
                        ) { on in setPrompt(WorkingRules.setRule(prompt, rule.id, on)) }
                    }
                }
            }
            FlowLayout(spacing: 14, lineSpacing: 0) {
                EditorLink(text: showText ? L("agentEditor.llm.hideText") : L("agentEditor.llm.viewAsText"), id: "agent-steps-llm-\(id)-view-text") { showText.toggle() }
                EditorLink(text: L("agentEditor.llm.resetRules"), id: "agent-steps-llm-\(id)-reset-rules") {
                    setPrompt(WorkingRules.recommendedRules(prompt, toolOn: toolOn))
                }
                Text(L("agentEditor.llm.rulesCount", ["on": WorkingRules.all.filter { WorkingRules.isRuleOn(prompt, $0.id) }.count, "total": WorkingRules.all.count]))
                    .webText(12.5).foregroundStyle(AppTheme.textMuted).frame(minHeight: 32)
                    .accessibilityIdentifier("agent-steps-llm-\(id)-rules-count")
            }
            if showText {
                WorkingRulesTextView(prompt: prompt, rounds: LlmLoopBox.rounds(model.graph, id), loops: StepTools.callsTools(model.graph, id), testId: "agent-steps-llm-\(id)-rules-text", onChange: setPrompt)
            }
        }
    }

    private func setPrompt(_ text: String) {
        model.change(StepTools.setHarnessPrompt(model.graph, id, text))
    }
}

/// The working rules as the model gets them. Struck-through lines are rules that are off, and
/// the runtime's round line is added each round; neither is in the saved text.
struct WorkingRulesTextView: View {
    let prompt: String
    let rounds: Int
    let loops: Bool
    let testId: String
    let onChange: (String) -> Void

    @State private var adding = false
    @State private var custom = ""
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 5) {
                Text(L("agentEditor.llm.rulesTextTitle")).webText(13, 600).foregroundStyle(AppTheme.textPrimary)
                InfoDot(text: "\(L("agentEditor.llm.rulesTextSubtitle")) \(L("agentEditor.llm.rulesTextNote"))")
            }
            text.webText(13, lineHeight: 19)
                .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.surfaceInset, in: RoundedRectangle(cornerRadius: DSRadius.md))
                .textSelection(.enabled)
                .accessibilityIdentifier("\(testId)-body")
            if adding {
                HStack(spacing: 8) {
                    TextField(L("agentEditor.llm.customRulePlaceholder"), text: $custom)
                        .webText(14).padding(.horizontal, 10).frame(height: 36)
                        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
                        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                        .onSubmit(addRule)
                        .accessibilityIdentifier("\(testId)-custom-input")
                    PillButton(label: L("agentEditor.llm.addRule"), size: .sm, disabled: custom.trimmingCharacters(in: .whitespaces).isEmpty, minWidth: nil, action: addRule)
                        .accessibilityIdentifier("\(testId)-custom-add")
                    PillButton(label: L("agentEditor.cancel"), style: .secondary, size: .sm, minWidth: nil) { adding = false }
                }
            }
            HStack(spacing: 8) {
                if !adding {
                    PillButton(label: L("agentEditor.llm.addCustomRule"), style: .secondary, size: .sm, minWidth: nil) { adding = true }
                        .accessibilityIdentifier("\(testId)-custom")
                }
                PillButton(label: copied ? L("agentEditor.llm.copied") : L("agentEditor.llm.copy"), style: .secondary, size: .sm, minWidth: nil) {
                    UIPasteboard.general.string = prompt
                    copied = true
                }
                .task(id: copied) {
                    guard copied else { return }
                    try? await Task.sleep(for: .seconds(2))
                    copied = false
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
    }

    private var runtimeLine: Text {
        Text(L("agentEditor.llm.runtimeLine", ["count": rounds])).foregroundColor(AppTheme.textMuted).italic()
    }

    private var text: Text {
        var out = Text("")
        var runtimeShown = !loops
        for part in WorkingRules.ruleTextParts(prompt) {
            switch part {
            case .off(_, let sentence):
                out = out + Text(sentence + "\n").strikethrough().foregroundColor(AppTheme.textMuted)
            case .rule(_, let sentence):
                out = out + Text(sentence).foregroundColor(AppTheme.textPrimary)
            case .text(let chunk):
                if !runtimeShown, let range = chunk.range(of: WorkingRules.opening) {
                    runtimeShown = true
                    var cut = range.upperBound
                    while cut < chunk.endIndex, chunk[cut].isWhitespace { cut = chunk.index(after: cut) }
                    out = out + Text(String(chunk[..<cut])).foregroundColor(AppTheme.textPrimary) + runtimeLine + Text("\n") + Text(String(chunk[cut...])).foregroundColor(AppTheme.textPrimary)
                } else {
                    out = out + Text(chunk).foregroundColor(AppTheme.textPrimary)
                }
            }
        }
        return runtimeShown ? out : runtimeLine + Text("\n") + out
    }

    private func addRule() {
        let text = custom.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        onChange(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : "\(prompt)\n\n\(text)")
        custom = ""
        adding = false
    }
}

// MARK: - Loop box

/// "Calls tools while the model asks for them, then answers · up to n rounds".
struct LlmLoopBox: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    static func rounds(_ graph: AgentGraph, _ id: String) -> Int {
        let value = graph.config(id).number("max_rounds") ?? 0
        return value != 0 && value.isFinite ? Int(value) : graph.maxIterations
    }

    /// The runtime's summarizing point for the answering step's tool rounds.
    static let compactAfterDefault = 40000

    private func setConfig(_ patch: [(String, JSONValue?)]) {
        model.change(model.graph.patchingConfig(id, patch))
    }

    private func number(_ config: JSObject, _ key: String) -> Double? {
        if case .number? = config[key] { return config.number(key) }
        return nil
    }

    var body: some View {
        let graph = model.graph
        let config = graph.config(id)
        let rounds = Self.rounds(graph, id)
        let line = L("agentEditor.llm.loopLine_\(rounds == 1 ? "one" : "other")", ["field": "\u{0}"]).components(separatedBy: "\u{0}")
        VStack(alignment: .leading, spacing: 8) {
            FlowLayout(spacing: 6, lineSpacing: 6) {
                WebIcon(name: "refresh-icon", size: 13, color: AppTheme.textMuted).frame(height: 36)
                if let before = line.first, !before.isEmpty {
                    Text(before.trimmingCharacters(in: .whitespaces)).webText(13, 500).foregroundStyle(AppTheme.textPrimary).frame(minHeight: 36)
                }
                EditorNumberField(value: number(config, "max_rounds"), placeholder: String(graph.maxIterations), min: 1, max: 100, integer: true, width: 64, id: "agent-steps-llm-\(id)-max-rounds", accessibility: L("agentEditor.llm.maxRounds")) { value in
                    setConfig([("max_rounds", value.map { .num($0) })])
                }
                if line.count > 1, !line[1].isEmpty {
                    Text(line[1].trimmingCharacters(in: .whitespaces)).webText(13, 500).foregroundStyle(AppTheme.textPrimary).frame(minHeight: 36)
                }
                InfoDot(text: L("agentEditor.llm.maxRoundsHint", ["n": graph.maxIterations])).frame(height: 36)
            }
            Text(L("agentEditor.llm.loopExplain", ["count": rounds])).webText(12.5, lineHeight: 17).foregroundStyle(AppTheme.textMuted)
            if StepTools.isAnsweringStep(graph, id) { budgets(config) }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.surfaceInset.opacity(0.6), in: RoundedRectangle(cornerRadius: DSRadius.md))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-llm-\(id)-loop")
    }

    /// The answering step's budgets: its tokens per turn, and when and with what model the
    /// older tool rounds are summarized.
    private func budgets(_ config: JSObject) -> some View {
        let vendor = config.object("model_preference")?.string("vendor") ?? ""
        let models = vendor.isEmpty ? [] : (model.vendorModels[vendor] ?? [])
        let compactModel = config.string("compaction_model") ?? ""
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                EditorLabel(L("agentEditor.llm.turnTokens"), info: L("agentEditor.llm.turnTokensHint"))
                Spacer()
                EditorNumberField(value: number(config, "max_turn_tokens"), min: 0, max: 2_000_000, integer: true, width: 110, id: "agent-steps-llm-\(id)-turn-tokens", accessibility: L("agentEditor.llm.turnTokens")) { value in
                    setConfig([("max_turn_tokens", value.map { .num($0) })])
                }
            }
            HStack(spacing: 8) {
                EditorLabel(L("agentEditor.llm.compactAfter"), info: L("agentEditor.llm.compactAfterHint", ["n": Self.compactAfterDefault.formatted(.number.locale(Locale(identifier: "en_US")))]))
                Spacer()
                EditorNumberField(value: number(config, "compaction_threshold_tokens"), placeholder: String(Self.compactAfterDefault), min: 1000, max: 1_000_000, integer: true, width: 110, id: "agent-steps-llm-\(id)-compact-after", accessibility: L("agentEditor.llm.compactAfter")) { value in
                    setConfig([("compaction_threshold_tokens", value.map { .num($0) })])
                }
            }
            HStack(spacing: 8) {
                EditorLabel(L("agentEditor.llm.compactModel"), info: L("agentEditor.llm.compactModelHint"))
                Spacer()
                if !vendor.isEmpty && !models.isEmpty {
                    InlineSelect(
                        value: compactModel,
                        placeholder: L("agentEditor.llm.compactModelDefault"),
                        options: [.init(value: "", label: L("agentEditor.llm.compactModelDefault"))]
                            + ((compactModel.isEmpty || models.contains(compactModel)) ? [] : [.init(value: compactModel, label: compactModel)])
                            + models.map { .init(value: $0, label: $0) },
                        id: "agent-steps-llm-\(id)-compact-model"
                    ) { value in setConfig([("compaction_model", value.isEmpty ? nil : .string(value))]) }
                } else {
                    CompactModelField(value: compactModel, testId: "agent-steps-llm-\(id)-compact-model") { text in
                        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        setConfig([("compaction_model", trimmed.isEmpty ? nil : .string(trimmed))])
                    }
                }
            }
        }
        .padding(.top, 4)
        .task(id: vendor) { await model.models(for: vendor) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-llm-\(id)-budgets")
    }
}

/// "Summarize with" as a model name, while the step has no vendor to list models for.
struct CompactModelField: View {
    let value: String
    let testId: String
    let onChange: (String) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField(L("agentEditor.llm.compactModelDefault"), text: $text)
            .webText(14).padding(.horizontal, 10).frame(width: 170, height: 34)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .focused($focused)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
            .accessibilityLabel(L("agentEditor.llm.compactModel"))
            .accessibilityIdentifier(testId)
            .onAppear { text = value }
            .onChange(of: value) { _, new in if !focused { text = new } }
            .onChange(of: text) { _, new in if focused { onChange(new) } }
    }
}
