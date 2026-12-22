import SwiftUI

/// The helpers an LLM step may call (HelperCards.tsx): a card per helper the step lists, the
/// library picker, and the helper form for a new helper or one of your own.
struct HelperCardsView: View {
    @ObservedObject var model: AgentEditorModel
    let id: String

    enum Form: Equatable, Identifiable {
        case edit(String), view(String), new
        var id: String {
            switch self {
            case .edit(let helperId): return "edit-\(helperId)"
            case .view(let helperId): return "view-\(helperId)"
            case .new: return "new"
            }
        }
    }

    @State private var form: Form?
    @State private var picking = false

    private var ids: [String] { HelperLibraryModel.helperIds(model.graph, id) }

    var body: some View {
        let ids = ids
        VStack(alignment: .leading, spacing: 8) {
            if ids.isEmpty && form != .new {
                EditorHint(text: L("agentEditor.helpers.none")).accessibilityIdentifier("agent-steps-llm-\(id)-helpers-none")
            }
            ForEach(ids, id: \.self) { helperId in
                let helper = model.helpers.first { $0.id == helperId }
                if let helper, form == .edit(helperId) || form == .view(helperId) {
                    HelperFormView(model: model, stepId: id, helper: helper, readOnly: form == .view(helperId), onAgent: true, onClose: { form = nil }, onSaved: { _ in form = nil }, onRemove: { remove(helperId) }, onDeleted: {
                        updateIds { $0.filter { $0 != helperId } }
                        form = nil
                    })
                } else {
                    card(helperId, helper)
                }
            }
            if form == .new {
                HelperFormView(model: model, stepId: id, helper: nil, readOnly: false, onAgent: false, onClose: { form = nil }, onSaved: { saved in
                    updateIds { $0 + [saved.id] }
                    form = nil
                }, onRemove: nil, onDeleted: { form = nil })
            }
            HStack(spacing: 8) {
                PillButton(label: "+ \(L("agentEditor.helpers.addFromLibrary"))", style: .secondary, size: .sm, minWidth: nil) { picking = true }
                    .accessibilityIdentifier("agent-steps-llm-\(id)-helpers-add")
                PillButton(label: L("agentEditor.helpers.newHelper"), style: .secondary, size: .sm, minWidth: nil) {
                    picking = false
                    form = .new
                }
                .accessibilityIdentifier("agent-steps-llm-\(id)-helpers-new")
                InfoDot(text: L("agentEditor.helpers.libraryNote"))
            }
        }
        .padding(.top, 4)
        .sheet(isPresented: $picking) {
            HelperLibraryPicker(model: model, selected: ids, testId: "agent-steps-llm-\(id)-helpers-picker", onDone: { next in
                model.change(HelperLibraryModel.setHelperIds(model.graph, id, next))
                picking = false
            }, onNew: { next in
                model.change(HelperLibraryModel.setHelperIds(model.graph, id, next))
                picking = false
                form = .new
            })
        }
    }

    /// A save or delete lands after the request: it applies to the agent as it is then.
    private func updateIds(_ change: ([String]) -> [String]) {
        model.change(HelperLibraryModel.setHelperIds(model.graph, id, change(HelperLibraryModel.helperIds(model.graph, id))))
    }

    private func remove(_ helperId: String) {
        model.change(HelperLibraryModel.setHelperIds(model.graph, id, ids.filter { $0 != helperId }))
        if form == .edit(helperId) || form == .view(helperId) { form = nil }
    }

    static func usage(_ helper: LibraryHelper) -> String {
        helper.usedBy.count == 1 ? L("agentEditor.helpers.usedByOne") : L("agentEditor.helpers.usedByMany", ["n": helper.usedBy.count])
    }

    static func badge(_ helper: LibraryHelper) -> String {
        helper.builtIn ? L("agentEditor.helpers.builtIn")
            : helper.usedBy.isEmpty ? L("agentEditor.helpers.yours")
            : L("agentEditor.helpers.yoursUsedBy", ["usage": usage(helper)])
    }

    private func modelLine(_ helper: LibraryHelper) -> String {
        var parts: [String] = []
        if let modelName = helper.model, !modelName.isEmpty {
            parts.append(helper.vendor.map { "\(model.vendorLabel($0)) · \(modelName)" } ?? modelName)
        } else {
            parts.append(L("agentEditor.helpers.sameModel"))
        }
        if let rounds = helper.maxRounds, rounds > 0 { parts.append(L("agentEditor.helpers.rounds", ["count": rounds])) }
        return parts.joined(separator: " · ")
    }

