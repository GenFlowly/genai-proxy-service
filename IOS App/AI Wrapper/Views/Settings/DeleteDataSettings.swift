import SwiftUI
import Combine

// MARK: - Settings dialogs

/// The confirmation dialogs Settings pages open. A page's content scrolls, so the page frame
/// presents them over the full screen, as the web's `position: fixed` modals cover the viewport.
enum SettingsDialog: Equatable {
    case deleteFacts, deleteIndex, deleteKeys, deleteAccount
}

@MainActor
final class SettingsDialogCenter: ObservableObject {
    @Published var active: SettingsDialog?

    func open(_ dialog: SettingsDialog) {
        active = dialog
    }
}

struct SettingsDialogOverlay: View {
    @EnvironmentObject var dialogs: SettingsDialogCenter

    var body: some View {
        Group {
            switch dialogs.active {
            case .deleteFacts: DeleteFactsDialog()
            case .deleteIndex: DeleteIndexDialog()
            case .deleteKeys: DeleteKeysDialog()
            case .deleteAccount: DeleteAccountDialog()
            case nil: EmptyView()
            }
        }
        .animation(.easeOut(duration: 0.3), value: dialogs.active)
    }
}

// MARK: - Profile › Delete your data (DeleteDataSettings.tsx)

/// Every delete in Settings: learned facts, indexed chats, keys and connections and the account. The one of the keys is
/// always there: without a provider's key a database, a tool's key or a connection can still be stored. Each asks first; the account needs DELETE typed. Deleting
/// clears our servers only.
struct DeleteDataSettingsView: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var dialogs: SettingsDialogCenter

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SettingsCard(title: L("settingsPage.deleteData.factsCard")) {
                SettingsRow(label: L("settingsPage.deleteData.factsRow"), description: L("settingsPage.deleteData.factsText")) {
                    deleteButton(L("settingsPage.deleteData.factsButton"), identifier: "delete-facts-button") { dialogs.open(.deleteFacts) }
                }
            }
            SettingsCard(title: L("settingsPage.deleteData.indexCard")) {
                SettingsRow(label: L("settingsPage.deleteData.indexRow"), description: L("settingsPage.deleteData.indexText")) {
                    deleteButton(L("settingsPage.deleteData.indexButton"), identifier: "delete-index-button") { dialogs.open(.deleteIndex) }
                }
            }
            SettingsCard(title: L("settingsPage.deleteData.keysCard")) {
                SettingsRow(label: L("settingsPage.deleteData.keysRow"), description: L("settingsPage.deleteData.keysRowText")) {
                    deleteButton(L("settingsPage.deleteData.keysButton"), identifier: "delete-keys-button") { dialogs.open(.deleteKeys) }
                }
            }
            SettingsCard(title: L("settingsPage.deleteData.accountCard"), danger: true) {
                SettingsRow(label: L("settingsPage.deleteData.accountRow"), description: L("settingsPage.deleteData.accountIntro")) {
                    deleteButton(L("settingsPage.deleteData.accountButton"), identifier: "delete-account-button") { dialogs.open(.deleteAccount) }
                } extra: {
                    SettingsBulletList(items: AccountDeletion.items(ownKeys: auth.hasOwnKeys), fontSize: 13, lineHeight: 19.5, color: AppTheme.textMuted)
                        .padding(.top, 4)
                }
            }
        }
        .settingsPage(knowledge: [KnowledgeItem(title: L("settingsPage.deleteData.keysTitle"), text: L("settingsPage.deleteData.keysText")),
                                  KnowledgeItem(title: L("settingsPage.deleteData.accountTitle"), text: L("settingsPage.deleteData.accountText"))]
            + (auth.hasOwnKeys ? [KnowledgeItem(title: L("settingsPage.deleteData.providersTitle"), text: L("settingsPage.deleteData.providersText"))] : []))
    }

    private func deleteButton(_ label: String, identifier: String, action: @escaping () -> Void) -> some View {
        PillButton(label: label, style: .danger, size: .lg, fullWidth: true, action: action)
            .accessibilityIdentifier(identifier)
    }
}

