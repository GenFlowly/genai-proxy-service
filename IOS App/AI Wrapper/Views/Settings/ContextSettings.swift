import SwiftUI

// MARK: - Context settings (utils/contextSettings.ts)

/// The account's context settings with every unset field at its default, read the way the
/// server reads them: a field that was never set, or no longer validates, is at its default.
struct ContextSettings: Equatable {
    enum SnapshotSize: String, CaseIterable {
        case small, medium, large

        var label: String {
            switch self {
            case .small: return L("settingsPage.contextDefaults.sizeSmall")
            case .medium: return L("settingsPage.contextDefaults.sizeMedium")
            case .large: return L("settingsPage.contextDefaults.sizeLarge")
            }
        }
    }

    /// The choices and defaults the proxy server's ContextSettings validates against; keep them equal.
    static let summarizeAtChoices = [50, 70, 85]
    static let defaultSummarizeAt = 70
    static let turnsPerSnapshotRange = 3...20
    static let defaultTurnsPerSnapshot = 6
    static let defaultSnapshotSize = SnapshotSize.medium
    static let rebuildEveryRange = 1...20
    static let defaultRebuildEvery = 5

    var enabled = true
    var summarizeAtPercent = ContextSettings.defaultSummarizeAt
    var turnsPerSnapshot = ContextSettings.defaultTurnsPerSnapshot
    var snapshotSize = ContextSettings.defaultSnapshotSize
    var rebuildEvery = ContextSettings.defaultRebuildEvery
    /// Nil: automatic, the server picks the model.
    var snapshotModel: AIConfig?

    init() {}

    init(_ preferences: AIConfigPreferences?) {
        enabled = preferences?.contextSnapshotsEnabled != false
        if let value = preferences?.contextSummarizeAtPercent, Self.summarizeAtChoices.contains(value) { summarizeAtPercent = value }
        if let value = preferences?.contextTurnsPerSnapshot, Self.turnsPerSnapshotRange.contains(value) { turnsPerSnapshot = value }
        if let value = preferences?.contextSnapshotSize.flatMap(SnapshotSize.init(rawValue:)) { snapshotSize = value }
        if let value = preferences?.contextRebuildEvery, Self.rebuildEveryRange.contains(value) { rebuildEvery = value }
        snapshotModel = Self.chosenModel(preferences?.contextSnapshotModel)
    }

    /// A blank model: what a save sends to go back to automatic.
    static let automatic = AIConfig(aiVendor: AIVendor(rawValue: ""), model: "")

    /// A stored snapshot model, or nil when none is chosen: a blank vendor or model is how a save clears it.
    static func chosenModel(_ model: AIConfig?) -> AIConfig? {
        guard let model,
              !model.aiVendor.rawValue.trimmingCharacters(in: .whitespaces).isEmpty,
              !model.model.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return model
    }
}

/// The context fields of one save; nil fields are left as stored, on the server and in the
/// local mirror.
struct ContextUpdate: Equatable {
    var snapshotsEnabled: Bool?
    var summarizeAtPercent: Int?
    var turnsPerSnapshot: Int?
    var snapshotSize: String?
    var rebuildEvery: Int?
    var snapshotModel: AIConfig?

    /// `preferences` with this update's fields written over it.
    func applied(to preferences: AIConfigPreferences?) -> AIConfigPreferences {
        var prefs = preferences ?? AIConfigPreferences()
        if let snapshotsEnabled { prefs.contextSnapshotsEnabled = snapshotsEnabled }
        if let summarizeAtPercent { prefs.contextSummarizeAtPercent = summarizeAtPercent }
        if let turnsPerSnapshot { prefs.contextTurnsPerSnapshot = turnsPerSnapshot }
        if let snapshotSize { prefs.contextSnapshotSize = snapshotSize }
        if let rebuildEvery { prefs.contextRebuildEvery = rebuildEvery }
        if let snapshotModel { prefs.contextSnapshotModel = snapshotModel }
        return prefs
    }

    /// The pending changes `self` holds, combined with `newer`'s.
    func merging(_ newer: ContextUpdate) -> ContextUpdate {
        ContextUpdate(
            snapshotsEnabled: newer.snapshotsEnabled ?? snapshotsEnabled,
            summarizeAtPercent: newer.summarizeAtPercent ?? summarizeAtPercent,
            turnsPerSnapshot: newer.turnsPerSnapshot ?? turnsPerSnapshot,
            snapshotSize: newer.snapshotSize ?? snapshotSize,
            rebuildEvery: newer.rebuildEvery ?? rebuildEvery,
            snapshotModel: newer.snapshotModel ?? snapshotModel
        )
    }