    private func card(_ helperId: String, _ helper: LibraryHelper?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(helper?.name ?? helperId).webText(14, 600).foregroundStyle(AppTheme.textPrimary)
                if let helper { StatusPill(kind: helper.builtIn ? .neutral : .ok, text: Self.badge(helper)) }
                Spacer(minLength: 4)
                if let helper {
                    EditorLink(text: helper.builtIn ? L("agentEditor.helpers.view") : L("agentEditor.helpers.edit"), id: "agent-steps-llm-\(id)-helpers-\(helper.builtIn ? "view" : "edit")-\(helperId)") {
                        form = helper.builtIn ? .view(helperId) : .edit(helperId)
                    }
                }
                EditorLink(text: L("agentEditor.helpers.remove"), muted: true, id: "agent-steps-llm-\(id)-helpers-remove-\(helperId)") { remove(helperId) }
            }
            if let helper {
                Text(helper.description).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted)
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    Text(L("agentEditor.helpers.canUse")).webText(12, 600).foregroundStyle(AppTheme.textMuted)
                    if HelperLibraryModel.toolsOf(helper).isEmpty {
                        Text(L("agentEditor.helpers.noTools")).webText(12).foregroundStyle(AppTheme.textMuted)
                    }
                    ForEach(HelperLibraryModel.toolsOf(helper)) { tool in
                        Text(tool.label).webText(11.5, 500).foregroundStyle(AppTheme.textPrimary)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(AppTheme.surfaceInset, in: Capsule())
                    }
                    Text(modelLine(helper)).webText(12).foregroundStyle(AppTheme.textMuted)
                }
            } else {
                EditorHint(text: L("agentEditor.helpers.unknown"))
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agent-steps-llm-\(id)-helpers-card-\(helperId)")
    }
}

/// Checkboxes over the account's helpers; the picks apply on Done.
struct HelperLibraryPicker: View {
    @ObservedObject var model: AgentEditorModel
    let selected: [String]
    let testId: String
    let onDone: ([String]) -> Void
    let onNew: ([String]) -> Void

    @State private var picked: [String] = []
    @State private var query = ""

    /// The ones it had, in order, then the new ones.
    private var result: [String] {
        selected.filter(picked.contains) + picked.filter { !selected.contains($0) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    InputTextWithHint(placeholder: L("agentEditor.helpers.search"), text: $query)
                    let q = query.trimmingCharacters(in: .whitespaces).lowercased()
                    let shown = model.helpers.filter { q.isEmpty || $0.name.lowercased().contains(q) || $0.description.lowercased().contains(q) }
                    if shown.isEmpty { EditorHint(text: L("agentEditor.helpers.noneFound")) }
                    ForEach(shown) { helper in
                        let on = picked.contains(helper.id)
                        Button {
                            if on { picked.removeAll { $0 == helper.id } } else { picked.append(helper.id) }
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: on ? "checkmark.square.fill" : "square")
                                    .font(.system(size: 18)).foregroundStyle(on ? AppTheme.primary : AppTheme.textMuted)
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(helper.name).webText(14, 600).foregroundStyle(AppTheme.textPrimary)
                                        StatusPill(kind: .neutral, text: helper.builtIn ? L("agentEditor.helpers.builtIn") : L("agentEditor.helpers.yours"))
                                        Spacer()
                                        if !helper.usedBy.isEmpty { Text(HelperCardsView.usage(helper)).webText(11.5).foregroundStyle(AppTheme.textMuted) }
                                    }
                                    Text(helper.description).webText(13, lineHeight: 18).foregroundStyle(AppTheme.textMuted).multilineTextAlignment(.leading)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(WebPressStyle())
                        .accessibilityIdentifier("\(testId)-check-\(helper.id)")
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                }
                .padding(16)
            }
            .background(AppTheme.background)
            .navigationTitle(L("agentEditor.helpers.libraryTitle"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("+ \(L("agentEditor.helpers.newHelper"))") { onNew(result) }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("agentEditor.helpers.done")) { onDone(result) }.accessibilityIdentifier("\(testId)-done")
                }
            }
            .safeAreaInset(edge: .bottom) {
                Text(L("agentEditor.helpers.libraryCount", ["on": model.helpers.filter { picked.contains($0.id) }.count, "total": model.helpers.count]))
                    .webText(12.5).foregroundStyle(AppTheme.textMuted).padding(8)
            }
        }
        .onAppear { picked = selected }
    }
}

