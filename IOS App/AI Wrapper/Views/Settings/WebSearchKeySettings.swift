import Combine
import SwiftUI

// MARK: - BYOK › Web Search API Key (WebSearchToolSettings.tsx)

/// The Tavily key the built-in web_search tool runs on, and how many searches it may run per
/// message. The limit's name, bounds and default match the proxy's validation and the
/// retrieval-server's tool executor.
struct WebSearchKeySettingsView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var router: AppRouter
    @EnvironmentObject var toasts: ToastCenter

    @StateObject private var model = WebSearchKeyModel()

    static func parseLimit(_ raw: String) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.allSatisfy(\.isNumber), let value = Int(trimmed), (1...20).contains(value) else { return nil }
        return value
    }

    var body: some View {
        let busy = model.busy, connected = model.connected
        let pillText = connected ? L("settingsPage.toolsSettings.builtInKeySetPill") : L("settingsPage.toolsSettings.builtInKeyNotSetPill")
        VStack(alignment: .leading, spacing: 12) {
            SettingsCard(title: L("settingsPage.toolsSettings.builtInWebSearchLabel")) {
                if model.loaded { StatusPill(kind: connected ? .ok : .unset, text: pillText) }
            } content: {
                VStack(spacing: 10) {
                    InputTextWithHint(
                        hint: L("settingsPage.toolsSettings.builtInKeyHint"),
                        placeholder: connected ? L("settingsPage.toolsSettings.builtInKeyReplacePlaceholder") : L("settingsPage.toolsSettings.builtInKeyPlaceholder"),
                        text: $model.keyInput,
                        isSecure: true,
                        disabled: busy,
                        stacked: true
                    )
                    .accessibilityIdentifier("web-search-credential-key-input")
                    PillButton(
                        label: busy ? L("settingsPage.toolsSettings.savingLabel") : L("settingsPage.toolsSettings.builtInSaveKey"),
                        icon: "save-icon",
                        size: .lg,
                        disabled: busy || model.keyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        fullWidth: true
                    ) { Task { await model.saveKey(auth: auth, toasts: toasts) } }
                    .accessibilityIdentifier("web-search-credential-save")
                    if connected {
                        PillButton(label: L("settingsPage.toolsSettings.builtInRemoveKey"), style: .secondary, size: .lg, disabled: busy, fullWidth: true) {
                            model.confirmRemove = true
                        }
                        .accessibilityIdentifier("web-search-credential-remove")
                    }
                }
            }
            .accessibilityIdentifier("web-search-credential")

            SettingsCard(title: L("settingsPage.toolsSettings.builtInSearchLimitHint"), hint: L("settingsPage.webSearchKey.limitRange")) {
                VStack(spacing: 10) {
                    InputTextWithHint(
                        hint: L("settingsPage.toolsSettings.builtInSearchLimitHint"),
                        text: $model.limitInput,
                        disabled: busy,
                        keyboard: .numberPad,
                        stacked: true
                    )
                    .accessibilityIdentifier("web-search-limit-input")
                    PillButton(
                        label: busy ? L("settingsPage.toolsSettings.savingLabel") : L("settingsPage.toolsSettings.builtInSearchLimitSave"),
                        icon: "save-icon",
                        size: .lg,
                        disabled: busy || model.limitValue == nil || model.limitValue == model.storedLimit,
                        fullWidth: true
                    ) { Task { await model.saveLimit(auth: auth, toasts: toasts) } }
                    .accessibilityIdentifier("web-search-limit-save")
                }
            }

            SettingsCard(title: L("settingsPage.webSearchKey.related")) {
                SettingsRow(label: L("settingsPage.webSearchKey.usageLink"), stack: false) {
                    SettingsLink(text: L("settingsPage.nav.usage")) { router.navigate(.settings(.usageWebSearch)) }
                }
            }
        }
        .settingsPage(
            status: model.loaded ? pillText : nil,
            knowledge: [
                KnowledgeItem(title: L("settingsPage.webSearchKey.forTitle"), text: L("settingsPage.webSearchKey.forText")),
                KnowledgeItem(title: L("settingsPage.webSearchKey.usageTitle"), text: L("settingsPage.webSearchKey.usageText")),
                KnowledgeItem(title: L("settingsPage.webSearchKey.whereTitle"), text: L("settingsPage.webSearchKey.whereText"))
            ]
        )
        .settingsDialog(isPresented: model.confirmRemove) {
                SettingsConfirmDialog(
                    title: L("settingsPage.webSearchKey.removeTitle"),
                    confirmLabel: L("settingsPage.toolsSettings.builtInRemoveKey"),
                    busy: busy,
                    identifier: "web-search-credential-remove",
                    onClose: { model.confirmRemove = false },
                    onConfirm: { Task { await model.remove(auth: auth, toasts: toasts) } }
                ) {
                    SettingsDialogText(text: L("settingsPage.toolsSettings.builtInRemoveConfirm"))
                }
        }
        .task { await model.load(auth: auth, toasts: toasts) }
    }
}