/// What deleting the account removes.
enum AccountDeletion {
    static func items(ownKeys: Bool) -> [String] {
        [L("settingsPage.deleteData.accountConversations"), L("settingsPage.deleteData.accountContent")]
            + (ownKeys ? [L("settingsPage.deleteData.accountKeys"), L("settingsPage.deleteData.accountVectors")] : [])
    }
}

/// A `<ul>` with `padding-left: 18px` and discs.
struct SettingsBulletList: View {
    let items: [String]
    let fontSize: CGFloat
    let lineHeight: CGFloat
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(items, id: \.self) { item in
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text("•")
                        .webText(fontSize, lineHeight: lineHeight)
                        // The list's indent grows with its text.
                        .frame(width: DSFont.scaledSize(18), alignment: .center)
                        .accessibilityHidden(true)
                    Text(item)
                        .webText(fontSize, lineHeight: lineHeight)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .foregroundStyle(color)
            }
        }
    }
}

// MARK: - Dialogs

/// `.dialogText` / `.dialogError` / `.dialogActions` on the library Modal.
struct SettingsConfirmDialog<Message: View>: View {
    let title: String
    let confirmLabel: String
    var danger = true
    var busy = false
    var confirmDisabled = false
    var error: String?
    var identifier: String
    let onClose: () -> Void
    let onConfirm: () -> Void
    @ViewBuilder var message: Message

    var body: some View {
        WebModal(title: title, maxWidth: 448, onClose: { if !busy { onClose() } }) {
            VStack(alignment: .leading, spacing: 0) {
                message
                if let error {
                    Text(error)
                        .webText(13)
                        .foregroundStyle(AppTheme.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.bottom, 12)
                        .accessibilityIdentifier("delete-data-dialog-error")
                }
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    PillButton(label: L("settingsPage.profileSettings.deleteData.cancel"), style: .secondary, disabled: busy, action: onClose)
                    PillButton(label: confirmLabel, style: danger ? .danger : .primary, disabled: busy || confirmDisabled, action: onConfirm)
                        .accessibilityIdentifier("\(identifier)-confirm")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(identifier)
        }
    }
}

struct SettingsDialogText: View {
    let text: String

    var body: some View {
        Text(text)
            .webText(14, lineHeight: 21)
            .foregroundStyle(AppTheme.textPrimary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, 12)
    }
}

/// TypedConfirmDialog.tsx: the message, a field the word must be typed into, then the actions.
struct TypedConfirmDialog<Message: View>: View {
    let title: String
    let confirmWord: String
    let inputLabel: String
    let confirmLabel: String
    var danger = true
    var busy = false
    var identifier: String
    let onClose: () -> Void
    let onConfirm: () -> Void
    @ViewBuilder var message: Message

    @State private var typed = ""
    @FocusState private var focused: Bool

    var body: some View {
        WebModal(title: title, maxWidth: 448, onClose: { if !busy { onClose() } }) {
            VStack(alignment: .leading, spacing: 14) {
                message
                    .webText(14, lineHeight: 21)
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 6) {
                    Text(inputLabel)
                        .webText(13, 500)
                        .foregroundStyle(AppTheme.textPrimary)
                    TextField("", text: $typed)
                        .focused($focused)
                        .font(DSFont.arial(16))
                        .kerning(0.64)
                        .foregroundStyle(AppTheme.textPrimary)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .disabled(busy)
                        .padding(.horizontal, 13)
                        .frame(height: 42)
                        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(focused ? AppTheme.primary : AppTheme.border, lineWidth: 1))
                        .accessibilityLabel(inputLabel)
                        .accessibilityIdentifier("\(identifier)-input")
                }
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    PillButton(label: L("settingsPage.profileSettings.deleteData.cancel"), style: .secondary, disabled: busy, action: onClose)
                        .accessibilityIdentifier("\(identifier)-cancel")
                    PillButton(label: confirmLabel, style: danger ? .danger : .primary, disabled: busy || typed != confirmWord, action: onConfirm)
                        .accessibilityIdentifier("\(identifier)-confirm")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(identifier)
        }
    }
}