    /// The pending changes left once `done`'s save ends: a newer change to the same field
    /// keeps showing until its own save ends.
    func clearing(_ done: ContextUpdate) -> ContextUpdate {
        func left<T: Equatable>(_ value: T?, _ finished: T?) -> T? { finished != nil && value == finished ? nil : value }
        return ContextUpdate(
            snapshotsEnabled: left(snapshotsEnabled, done.snapshotsEnabled),
            summarizeAtPercent: left(summarizeAtPercent, done.summarizeAtPercent),
            turnsPerSnapshot: left(turnsPerSnapshot, done.turnsPerSnapshot),
            snapshotSize: left(snapshotSize, done.snapshotSize),
            rebuildEvery: left(rebuildEvery, done.rebuildEvery),
            snapshotModel: left(snapshotModel, done.snapshotModel)
        )
    }
}

extension SaveAIConfigPreferencesRequest.SavePreferences {
    /// These preferences carrying `context`'s fields; nil ones stay out of the request, so the
    /// server keeps their stored value.
    func with(_ context: ContextUpdate) -> Self {
        var copy = self
        copy.contextSnapshotsEnabled = context.snapshotsEnabled
        copy.contextSummarizeAtPercent = context.summarizeAtPercent
        copy.contextTurnsPerSnapshot = context.turnsPerSnapshot
        copy.contextSnapshotSize = context.snapshotSize
        copy.contextRebuildEvery = context.rebuildEvery
        copy.contextSnapshotModel = context.snapshotModel
        return copy
    }
}

// MARK: - Defaults › Context (ContextSettings.tsx)

