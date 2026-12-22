import SwiftUI

/// A flow step's body in the Steps view (AgentSteps.tsx flowBody): a For each's items and the
/// name its results go under, a Loop's exit and pass cap, a Parallel's branches and join; the
/// steps inside each, with "Add a step" between them.
struct FlowStepBody: View {
    @ObservedObject var model: AgentEditorModel
    let node: GraphNode

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            switch node.nodeType {
            case "FOR_EACH": ForEachBody(model: model, id: node.nodeId)
            case "LOOP": LoopBody(model: model, id: node.nodeId)
            default: ParallelBody(model: model, id: node.nodeId)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-flow-\(node.nodeId)")
    }
}

/// A flow step's steps, indented on a dashed line, with "Add a step" between them.
struct InnerStepList: View {
    @ObservedObject var model: AgentEditorModel
    let flowId: String
    let chain: [String]
    var branch: Int?

    private func key(_ index: Int) -> String { "in-\(flowId)\(branch.map { "-\($0)" } ?? "")-\(index)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            AddStepConnector(model: model, position: .flow(FlowPlace(flowId: flowId, branch: branch, index: 0)), key: key(0))
            ForEach(Array(chain.enumerated()), id: \.element) { index, stepId in
                StepCard(model: model, id: stepId, topLevel: false)
                AddStepConnector(model: model, position: .flow(FlowPlace(flowId: flowId, branch: branch, index: index + 1)), key: key(index + 1))
            }
        }
        .padding(.leading, 8)
        .overlay(alignment: .leading) {
            Rectangle().stroke(AppTheme.border, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])).frame(width: 1.5)
        }
    }
}

/// "When all 3 finish, their results become [Results]": a line with a value's name in it.
struct FlowLine<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        FlowLayout(spacing: 6, lineSpacing: 6) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct FlowLabel: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).webText(13.5).foregroundStyle(AppTheme.textPrimary).frame(minHeight: 30) }
}

// MARK: - For each