/// Runs one delete from a dialog: closes it and toasts what `done` gives on success, keeps it open with the error otherwise.
@MainActor
private func runDelete<Answer>(
    auth: AuthStore,
    dialogs: SettingsDialogCenter,
    toasts: ToastCenter,
    busy: Binding<Bool>,
    errorText: Binding<String?>,
    failure: (Error) -> String,
    _ delete: (String) async throws -> Answer,
    done: (Answer) -> String?
) async {
    guard auth.isAuthenticated else {
        errorText.wrappedValue = L("settingsPage.profileSettings.deleteData.loginFirst")
        return
    }
    busy.wrappedValue = true
    defer { busy.wrappedValue = false }
    guard let answer = await auth.ask(delete) else { return }
    do {
        let message = done(try answer.get())
        dialogs.active = nil
        if let message { toasts.showToast(message) }
    } catch {
        AppObservability.capture(error, context: ["where": "settingsDelete"])
        errorText.wrappedValue = failure(error)
    }
}

struct DeleteFactsDialog: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter
    @EnvironmentObject var memories: MemoriesStore
    @EnvironmentObject var dialogs: SettingsDialogCenter
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        SettingsConfirmDialog(
            title: L("settingsPage.learnedFacts.deleteAllTitle"),
            confirmLabel: busy ? L("settingsPage.profileSettings.deleteData.deleting") : L("settingsPage.learnedFacts.deleteAllConfirmButton"),
            busy: busy,
            error: error,
            identifier: "delete-facts",
            onClose: { dialogs.active = nil },
            onConfirm: { Task { await delete() } }
        ) {
            SettingsDialogText(text: L("settingsPage.learnedFacts.deleteAllConfirm"))
        }
    }

    private func delete() async {
        await runDelete(auth: auth, dialogs: dialogs, toasts: toasts, busy: $busy, errorText: $error, failure: { $0.changeFailure(L("settingsPage.learnedFacts.deleteErrorToast")) }) {
            try await LearnedFactsService.deleteAll(token: $0)
        } done: { deleted in
            memories.memories = []
            if let customerId = auth.customerId {
                CacheStore.shared.write([CustomerMemory](), key: StorageSuffix.customerKey(customerId, StorageSuffix.memories))
            }
            return L("settingsPage.learnedFacts.deletedToast", ["count": deleted])
        }
    }
}

struct DeleteIndexDialog: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var toasts: ToastCenter
    @EnvironmentObject var dialogs: SettingsDialogCenter
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        SettingsConfirmDialog(
            title: L("settingsPage.chatIndexing.deleteTitle"),
            confirmLabel: busy ? L("settingsPage.profileSettings.deleteData.deleting") : L("settingsPage.chatIndexing.deleteConfirmButton"),
            busy: busy,
            error: error,
            identifier: "delete-index",
            onClose: { dialogs.active = nil },
            onConfirm: { Task { await delete() } }
        ) {
            SettingsDialogText(text: L("settingsPage.chatIndexing.deleteConfirm"))
        }
    }

    private func delete() async {
        await runDelete(auth: auth, dialogs: dialogs, toasts: toasts, busy: $busy, errorText: $error, failure: { $0.changeFailure(L("settingsPage.chatIndexing.deleteErrorToast")) }) {
            try await ChatIndexingService.deleteIndexedChats(token: $0)
        } done: { _ in L("settingsPage.chatIndexing.deletedToast") }
    }
}