/// What the page shows of the stored key, and its changes.
@MainActor
final class WebSearchKeyModel: ObservableObject {
    private static let toolType = "WEB_SEARCH"
    private static let authType = "api_key"
    private static let maxSearchesSetting = "max_searches_per_turn"

    @Published private var status: ToolCredentialStatus?
    @Published private(set) var loaded = false
    @Published private(set) var busy = false
    @Published var keyInput = ""
    @Published var limitInput = "5"
    @Published var confirmRemove = false

    var connected: Bool { status?.connected == true }
    var storedLimit: Int { WebSearchKeySettingsView.parseLimit(status?.settings?[Self.maxSearchesSetting] ?? "") ?? 5 }
    var limitValue: Int? { WebSearchKeySettingsView.parseLimit(limitInput) }

    private func errorText(_ error: Error) -> String {
        let text = error.localizedDescription
        return text.isEmpty ? L("settingsPage.toolsSettings.builtInGenericError") : text
    }

    private func show(_ stored: ToolCredentialStatus?) {
        status = stored
        limitInput = String(storedLimit)
        loaded = true
    }

    func load(auth: AuthStore, toasts: ToastCenter) async {
        do {
            let token = try await auth.getAccessTokenSilently()
            show(try await ToolsService.getCredentialStatuses(token: token).first { $0.toolType == Self.toolType })
        } catch {
            toasts.showToast(errorText(error))
        }
    }

    private func store(_ request: StoreToolCredentialsRequest, done: String, auth: AuthStore, toasts: ToastCenter) async -> Bool {
        busy = true
        defer { busy = false }
        do {
            guard let saved = await auth.ask({
                try await ToolsService.storeCredentials(token: $0, customerId: auth.customerId, request: request, name: L("settingsPage.toolsSettings.builtInWebSearchLabel"))
            }) else { return false }
            show(try saved.get())
            toasts.showToast(done)
            return true
        } catch {
            toasts.showToast(errorText(error))
            return false
        }
    }

    func saveKey(auth: AuthStore, toasts: ToastCenter) async {
        let key = keyInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            toasts.showToast(L("settingsPage.toolsSettings.builtInKeyEmptyToast"))
            return
        }
        let request = StoreToolCredentialsRequest(toolType: Self.toolType, authType: Self.authType, credentials: ["api_key": key])
        if await store(request, done: L("settingsPage.toolsSettings.builtInKeySavedToast"), auth: auth, toasts: toasts) { keyInput = "" }
    }

    func saveLimit(auth: AuthStore, toasts: ToastCenter) async {
        guard let limitValue else {
            toasts.showToast(L("settingsPage.toolsSettings.builtInSearchLimitInvalidToast"))
            return
        }
        // Settings only: the stored key is left untouched.
        let request = StoreToolCredentialsRequest(toolType: Self.toolType, authType: Self.authType, settings: [Self.maxSearchesSetting: String(limitValue)])
        _ = await store(request, done: L("settingsPage.toolsSettings.builtInSearchLimitSavedToast"), auth: auth, toasts: toasts)
    }

    func remove(auth: AuthStore, toasts: ToastCenter) async {
        busy = true
        defer { busy = false }
        do {
            guard let removed = await auth.ask({ try await ToolsService.deleteCredentials(token: $0, toolType: Self.toolType) }) else { return }
            let removal = try removed.get()
            show(nil)
            confirmRemove = false
            guard let notice = removal.notice else { return toasts.showToast(L("settingsPage.toolsSettings.builtInKeyRemovedToast")) }
            toasts.showToast(notice, duration: KeyRemoval.noticeDuration)
            await load(auth: auth, toasts: toasts)
        } catch {
            toasts.showToast(errorText(error))
        }
    }
}