/// How long conversations are kept within the model's window. A running snapshot summarizes
/// earlier turns; the user sets when it stands in for them, how often and how large it is, and
/// the model that writes it. A setting nobody changed shows its default, and each control saves
/// just its own field as soon as it changes, falling back to the stored value after a failed save.
struct ContextSettingsView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter

    @State private var pending = ContextUpdate()
    /// A vendor picked before its models arrived: shown, but saved only once a model is chosen.
    @State private var draftVendor: AIVendor?

    private struct Field: Identifiable {
        let id: String
        let label: String
        let text: String
        let value: String
        let options: [InputSelectWithHint.Option]
        let onChange: (String) -> Void
    }

    /// Vendors with a working key: the only ones a snapshot can run on.
    private var keyedVendors: [AIVendor] {
        auth.aiVendorAPIKeyStatusList.filter { $0.status == APIKeyStatus.valid }.map { AIVendor(rawValue: $0.aiVendor) }
    }

    var body: some View {
        let settings = ContextSettings(pending.applied(to: auth.aiConfigPreferences))
        let chosenVendor = settings.snapshotModel?.aiVendor
        let keyed = keyedVendors
        // A chosen model whose key has since gone stays listed, so the picker still shows it.
        let vendors = chosenVendor.map { keyed.contains($0) ? keyed : keyed + [$0] } ?? keyed
        let status = settings.enabled ? L("settingsPage.contextDefaults.on") : L("settingsPage.contextDefaults.off")
        SettingsCard(title: L("settingsPage.contextDefaults.card")) {
            ToggleRow(
                label: L("settingsPage.contextDefaults.snapshots"),
                description: L("settingsPage.contextDefaults.snapshotsText"),
                isOn: settings.enabled,
                disabled: pending.snapshotsEnabled != nil,
                identifier: "context-snapshots-switch"
            ) { checked in Task { await save(ContextUpdate(snapshotsEnabled: checked)) } }
            ForEach(fields(settings)) { field in
                VStack(alignment: .leading, spacing: 6) {
                    InputSelectWithHint(
                        hint: field.label,
                        value: field.value,
                        options: field.options,
                        stacked: true,
                        onChange: field.onChange
                    )
                    .accessibilityIdentifier("context-\(field.id)")
                    Text(field.text)
                        .webText(12)
                        .foregroundStyle(AppTheme.textMuted)
                }
                .padding(.top, 10)
                .overlay(alignment: .top) { Rectangle().fill(AppTheme.borderSubtle).frame(height: 1) }
            }
        }
        SettingsCard(title: L("settingsPage.contextDefaults.modelCard")) {
            Text(L("settingsPage.contextDefaults.modelText"))
                .webText(12)
                .foregroundStyle(AppTheme.textMuted)
            VendorModelSelect(
                vendor: draftVendor ?? chosenVendor,
                model: draftVendor == nil ? settings.snapshotModel?.model ?? "" : "",
                vendors: vendors,
                automaticLabel: L("settingsPage.contextDefaults.automatic"),
                pickFirstModel: false
            ) { vendor, model in
                changeModel(vendor: vendor, model: model, chosen: settings.snapshotModel)
            }
            if keyed.isEmpty {
                Text(L("settingsPage.contextDefaults.noKeys"))
                    .webText(12)
                    .foregroundStyle(AppTheme.textMuted)
            }
        }
        .accessibilityIdentifier("context-model-card")
        .settingsPage(
            status: status,
            knowledge: [
                KnowledgeItem(title: L("settingsPage.contextDefaults.whatTitle"), text: L("settingsPage.contextDefaults.whatText")),
                KnowledgeItem(title: L("settingsPage.contextDefaults.whenTitle"), text: L("settingsPage.contextDefaults.whenText")),
                KnowledgeItem(title: L("settingsPage.contextDefaults.runsTitle"), text: L("settingsPage.contextDefaults.runsText"))
            ]
        )
    }

    private static func withDefault(_ label: String, _ isDefault: Bool) -> String {
        isDefault ? L("settingsPage.contextDefaults.defaultValue", ["value": label]) : label
    }

    private func fields(_ settings: ContextSettings) -> [Field] {
        [
            Field(
                id: "summarize-at",
                label: L("settingsPage.contextDefaults.summarizeAt"),
                text: L("settingsPage.contextDefaults.summarizeAtText"),
                value: String(settings.summarizeAtPercent),
                options: ContextSettings.summarizeAtChoices.map { value in
                    .init(value: String(value), label: Self.withDefault(L("settingsPage.contextDefaults.percent", ["value": value]), value == ContextSettings.defaultSummarizeAt))
                },
                onChange: { value in Task { await save(ContextUpdate(summarizeAtPercent: Int(value))) } }
            ),
            Field(
                id: "turns",
                label: L("settingsPage.contextDefaults.turns"),
                text: L("settingsPage.contextDefaults.turnsText"),
                value: String(settings.turnsPerSnapshot),
                options: ContextSettings.turnsPerSnapshotRange.map { value in
                    .init(value: String(value), label: Self.withDefault(String(value), value == ContextSettings.defaultTurnsPerSnapshot))
                },
                onChange: { value in Task { await save(ContextUpdate(turnsPerSnapshot: Int(value))) } }
            ),
            Field(
                id: "size",
                label: L("settingsPage.contextDefaults.size"),
                text: L("settingsPage.contextDefaults.sizeText"),
                value: settings.snapshotSize.rawValue,
                options: ContextSettings.SnapshotSize.allCases.map { size in
                    .init(value: size.rawValue, label: Self.withDefault(size.label, size == ContextSettings.defaultSnapshotSize))
                },
                onChange: { value in Task { await save(ContextUpdate(snapshotSize: value)) } }
            ),
            Field(
                id: "rebuild",
                label: L("settingsPage.contextDefaults.rebuild"),
                text: L("settingsPage.contextDefaults.rebuildText"),
                value: String(settings.rebuildEvery),
                options: ContextSettings.rebuildEveryRange.map { count in
                    .init(value: String(count), label: Self.withDefault(L("settingsPage.contextDefaults.rebuildValue", ["count": count]), count == ContextSettings.defaultRebuildEvery))
                },
                onChange: { value in Task { await save(ContextUpdate(rebuildEvery: Int(value))) } }
            )
        ]
    }

    private func changeModel(vendor: AIVendor?, model: String, chosen: AIConfig?) {
        if let vendor, model.isEmpty {
            draftVendor = vendor
            return
        }
        draftVendor = nil
        if vendor == nil, chosen == nil { return }
        let pick = vendor.map { AIConfig(aiVendor: $0, model: model) } ?? ContextSettings.automatic
        Task { await save(ContextUpdate(snapshotModel: pick)) }
    }

    private func save(_ update: ContextUpdate) async {
        guard auth.isAuthenticated else {
            toasts.showToast(L("settingsPage.contextDefaults.loginFirstToast"))
            return
        }
        pending = pending.merging(update)
        defer { pending = pending.clearing(update) }
        do {
            let token = try await auth.getAccessTokenSilently()
            try await SaveAIConfigService.savePreferences(token: token, context: update)
            auth.mergePreferences(context: update)
        } catch {
            let message = error.localizedDescription
            toasts.showToast(message.isEmpty ? L("settingsPage.contextDefaults.saveErrorToast") : message)
        }
    }
}