struct DeleteKeysDialog: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var ai: AIStore
    @EnvironmentObject var toasts: ToastCenter
    @EnvironmentObject var dialogs: SettingsDialogCenter
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        SettingsConfirmDialog(
            title: L("settingsPage.profileSettings.deleteData.keysConfirmTitle"),
            confirmLabel: busy ? L("settingsPage.profileSettings.deleteData.deleting") : L("settingsPage.profileSettings.deleteData.keysConfirmButton"),
            busy: busy,
            error: error,
            identifier: "delete-keys",
            onClose: { dialogs.active = nil },
            onConfirm: { Task { await delete() } }
        ) {
            SettingsDialogText(text: L("settingsPage.profileSettings.deleteData.keysConfirmBody"))
        }
    }

    private func delete() async {
        await runDelete(auth: auth, dialogs: dialogs, toasts: toasts, busy: $busy, errorText: $error, failure: { $0.keyFailure(L("settingsPage.profileSettings.deleteData.keysError")) }) {
            try await AccountService.deleteAllCredentials(token: $0, customerId: auth.customerId)
        } done: { count, removal in
            ai.modelsByVendor = [:]
            auth.keysWereRemoved(removal)
            if let notice = removal.noticeOfAll {
                toasts.showToast(notice, duration: KeyRemoval.noticeDuration)
                return nil
            }
            return count > 0
                ? L("settingsPage.profileSettings.deleteData.keysDeleted", ["count": count])
                : L("settingsPage.profileSettings.deleteData.keysDeletedNone")
        }
        // Some may be gone all the same: the pages show what is stored.
        if error != nil { auth.keysWereRemoved(nil) }
    }
}

struct DeleteAccountDialog: View {
    @EnvironmentObject var auth: AuthStore
    @EnvironmentObject var dialogs: SettingsDialogCenter
    @State private var busy = false
    @State private var error: String?
    /// What the server says the deletion can't do, shown before signing out.
    @State private var notices: [String] = []

    private static let word = DeleteAccountRequest.confirmationWord

    var body: some View {
        if notices.isEmpty { confirm } else { noticesView }
    }

    private var noticesView: some View {
        WebModal(title: L("settingsPage.profileSettings.deleteData.accountTitle"), maxWidth: 448, onClose: signOut) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(notices, id: \.self) { SettingsDialogText(text: $0) }
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    PillButton(label: L("settingsPage.nav.logout"), style: .primary, action: signOut)
                        .accessibilityIdentifier("delete-account-notices-sign-out")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("delete-account-notices")
        }
    }

    private func signOut() {
        dialogs.active = nil
        auth.logout()
    }

    private var confirm: some View {
        TypedConfirmDialog(
            title: L("settingsPage.profileSettings.deleteData.accountConfirmTitle"),
            confirmWord: Self.word,
            inputLabel: L("settingsPage.profileSettings.deleteData.accountConfirmPrompt", ["word": Self.word]),
            confirmLabel: busy ? L("settingsPage.profileSettings.deleteData.deleting") : L("settingsPage.profileSettings.deleteData.accountConfirmButton"),
            busy: busy,
            identifier: "delete-account-dialog",
            onClose: { dialogs.active = nil },
            onConfirm: { Task { await delete() } }
        ) {
            VStack(alignment: .leading, spacing: 6) {
                Text(L("settingsPage.deleteData.accountIntro"))
                SettingsBulletList(items: AccountDeletion.items(ownKeys: auth.hasOwnKeys), fontSize: 14, lineHeight: 21, color: AppTheme.textPrimary)
                if let error {
                    Text(error)
                        .webText(13)
                        .foregroundStyle(AppTheme.danger)
                        .accessibilityIdentifier("delete-data-dialog-error")
                }
            }
        }
    }

    private func delete() async {
        guard auth.isAuthenticated else {
            error = L("settingsPage.profileSettings.deleteData.loginFirst")
            return
        }
        busy = true
        guard let answer = await auth.ask({ try await AccountService.deleteAccount(token: $0) }) else { return }
        do {
            let shown = try answer.get()
                .map { serverMessageText($0) }
                .filter { !$0.isEmpty }
            if shown.isEmpty { return signOut() }
            notices = shown
            busy = false
        } catch {
            AppObservability.capture(error, context: ["where": "deleteAccount"])
            self.error = error.changeFailure(L("settingsPage.profileSettings.deleteData.accountError"))
            busy = false
        }
    }
}