/// A helper's settings: new, one of your own, or a built-in one to look at.
struct HelperFormView: View {
    @ObservedObject var model: AgentEditorModel
    let stepId: String
    let helper: LibraryHelper?
    let readOnly: Bool
    /// The helper is on this step, so it can be removed from it.
    let onAgent: Bool
    let onClose: () -> Void
    let onSaved: (LibraryHelper) -> Void
    let onRemove: (() -> Void)?
    let onDeleted: () -> Void

    @State private var draft = HelperDraft.empty
    @State private var busy = false
    @State private var error: String?
    @State private var seeded = false

    private static let separator = "\u{0}"

    private var testId: String { "agent-steps-llm-\(stepId)-helpers-form" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Text(readOnly ? L("agentEditor.helpers.viewHelper") : helper == nil ? L("agentEditor.helpers.newHelperTitle") : L("agentEditor.helpers.editHelper"))
                    .webText(14, 600).foregroundStyle(AppTheme.textPrimary)
                InfoDot(text: L("agentEditor.helpers.finalMessage"))
                Spacer()
                if let helper { StatusPill(kind: helper.builtIn ? .neutral : .ok, text: HelperCardsView.badge(helper)) }
            }
            InputTextWithHint(hint: L("agentEditor.helpers.name"), text: $draft.name, disabled: readOnly, stacked: true, readOnly: readOnly)
                .accessibilityIdentifier("\(testId)-name")
            InputSelectWithHint(hint: L("agentEditor.helpers.instruction"), value: draft.instructionId ?? "", options: instructionOptions, stacked: true) { value in
                draft.instructionId = value.isEmpty ? nil : value
                draft.instructionVersion = nil
            }
            .disabled(readOnly)
            .accessibilityIdentifier("\(testId)-instruction")
            EditorField(label: L("agentEditor.helpers.model"), info: L("agentEditor.helpers.modelHint")) {
                Menu {
                    Button(L("agentEditor.helpers.sameModel")) { draft.vendor = nil; draft.model = nil }
                    ForEach(model.helperVendors, id: \.id) { vendor in
                        if vendor.hasKey {
                            Section(vendor.label) {
                                ForEach(model.providerModels(vendor.id), id: \.self) { name in
                                    Button("\(vendor.label) · \(name)") {
                                        draft.vendor = vendor.id
                                        draft.model = name
                                    }
                                }
                            }
                        } else {
                            Button(L("agentEditor.helpers.noKey", ["vendor": vendor.label])) {}.disabled(true)
                        }
                    }
                } label: {
                    HStack {
                        Text(modelText).webText(14.5).foregroundStyle(AppTheme.textPrimary).lineLimit(1)
                        Spacer()
                        SelectChevron()
                    }
                    .padding(.horizontal, 12).frame(height: 40)
                    .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: DSRadius.md))
                    .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
                }
                .disabled(readOnly)
                .accessibilityIdentifier("\(testId)-model")
            }
            EditorField(label: L("agentEditor.helpers.whenToUse"), info: L("agentEditor.helpers.whenToUseHint")) {
                WebFieldTextArea(text: $draft.description, rows: 2, disabled: readOnly)
                    .accessibilityIdentifier("\(testId)-description")
            }
            EditorField(label: L("agentEditor.helpers.tools"), info: L("agentEditor.helpers.toolsNote")) {
                VStack(spacing: 0) {
                    ForEach(HelperLibraryModel.tools) { tool in
                        HStack {
                            Text(tool.label).webText(14).foregroundStyle(AppTheme.textPrimary)
                            Text(tool.names.joined(separator: " · ")).webText(sfMono: 11).foregroundStyle(AppTheme.textMuted).lineLimit(1)
                            Spacer()
                            SettingsSwitch(isOn: tool.names.contains { draft.tools.contains($0) }, disabled: readOnly, label: tool.label) { on in
                                draft.tools = on ? draft.tools + tool.names.filter { !draft.tools.contains($0) } : draft.tools.filter { !tool.names.contains($0) }
                            }
                            .accessibilityIdentifier("\(testId)-tool-\(tool.id)")
                        }
                        .frame(minHeight: 36)
                    }
                }
            }
            HStack(spacing: 10) {
                EditorField(label: L("agentEditor.helpers.maxRounds")) {
                    InputTextWithHint(text: numberBinding(\.maxRounds, grouped: false), disabled: readOnly, keyboard: .numberPad)
                        .accessibilityIdentifier("\(testId)-rounds")
                }
                EditorField(label: L("agentEditor.helpers.tokenBudget"), info: L("agentEditor.helpers.tokenBudgetHint")) {
                    InputTextWithHint(text: numberBinding(\.maxTurnTokens, grouped: true), disabled: readOnly, keyboard: .numberPad)
                        .accessibilityIdentifier("\(testId)-tokens")
                }
            }
            HStack(alignment: .top, spacing: 6) {
                WebIcon(name: "document", size: 14, color: AppTheme.textMuted)
                Text(readOnly ? L("agentEditor.helpers.builtInNote") : savedNote).webText(12.5, lineHeight: 17).foregroundStyle(AppTheme.textMuted)
            }
            if let error { Text(error).webText(13).foregroundStyle(AppTheme.danger).accessibilityIdentifier("\(testId)-error") }
            FlowLayout(spacing: 8, lineSpacing: 8) {
                if let helper, !helper.builtIn {
                    PillButton(label: L("agentEditor.helpers.delete"), icon: "trash", style: .danger, size: .sm, disabled: busy, minWidth: nil) { Task { await delete(helper) } }
                        .accessibilityIdentifier("\(testId)-delete")
                }
                if onAgent, let onRemove {
                    PillButton(label: L("agentEditor.helpers.removeFromAgent"), style: .secondary, size: .sm, disabled: busy, minWidth: nil, action: onRemove)
                }
                PillButton(label: readOnly ? L("agentEditor.helpers.close") : L("agentEditor.cancel"), style: .secondary, size: .sm, disabled: busy, minWidth: nil, action: onClose)
                    .accessibilityIdentifier("\(testId)-cancel")
                if !readOnly {
                    PillButton(label: busy ? L("agentEditor.helpers.saving") : L("agentEditor.helpers.save"), size: .sm,
                               disabled: busy || draft.name.trimmingCharacters(in: .whitespaces).isEmpty || draft.description.trimmingCharacters(in: .whitespaces).isEmpty,
                               minWidth: nil) { Task { await save() } }
                        .accessibilityIdentifier("\(testId)-save")
                }
            }
        }
        .padding(12)
        .background(AppTheme.surfaceInset.opacity(0.5), in: RoundedRectangle(cornerRadius: DSRadius.md))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.md).strokeBorder(AppTheme.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(testId)
        .onAppear {
            guard !seeded else { return }
            seeded = true
            if let helper { draft = HelperDraft(helper) }
        }
    }

    private var instructionOptions: [InputSelectWithHint.Option] {
        var options: [InputSelectWithHint.Option] = [.init(value: "", label: (draft.prompt ?? "").isEmpty ? L("agentEditor.helpers.noInstruction") : L("agentEditor.helpers.ownPrompt"))]
        options += model.instructions.map { .init(value: $0.id, label: $0.name) }
        if let id = draft.instructionId, !model.instructions.contains(where: { $0.id == id }) { options.append(.init(value: id, label: id)) }
        return options
    }

    private var modelText: String {
        guard let vendor = draft.vendor, let name = draft.model, !vendor.isEmpty, !name.isEmpty else { return L("agentEditor.helpers.sameModel") }
        return "\(model.vendorLabel(vendor)) · \(name)"
    }

    private var savedNote: String {
        let usedBy = helper?.usedBy ?? []
        let agents = HelperLibraryModel.joinNames(usedBy.map(\.name))
        switch usedBy.count {
        case 0: return L("agentEditor.helpers.savedNone")
        case 1: return L("agentEditor.helpers.savedOne", ["agents": agents])
        case 2: return L("agentEditor.helpers.savedTwo", ["agents": agents])
        default: return L("agentEditor.helpers.savedMany", ["n": usedBy.count, "agents": agents])
        }
    }

    private func numberBinding(_ key: WritableKeyPath<HelperDraft, Int?>, grouped: Bool) -> Binding<String> {
        Binding(
            get: {
                guard let value = draft[keyPath: key], value != 0 || !grouped else { return "" }
                return grouped ? value.formatted(.number.locale(Locale(identifier: "en_US"))) : String(value)
            },
            set: { text in
                let digits = text.filter(\.isNumber)
                draft[keyPath: key] = digits.isEmpty ? nil : Int(digits)
            }
        )
    }

    private func save() async {
        busy = true
        error = nil
        defer { busy = false }
        var outgoing = draft
        outgoing.name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        outgoing.description = draft.description.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            onSaved(try await model.saveHelper(outgoing, id: helper?.id))
        } catch {
            self.error = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    private func delete(_ helper: LibraryHelper) async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            switch try await model.deleteHelper(helper.id) {
            case .deleted: onDeleted()
            case .inUse(let usedBy): error = L("agentEditor.helpers.inUse", ["agents": HelperLibraryModel.joinNames(usedBy.map(\.name))])
            }
        } catch {
            self.error = (error as? APIError)?.message ?? error.localizedDescription
        }
    }
}
