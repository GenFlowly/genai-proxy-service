import SwiftUI

/// The agent editor on a phone: the web's Steps view (the library's AgentEditor on
/// GraphAgentEditorPage). The agent's name, category and max rounds, then its steps top to
/// bottom; every edit saves your draft a moment later, and Commit makes it the next version.
/// A System agent is read-only until it's forked.
struct EditAgentView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var toasts: ToastCenter

    @StateObject private var model: AgentEditorModel
    @State private var showIssues = false
    @State private var confirmingDiscard = false
    @State private var confirmingLeave = false
    /// Try it's runs, kept while the editor is open; `shownTryIt` is set while its sheet shows.
    @State private var tryIt: AgentTryItModel?
    @State private var shownTryIt: AgentTryItModel?

    init(agent: Agent) {
        _model = StateObject(wrappedValue: AgentEditorModel(agent: agent))
    }

    /// A new agent (/agents/new): Save creates it, then it opens like any other.
    init() {
        _model = StateObject(wrappedValue: AgentEditorModel(newAgentNamed: L("agentEditor.newAgentName")))
    }

    /// Code isn't a choice: an agent is Code exactly when it has a Coding agent step, and then
    /// Code is all its category can be.
    static func categoryChoices(for agent: Agent) -> [AgentCategory] {
        agent.hasCodingAgentStep ? [.code] : AgentCategory.allCases.filter { $0 != .code }
    }

    /// The account's own default, except a Code agent: chats run the System default instead.
    static func showsDefaultBadge(_ agent: Agent) -> Bool {
        agent.isDefault && !agent.hasCodingAgentStep
    }

    var body: some View {
        DetailScaffold(
            title: L(model.isNew ? "agentEditor.newTitle" : "agentEditor.title"),
            subtitle: model.graph.name,
            menuItems: model.isNew ? [] : [
                MobileHeaderMenuItem(label: L("agentsPage.graphEditorPage.tryIt.title"), action: openTryIt),
                MobileHeaderMenuItem(label: L("agentEditor.history"), action: openHistory),
            ],
            backLabel: L("agentEditor.back"),
            onLeading: back,
            actions: model.isNew ? AnyView(newAgentActions) : model.editable && model.opened ? AnyView(
                VersionDraftActions(draft: model.draft, testId: "agent-draft", invalid: !model.issues.isEmpty, onBack: back, onCommitted: committed)
            ) : nil,
            headerFade: true
        ) {
            if model.readOnly { systemBanner }
            statusRow
            if let error = model.errorMessage ?? (model.editable ? model.draft.error : nil) {
                Text(error).webText(14, lineHeight: 20).foregroundStyle(AppTheme.danger)
                    .accessibilityIdentifier("agent-editor-error")
            }
            if showIssues, !model.issues.isEmpty { issuesBox }
            agentCard
            AgentStepsList(model: model)
            if model.editable && model.opened && !model.isNew {
                InputTextWithHint(placeholder: L("versionDraft.message"), text: Binding(get: { model.draft.message }, set: { model.draft.message = $0 }))
                    .accessibilityIdentifier("agent-draft-message")
                Text(L("versionDraft.hint", ["version": model.publishedVersion + 1]))
                    .webText(12.5, lineHeight: 18).foregroundStyle(AppTheme.textMuted).padding(.horizontal, 4)
            }
        }
        .task {
            let auth = auth
            model.keyStatuses = auth.aiVendorAPIKeyStatusList
            await ProviderCatalog.shared.load(auth: auth)
            await model.open(getToken: auth.tokenSource())
        }
        .task {
            await ai.fetchRequestAgents(version: auth.cacheVersions?["requestAgents"])
            let entries = (ai.requestAgents?.entries ?? []).compactMap(\.entry)
            model.missingModels = entries.filter { $0.graphId == model.agent.graphId }.compactMap(\.missingModel)
        }
        .onChange(of: auth.aiVendorAPIKeyStatusList) { _, statuses in model.keyStatuses = statuses }
        .onDisappear {
            model.leave()
            tryIt?.cancelAll()
        }
        .sheet(item: $shownTryIt) { tryIt in
            AgentTryItSheet(model: tryIt, config: AgentTryItModel.config(ai.config), publishedVersion: model.publishedVersion) { shownTryIt = nil }
                .presentationDragIndicator(.visible)
        }
        .sheet(item: $model.instructionScreen, onDismiss: { Task { await model.loadInstructions() } }) { screen in
            InstructionScreenSheet(screen: screen) { model.instructionScreen = nil }
        }
        .alert(L("agentsPage.graphEditorPage.unsavedChangesWarning"), isPresented: $confirmingLeave) {
            Button(L("agentEditor.leave"), role: .destructive) { router.navigate(.agents) }
            Button(L("agentEditor.cancel"), role: .cancel) {}
        }
        // A number pad has no return key: Done leaves the field, which keeps what was typed.
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button(L("agentEditor.keyboardDone")) {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                }
            }
        }
    }

    // MARK: Bar

    private var systemBanner: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(L("agentsPage.editAgentPage.systemBanner"))
                .webText(14, lineHeight: 20).foregroundStyle(AppTheme.textPrimary)
            PillButton(label: model.forking ? L("agentsPage.editAgentPage.forking") : L("agentsPage.editAgentPage.forkToEdit"), icon: "git-fork", disabled: model.forking, minWidth: nil) {
                Task { await fork() }
            }
            .accessibilityIdentifier("agent-editor-fork")
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.accentAmber.opacity(0.08), in: RoundedRectangle(cornerRadius: DSRadius.lg))
        .overlay(RoundedRectangle(cornerRadius: DSRadius.lg).strokeBorder(AppTheme.accentAmber.opacity(0.35), lineWidth: 1))
    }

    private var statusRow: some View {
        let changed = model.draft.changed
        return FlowLayout(spacing: 12, lineSpacing: 2) {
            if model.isNew {
                Text(L("agentEditor.notSavedYet")).webText(13.5).foregroundStyle(AppTheme.textMuted).frame(minHeight: 36)
                    .accessibilityIdentifier("agent-editor-version")
            } else if model.editable {
                Text(VersionLabels.draftStatus(changed: changed, draftBase: model.draft.draftBase, published: model.publishedVersion))
                    .webText(13.5, changed ? 600 : 400)
                    .foregroundStyle(changed ? AppTheme.textPrimary : AppTheme.textMuted)
                    .frame(minHeight: 36)
                    .accessibilityIdentifier("agent-editor-version")
                if let saveState = VersionLabels.saveState(model.draft.autosave.status) {
                    Text(saveState).webText(13.5)
                        .foregroundStyle(model.draft.autosave.status == .failed ? AppTheme.danger : AppTheme.textMuted)
                        .frame(minHeight: 36)
                        .accessibilityIdentifier("agent-editor-draft-status")
                }
                if model.draft.canDiscard {
                    if confirmingDiscard {
                        VersionTextButton(label: L("versionDraft.discardYes"), id: "agent-draft-discard-confirm") {
                            Task {
                                guard let discarded = await model.discardDraft() else { return }
                                confirmingDiscard = false
                                if discarded == .savedElsewhere { toasts.showToast(L("versionDraft.discardedForOther")) }
                            }
                        }
                        VersionTextButton(label: L("versionDraft.cancel")) { confirmingDiscard = false }
                    } else {
                        VersionTextButton(label: L("versionDraft.discard"), id: "agent-draft-discard") { confirmingDiscard = true }
                    }
                }
            } else {
                Text(L("versionDraft.current", ["version": model.publishedVersion]))
                    .webText(13.5).foregroundStyle(AppTheme.textMuted).frame(minHeight: 36)
            }
            if !model.isNew {
                VersionTextButton(label: L("agentEditor.history"), id: "agent-editor-history", action: openHistory)
                VersionTextButton(label: L("agentsPage.graphEditorPage.tryIt.title"), id: "agent-editor-try-it", action: openTryIt)
            }
            if model.editable {
                Button { showIssues.toggle() } label: {
                    StatusPill(
                        kind: model.issues.isEmpty ? .ok : .warn,
                        text: model.issues.isEmpty ? L("agentEditor.valid") : (model.issues.count == 1 ? L("agentEditor.invalidOne") : L("agentEditor.invalidCount", ["n": model.issues.count]))
                    )
                    .frame(minHeight: 36)
                }
                .buttonStyle(WebPressStyle())
                .disabled(model.issues.isEmpty)
                .accessibilityIdentifier("agent-editor-status")
            }
        }
        .padding(.horizontal, 4)
    }

    private var issuesBox: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L("agentEditor.issuesTitle")).webText(13, 600).foregroundStyle(AppTheme.danger)
            ForEach(model.issues, id: \.self) { issue in
                Text("• \(issue.message)").webText(13, lineHeight: 18).foregroundStyle(AppTheme.textPrimary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.dangerSubtle, in: RoundedRectangle(cornerRadius: DSRadius.lg))
        .accessibilityIdentifier("agent-editor-issues")
    }

    // MARK: Agent card

    private var agentCard: some View {
        SettingsCard(title: L("agentEditor.agentCard"), icon: "brain") {
            InputTextWithHint(
                hint: L("agentEditor.name"),
                text: Binding(get: { model.graph.name }, set: { name in model.editAgent { $0.name = name } }),
                disabled: model.readOnly,
                stacked: true,
                readOnly: model.readOnly
            )
            .accessibilityIdentifier("agent-editor-name")
            if model.editable {
                InputSelectWithHint(
                    hint: L("agentEditor.category"),
                    value: model.category.rawValue,
                    options: model.categoryChoices.map { .init(value: $0.rawValue, label: L($0.labelKey)) },
                    stacked: true
                ) { value in
                    if let picked = AgentCategory(rawValue: value) { model.setCategory(picked) }
                }
                .disabled(model.hasCodingStep)
                .accessibilityIdentifier("agent-editor-category")
            }
            EditorField(label: L("agentEditor.maxRounds"), info: L("agentEditor.maxRoundsHelp")) {
                EditorNumberField(
                    value: Double(model.graph.maxIterations),
                    disabled: model.readOnly,
                    id: "agent-editor-max-rounds",
                    accessibility: L("agentEditor.maxRounds")
                ) { value in
                    model.editAgent { $0.maxIterations = value.map { Int($0) } ?? 0 }
                }
            }
        }
    }

    // MARK: Actions

    private func back() {
        if model.unsaved {
            confirmingLeave = true
            return
        }
        model.leave()
        router.navigate(.agents)
    }

    /// A new agent's Back and Save (the web's Save in the editor bar).
    private var newAgentActions: some View {
        HStack(spacing: 12) {
            PillButton(label: L("versionDraft.back"), style: .secondary, disabled: model.saving, fullWidth: true, action: back)
            PillButton(
                label: model.saving ? L("agentEditor.saving") : L("agentEditor.save"),
                disabled: model.saving || !model.unsaved || !model.issues.isEmpty,
                fullWidth: true
            ) {
                Task { await save() }
            }
            .accessibilityIdentifier("agent-editor-save")
        }
    }

    private func save() async {
        let session = auth.session
        guard let created = await model.create(), session == auth.session else { return }
        ai.applyAgent(created)
        toasts.showToast(L("agentEditor.created", ["name": created.name]))
        router.navigate(.editAgent(created))
    }

    private func openTryIt() {
        guard !model.isNew else { return }
        let runs: AgentTryItModel
        if let tryIt {
            runs = tryIt
        } else {
            runs = AgentTryItModel(agentId: model.agent.graphId, getToken: auth.tokenSource())
            tryIt = runs
            Task { await runs.loadKept() }
        }
        shownTryIt = runs
    }

    private func openHistory() {
        model.leave()
        router.navigate(.agentHistory(model.agent))
    }

    private func committed(_ version: Int) {
        toasts.showToast(L("versionDraft.committed", ["version": version]))
        let session = auth.session
        Task {
            await model.reload()
            guard session == auth.session else { return }
            ai.applyAgent(model.agent)
        }
    }

    private func fork() async {
        let session = auth.session
        guard let copy = await model.fork(), session == auth.session else { return }
        ai.applyAgent(copy)
        router.navigate(.editAgent(copy))
    }
}