struct ForEachBody: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    /// The item form: a new item, or the one at `index` edited in place.
    struct ItemForm: Equatable {
        var index: Int?
        var vendorMode: Bool
        var vendor = ""
        var modelName = ""
        var text = ""
    }

    @State private var form: ItemForm?

    private var graph: AgentGraph { model.graph }
    private var config: JSObject { graph.config(id) }
    private var items: [JSONValue]? { config["items"]?.array }

    var body: some View {
        let config = config
        let from = config.string("itemsFrom") ?? ""
        let saves = config.string("saves") ?? ""
        let lists = (model.readableKeys?[id] ?? []).filter { $0.sourceType != StepVariables.builtinSource && $0.key != "item" }
        VStack(alignment: .leading, spacing: 10) {
            FlowLine {
                FlowLabel(L("agentEditor.flow.forEachOf"))
                if !from.isEmpty {
                    VariableTagView(label: StepVariables.variableLabel(from, model.knownValues), color: model.tagInfo(from).color)
                    if !model.readOnly {
                        EditorLink(text: L("agentEditor.flow.useItems"), id: "agent-steps-use-items-\(id)") {
                            change([("itemsFrom", nil), ("items", .array([]))])
                        }
                    }
                } else {
                    ForEach(Array((items ?? []).enumerated()), id: \.offset) { index, item in
                        if form?.index == index {
                            itemFormView
                        } else {
                            itemChip(index, item)
                        }
                    }
                    if !model.readOnly && form == nil {
                        EditorLink(text: model.keyedVendors.isEmpty ? L("agentEditor.flow.addItem") : L("agentEditor.flow.addVendor"), id: "agent-steps-add-item-\(id)") {
                            form = ItemForm(index: nil, vendorMode: !model.keyedVendors.isEmpty)
                        }
                    }
                    if !model.readOnly && !lists.isEmpty && form == nil {
                        FlowLabel(L("agentEditor.flow.orList"))
                        InlineSelect(value: "", placeholder: L("agentEditor.flow.pickList"), options: lists.map { .init(value: $0.key, label: $0.label) }, id: "agent-steps-items-from-\(id)") { key in
                            change([("itemsFrom", .string(key)), ("items", nil)])
                        }
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("agent-steps-items-\(id)")
            if form != nil && form?.index == nil { itemFormView }
            settingLines(config)
            InnerStepList(model: model, flowId: id, chain: FlowModel.chainsOf(graph.node(id)).first ?? [])
            FlowLine {
                FlowLabel(from.isEmpty ? L("agentEditor.flow.forEachJoin", ["count": (items ?? []).count]) : L("agentEditor.flow.forEachJoinList"))
                if !saves.isEmpty {
                    if model.readOnly {
                        VariableTagView(label: StepVariables.variableLabel(saves, model.knownValues), color: StepTypeInfo.color("FOR_EACH"))
                    } else {
                        NameField(value: StepVariables.variableLabel(saves, model.knownValues), color: StepTypeInfo.color("FOR_EACH"), accessibility: L("agentEditor.flow.forEachSavesName"), id: "agent-steps-saves-\(id)") { name in
                            renameWritten(saves, name)
                        }
                    }
                }
            }
            blindLine(config)
        }
    }

    private func change(_ patch: [(String, JSONValue?)]) {
        model.change(FlowModel.setFlowConfig(model.graph, id, patch))
    }

    private func numberSetting(_ config: JSObject, _ key: String, min: Double, max: Double, placeholder: String, label: String) -> some View {
        let value: Double? = { if case .number? = config[key] { return config.number(key) }; return nil }()
        return EditorNumberField(value: value, placeholder: placeholder, min: min, max: max, integer: true, width: 64, disabled: model.readOnly, id: "agent-steps-\(key)-\(id)", accessibility: label) { next in
            change([(key, next.map { .num($0) })])
        }
    }

    /// How each branch is named, how many run at a time, how many items the list may have,
    /// and, for vendor items, how many vendors need a key.
    @ViewBuilder
    private func settingLines(_ config: JSObject) -> some View {
        let label = config.string("label") ?? ""
        let namesVendors = (items ?? []).contains(where: Self.isVendorItem) || config["minKeyedVendors"] != nil
        FlowLine {
            FlowLabel(L("agentEditor.flow.forEachLabel"))
            InfoDot(text: L("agentEditor.flow.forEachLabelHint")).frame(height: 30)
            BranchLabelField(value: label, readOnly: model.readOnly, testId: "agent-steps-label-input-\(id)") { text in
                change([("label", text.isEmpty ? nil : .string(text))])
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-label-\(id)")
        FlowLine {
            FlowLabel(L("agentEditor.flow.forEachRuns"))
            numberSetting(config, "maxParallel", min: 1, max: 10, placeholder: "5", label: L("agentEditor.flow.forEachRuns"))
            FlowLabel(L("agentEditor.flow.forEachAtATime"))
            numberSetting(config, "maxItems", min: 1, max: 100, placeholder: "20", label: L("agentEditor.flow.forEachItems"))
            FlowLabel(L("agentEditor.flow.forEachItemsAfter", ["count": Self.count(config, "maxItems", empty: 20)]))
            InfoDot(text: L("agentEditor.flow.forEachLimitsHint")).frame(height: 30)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-limits-\(id)")
        if namesVendors {
            FlowLine {
                FlowLabel(L("agentEditor.flow.forEachKeyedVendors"))
                numberSetting(config, "minKeyedVendors", min: 1, max: 10, placeholder: "", label: L("agentEditor.flow.forEachKeyedVendors"))
                FlowLabel(L("agentEditor.flow.forEachKeyedVendorsEnd", ["count": Self.count(config, "minKeyedVendors", empty: 0)]))
                InfoDot(text: L("agentEditor.flow.forEachKeyedVendorsHint")).frame(height: 30)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("agent-steps-keyed-vendors-\(id)")
        }
    }

    /// Renames the value `from` after `label`, and every step that reads it.
    private func renameWritten(_ from: String, _ label: String) {
        let key = FlowModel.renamedKey(model.graph, from, label)
        guard key != from else { return }
        model.change(FlowModel.renameValue(model.graph, from, label))
        model.renamed(from: from, to: key, label: StepVariables.variableLabel(key, []))
    }

    static func itemLabel(_ item: JSONValue, vendorLabel: (String) -> String) -> String {
        if let object = JSObject(item) {
            return object.pairs.map { key, value in
                let text = value.string ?? value.jsStringify
                return key == "vendor" ? vendorLabel(text) : text
            }.joined(separator: " · ")
        }
        return item.string ?? item.jsStringify
    }

    private func itemChip(_ index: Int, _ item: JSONValue) -> some View {
        let label = Self.itemLabel(item, vendorLabel: model.vendorLabel)
        return HStack(spacing: 4) {
            if !model.readOnly && Self.editable(item) {
                Button { startEdit(index, item) } label: {
                    Text(label).webText(13, 500).foregroundStyle(AppTheme.textPrimary).lineLimit(1)
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(L("agentEditor.flow.editItem", ["name": label]))
                .accessibilityIdentifier("agent-steps-item-edit-\(id)-\(index)")
            } else {
                Text(label).webText(13, 500).foregroundStyle(AppTheme.textPrimary).lineLimit(1)
            }
            if !model.readOnly {
                Button {
                    var list = items ?? []
                    list.remove(at: index)
                    change([("items", .array(list))])
                    form = nil
                } label: {
                    Text("×").webText(15, 600).foregroundStyle(AppTheme.textMuted).frame(width: 20, height: 24)
                }
                .buttonStyle(WebPressStyle())
                .accessibilityLabel(L("agentEditor.flow.removeItem", ["name": label]))
                .accessibilityIdentifier("agent-steps-item-remove-\(id)-\(index)")
            }
        }
        .padding(.leading, 9).padding(.trailing, model.readOnly ? 9 : 2)
        .frame(minHeight: 28)
        .background(AppTheme.surfaceInset, in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-item-\(id)-\(index)")
    }

    /// An item edited by its name: a plain value, or an object with a name.
    static func nameOf(_ item: JSONValue) -> String? {
        switch item {
        case .string(let text): return text
        case .number(let text): return text
        case .object: return JSObject(item)?.string("name")
        default: return nil
        }
    }

    static func editable(_ item: JSONValue) -> Bool { isVendorItem(item) || nameOf(item) != nil }

    private func startEdit(_ index: Int, _ item: JSONValue) {
        if Self.isVendorItem(item), let object = JSObject(item) {
            let vendor = object["vendor"].map { $0.string ?? $0.jsStringify } ?? ""
            form = ItemForm(index: index, vendorMode: true, vendor: vendor, modelName: object["model"].map { $0.string ?? $0.jsStringify } ?? "")
            Task { await model.models(for: vendor) }
        } else {
            form = ItemForm(index: index, vendorMode: false, text: Self.nameOf(item) ?? "")
        }
    }

    @ViewBuilder
    private var itemFormView: some View {
        if let current = form {
            VStack(alignment: .leading, spacing: 8) {
                if current.vendorMode {
                    InlineSelect(
                        value: current.vendor,
                        placeholder: L("agentEditor.flow.vendorPlaceholder"),
                        options: [.init(value: "", label: L("agentEditor.flow.vendorPlaceholder"))]
                            + (current.vendor.isEmpty || model.keyedVendors.contains { $0.id == current.vendor } ? [] : [.init(value: current.vendor, label: current.vendor)])
                            + model.keyedVendors.map { .init(value: $0.id, label: $0.label) },
                        id: "agent-steps-item-vendor-\(id)"
                    ) { vendor in
                        form?.vendor = vendor
                        form?.modelName = ""
                        Task { await model.models(for: vendor) }
                    }
                    let models = model.vendorModels[current.vendor] ?? []
                    if !models.isEmpty {
                        InlineSelect(
                            value: current.modelName,
                            placeholder: L("agentEditor.flow.modelPlaceholder"),
                            options: [.init(value: "", label: L("agentEditor.flow.modelPlaceholder"))]
                                + (current.modelName.isEmpty || models.contains(current.modelName) ? [] : [.init(value: current.modelName, label: current.modelName)])
                                + models.map { .init(value: $0, label: $0) },
                            id: "agent-steps-item-model-\(id)"
                        ) { form?.modelName = $0 }
                    } else {
                        inlineInput(L("agentEditor.flow.modelPlaceholder"), Binding(get: { form?.modelName ?? "" }, set: { form?.modelName = $0 }), id: "agent-steps-item-model-\(id)")
                    }
                } else {
                    inlineInput(L("agentEditor.flow.itemPlaceholder"), Binding(get: { form?.text ?? "" }, set: { form?.text = $0 }), id: "agent-steps-item-text-\(id)")
                }
                HStack(spacing: 8) {
                    PillButton(label: current.index == nil ? L("agentEditor.flow.addItemConfirm") : L("agentEditor.flow.saveItem"), size: .sm,
                               disabled: current.vendorMode ? (current.vendor.isEmpty || current.modelName.isEmpty) : current.text.trimmingCharacters(in: .whitespaces).isEmpty,
                               minWidth: nil, action: saveItem)
                        .accessibilityIdentifier("agent-steps-item-add-\(id)")
                    PillButton(label: L("agentEditor.cancel"), style: .secondary, size: .sm, minWidth: nil) { form = nil }
                        .accessibilityIdentifier("agent-steps-item-cancel-\(id)")
                }
            }
            .padding(10)
            .background(AppTheme.background, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("agent-steps-item-form-\(id)")
        }
    }

    private func inlineInput(_ placeholder: String, _ text: Binding<String>, id: String) -> some View {
        TextField(placeholder, text: text)
            .webText(14).padding(.horizontal, 10).frame(height: 32)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
            .accessibilityLabel(placeholder)
            .accessibilityIdentifier(id)
    }

    private func saveItem() {
        guard let current = form else { return }
        if current.vendorMode ? (current.vendor.isEmpty || current.modelName.isEmpty) : current.text.trimmingCharacters(in: .whitespaces).isEmpty { return }
        var list = items ?? []
        if let index = current.index, list.indices.contains(index) {
            list[index] = Self.itemOf(current, before: list[index])
        } else {
            list.append(Self.itemOf(current, before: nil))
        }
        change([("items", .array(list)), ("itemsFrom", nil)])
        form = nil
    }

    /// The item the form makes, keeping an edited item's other fields.
    static func itemOf(_ form: ItemForm, before: JSONValue?) -> JSONValue {
        if form.vendorMode {
            var object = JSObject(before).flatMap { isVendorItem(before) ? $0 : nil } ?? JSObject()
            object["vendor"] = .string(form.vendor)
            object["model"] = .string(form.modelName)
            return object.json
        }
        let text = form.text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch before {
        case .string?: return .string(text)
        case .number?: return Double(text).map { .num($0) } ?? .string(text)
        default:
            var object = JSObject(before) ?? JSObject()
            object["name"] = .string(text)
            return object.json
        }
    }

    /// An item that names a vendor and a model, edited with the vendor and model fields.
    /// The number a field after it reads, for the word's plural: its value, else what empty means.
    nonisolated static func count(_ config: JSObject, _ key: String, empty: Int) -> Int {
        guard let value = config.number(key), value.isFinite else { return empty }
        return Int(value)
    }

    nonisolated static func isVendorItem(_ item: JSONValue?) -> Bool {
        guard let object = JSObject(item) else { return false }
        return object["vendor"] != nil && object["model"] != nil
    }

    @ViewBuilder
    private func blindLine(_ config: JSObject) -> some View {
        let blind = config.string("blind") ?? ""
        if !(model.readOnly && blind.isEmpty) {
            VStack(alignment: .leading, spacing: 6) {
                if model.readOnly {
                    FlowLabel(L("agentEditor.flow.forEachBlindSwitch"))
                } else {
                    EditorSwitchRow(label: L("agentEditor.flow.forEachBlindSwitch"), isOn: !blind.isEmpty, id: "agent-steps-blind-switch-\(id)") { on in
                        model.change(on ? FlowModel.blindOn(model.graph, id) : FlowModel.setFlowConfig(model.graph, id, [("blind", nil)]))
                    }
                }
                if !blind.isEmpty {
                    if model.readOnly {
                        VariableTagView(label: StepVariables.variableLabel(blind, model.knownValues), color: StepTypeInfo.color("FOR_EACH"))
                    } else {
                        NameField(value: StepVariables.variableLabel(blind, model.knownValues), color: StepTypeInfo.color("FOR_EACH"), accessibility: L("agentEditor.flow.forEachBlindName"), id: "agent-steps-blind-name-\(id)") { name in
                            let key = FlowModel.renamedKey(model.graph, blind, name, alsoFree: ["\(blind)_key"])
                            guard key != blind else { return }
                            model.change(FlowModel.renameBlind(model.graph, id, name))
                            model.renamed(from: blind, to: key, label: StepVariables.variableLabel(key, []))
                            model.renamed(from: "\(blind)_key", to: "\(key)_key", label: StepVariables.variableLabel("\(key)_key", []))
                        }
                    }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("agent-steps-blind-\(id)")
        }
    }
}

/// "Each branch is named": a template the item's fields fill in; an empty one removes the key.
struct BranchLabelField: View {
    let value: String
    let readOnly: Bool
    let testId: String
    let onChange: (String) -> Void

    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        TextField(L("agentEditor.flow.forEachLabelPlaceholder"), text: $text)
            .webText(14).padding(.horizontal, 10).frame(minWidth: 200).frame(height: 30)
            .fixedSize()
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .focused($focused)
            .disabled(readOnly)
            .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
            .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
            .accessibilityLabel(L("agentEditor.flow.forEachLabel"))
            .accessibilityIdentifier(testId)
            .onAppear { text = value }
            .onChange(of: value) { _, new in if !focused { text = new } }
            .onChange(of: text) { _, new in if focused, new != value { onChange(new) } }
    }
}

// MARK: - Loop

struct LoopBody: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    @State private var exitText = ""
    @FocusState private var exitFocused: Bool

    var body: some View {
        let graph = model.graph
        let config = graph.config(id)
        let exit = config.object("exit") ?? JSObject()
        let chain = FlowModel.chainsOf(graph.node(id)).first ?? []
        let keys = chain.compactMap { graph.config($0).string("output_key") }.filter { !$0.isEmpty }
        let exitKey = exit.string("key") ?? ""
        let exitType = exitTypeOf(exit)
        VStack(alignment: .leading, spacing: 10) {
            InnerStepList(model: model, flowId: id, chain: chain)
            FlowLine {
                FlowLabel(L("agentEditor.flow.repeatUntil"))
                if model.readOnly {
                    if !exitKey.isEmpty { VariableTagView(label: StepVariables.variableLabel(exitKey, model.knownValues), color: model.tagInfo(exitKey).color) }
                } else {
                    let options = (keys + (exitKey.isEmpty || keys.contains(exitKey) ? [] : [exitKey]))
                    InlineSelect(value: exitKey, placeholder: L("agentEditor.flow.pickList"), options: Array(NSOrderedSet(array: options)).compactMap { $0 as? String }.map { .init(value: $0, label: StepVariables.variableLabel($0, model.knownValues)) }, id: "agent-steps-loop-key-\(id)") { key in
                        setExit([("key", .string(key))])
                    }
                }
                exitTypeControl(exitType)
                if exitType == "value" {
                    TextField("", text: $exitText)
                        .webText(14).padding(.horizontal, 10).frame(minWidth: 90).frame(height: 30)
                        .fixedSize()
                        .focused($exitFocused)
                        .disabled(model.readOnly)
                        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
                        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                        .accessibilityIdentifier("agent-steps-loop-value-\(id)")
                        .onAppear { exitText = Self.exitText(exit["value"]) }
                        .onChange(of: exit["value"]?.jsStringify) { _, _ in if !exitFocused { exitText = Self.exitText(model.graph.config(id).object("exit")?["value"]) } }
                        .onChange(of: exitFocused) { _, focused in if !focused { exitText = Self.exitText(model.graph.config(id).object("exit")?["value"]) } }
                        .onChange(of: exitText) { _, text in
                            guard exitFocused else { return }
                            let parts = text.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                            setExit([("value", parts.count > 1 ? .strings(parts) : .string(parts.first ?? ""))])
                        }
                }
                FlowLabel(L("agentEditor.flow.loopUpTo"))
                EditorNumberField(value: config.number("maxPasses"), width: 64, disabled: model.readOnly, id: "agent-steps-loop-cap-\(id)", accessibility: L("agentEditor.flow.loopPasses")) { value in
                    model.change(FlowModel.setFlowConfig(model.graph, id, [("maxPasses", value.map { .num(GraphCanonical.jsRound($0)) })]))
                }
                FlowLabel(L("agentEditor.flow.loopPassesAfter", ["count": ForEachBody.count(config, "maxPasses", empty: 0)]))
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("agent-steps-loop-\(id)")
        }
    }

    private func exitTypeOf(_ exit: JSObject) -> String {
        let type = exit.string("type") ?? "value"
        return ["value", "bool", "list_empty"].contains(type) ? type : "value"
    }

    /// The runtime's exit types, as the line reads them.
    private static let exitTypes = [("value", "agentEditor.flow.loopIs"), ("bool", "agentEditor.flow.loopIsTrue"), ("list_empty", "agentEditor.flow.loopIsEmpty")]

    @ViewBuilder
    private func exitTypeControl(_ exitType: String) -> some View {
        if model.readOnly {
            FlowLabel(L(Self.exitTypes.first { $0.0 == exitType }?.1 ?? "agentEditor.flow.loopIs"))
        } else {
            InlineSelect(value: exitType, options: Self.exitTypes.map { .init(value: $0.0, label: L($0.1)) }, id: "agent-steps-loop-type-\(id)") { type in
                setExit([("type", .string(type))])
            }
            .accessibilityLabel(L("agentEditor.flow.loopExitType"))
        }
    }

    /// A Loop's exit value: one value, or several separated by commas, written back as a list.
    static func exitText(_ value: JSONValue?) -> String {
        if let list = value?.array { return list.map { $0.string ?? $0.jsStringify }.joined(separator: ", ") }
        guard let value, !value.isNull else { return "" }
        return value.string ?? value.jsStringify
    }

    private func setExit(_ patch: [(String, JSONValue?)]) {
        let current = model.graph.config(id).object("exit") ?? JSObject()
        var exit = JSObject([("type", .string("value"))])
        for (key, value) in current.pairs { exit[key] = value }
        for (key, value) in patch { exit[key] = value }
        model.change(FlowModel.setFlowConfig(model.graph, id, [("exit", exit.json)]))
    }
}

// MARK: - Parallel

struct ParallelBody: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    var body: some View {
        let graph = model.graph
        let join = graph.config(id).strings("join") ?? []
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(FlowModel.chainsOf(graph.node(id)).enumerated()), id: \.offset) { branch, chain in
                VStack(alignment: .leading, spacing: 4) {
                    Text(L("agentEditor.flow.branch", ["n": branch + 1])).webText(13, 600).foregroundStyle(AppTheme.textMuted)
                    InnerStepList(model: model, flowId: id, chain: chain, branch: branch)
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("agent-steps-branch-\(id)-\(branch)")
            }
            if !model.readOnly {
                PillButton(label: L("agentEditor.flow.addBranch"), style: .secondary, size: .sm, minWidth: nil) {
                    model.change(FlowModel.addBranch(model.graph, id, innerName: L("agentEditor.steps.innerStep")))
                }
                .accessibilityIdentifier("agent-steps-add-branch-\(id)")
            }
            FlowLine {
                FlowLabel(L("agentEditor.flow.parallelJoin"))
                ForEach(join, id: \.self) { key in
                    VariableTagView(label: StepVariables.variableLabel(key, model.knownValues), color: model.tagInfo(key).color)
                }
            }
        }
    }
}