/// An agent's versions on their own page: compare any two, restore one into your draft.
struct AgentHistoryView: View {
    @EnvironmentObject var router: AppRouter
    let agent: Agent

    var body: some View {
        DetailScaffold(
            title: L("agentEditor.historyTitle"),
            subtitle: agent.name,
            backLabel: L("agentEditor.historyBack"),
            onLeading: { router.navigate(.editAgent(agent)) }
        ) {
            VersionHistoryView(
                type: "agents",
                entityId: agent.graphId,
                editable: agent.isSystem != true,
                onRestored: { _ in router.navigate(.editAgent(agent)) },
                onOpenDraft: { router.navigate(.editAgent(agent)) }
            )
        }
    }
}

enum AgentConfigJSON {
    /// `JSON.stringify(JSON.parse(raw), null, 2)`, key order preserved.
    static func pretty(_ raw: String) -> String {
        guard let value = JSONValue.parse(raw) else { return raw }
        return prettyPrinted(value)
    }

    static func prettyPrinted(_ value: JSONValue, indent: Int = 0) -> String {
        let pad = String(repeating: "  ", count: indent + 1)
        let close = String(repeating: "  ", count: indent)
        switch value {
        case .array(let items) where !items.isEmpty:
            return "[\n" + items.map { pad + prettyPrinted($0, indent: indent + 1) }.joined(separator: ",\n") + "\n\(close)]"
        case .object(let pairs) where !pairs.isEmpty:
            return "{\n" + pairs.map { pad + JSONValue.string($0.0).jsonString + ": " + prettyPrinted($0.1, indent: indent + 1) }.joined(separator: ",\n") + "\n\(close)}"
        default:
            return value.jsonString
        }
    }

    static func isValid(_ raw: String) -> Bool {
        guard let data = raw.data(using: .utf8) else { return false }
        return (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) != nil
    }
}

/// An Instructions screen over the agent editor (the web opens it in a new tab): a new
/// instruction, or one to edit. Where the screen would go next, it closes instead, so the
/// editor is still there with its steps as they were.
struct InstructionScreenSheet: View {
    let screen: InstructionScreen
    let onClose: () -> Void

    @StateObject private var router: AppRouter

    init(screen: InstructionScreen, onClose: @escaping () -> Void) {
        self.screen = screen
        self.onClose = onClose
        let router = AppRouter()
        switch screen {
        case .create: router.route = .instructionEdit(nil)
        case .edit(let id): router.route = .instructionEdit(id)
        }
        _router = StateObject(wrappedValue: router)
    }

    var body: some View {
        Group {
            switch screen {
            case .create: InstructionDetailView(instructionId: nil, onBack: onClose)
            case .edit(let id): InstructionDetailView(instructionId: id, onBack: onClose)
            }
        }
        .environmentObject(router)
        .onChange(of: router.route) { _, _ in onClose() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("instruction-screen-sheet")
    }
}
