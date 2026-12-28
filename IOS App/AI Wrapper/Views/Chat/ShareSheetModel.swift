import Combine
import Foundation

/// Who has access to an item, as the share sheet shows it, and what it saves.
@MainActor
final class ShareSheetModel: ObservableObject {
    enum VisibilityMode { case privateMode, publicMode, specific }

    let item: SharedItem
    @Published var mode: VisibilityMode = .privateMode
    @Published var selectedUsers: [SearchUserResponse] = []
    @Published private(set) var isLoading = true
    @Published private(set) var isSaving = false
    @Published private(set) var isBlocking = false
    /// Whether the sheet of this model is the one on screen. A save that ends later has none to close.
    var isOpen = false
    private var initialUsers: [SearchUserResponse] = []

    init(item: SharedItem) { self.item = item }

    func load(auth: AuthStore) async {
        defer { isLoading = false }
        guard !item.entityId.isEmpty, let token = try? await auth.getAccessTokenSilently() else { return }
        show((try? await SharingService.users(token: token, item: item)) ?? [])
    }

    private func show(_ users: [SearchUserResponse]) {
        initialUsers = users
        selectedUsers = users.filter { $0.customerId != PublicShare.customerId }
        mode = selectedUsers.count < users.count ? .publicMode : users.isEmpty ? .privateMode : .specific
    }

    /// The people of the sheet are the item's from now on: an older change of anyone's access, also one that still waits to
    /// be sent, gives way. A person whose access is changed again meanwhile is left to that change. `onSaved` hears whether
    /// somebody has access now.
    func save(auth: AuthStore, toasts: ToastCenter, onClose: () -> Void, onSaved: (Bool) -> Void) async {
        let given: [SearchUserResponse]
        switch mode {
        case .privateMode: given = []
        case .publicMode: given = [SearchUserResponse(customerId: PublicShare.customerId, name: nil, username: "Public", picture: nil, role: "VIEW")]
        case .specific: given = selectedUsers
        }
        let removed = initialUsers.filter { initial in !given.contains { $0.customerId == initial.customerId } }
        let access = { [item] (user: SearchUserResponse) in ChangeOrder.Thing.access(item, customerId: user.customerId) }
        let change = APIClient.transport.changes.begin([.sharing(item)] + (given + removed).map(access))

        isSaving = true
        defer { isSaving = false }
        guard let token = try? await auth.getAccessTokenSilently() else { return }
        do {
            for user in given where change.isNewest(of: access(user)) {
                try await unlessReplaced { try await SharingService.share(token: token, item: item, customerId: user.customerId, role: user.role ?? "VIEW") }
            }
            for user in removed where change.isNewest(of: access(user)) {
                try await unlessReplaced { try await SharingService.unshare(token: token, item: item, customerId: user.customerId) }
            }
            if change.isNewest(of: .sharing(item)) { onSaved(!given.isEmpty) }
        } catch {
            toasts.showToast(ModerationRefusal(error: error)?.shareMessage ?? error.changeFailure(L("conversation.conversationHeader.shareSettingsUpdateFailed")))
        }
        if isOpen { onClose() }
    }

    private func unlessReplaced(_ make: () async throws -> Void) async throws {
        do { try await make() } catch where error.isReplaced {}
    }

    func block(_ user: SearchUserResponse, auth: AuthStore, toasts: ToastCenter) async {
        isBlocking = true
        defer { isBlocking = false }
        do {
            let token = try await auth.getAccessTokenSilently()
            try await ModerationService.block(token: token, customerId: user.customerId)
            selectedUsers.removeAll { $0.customerId == user.customerId }
            initialUsers.removeAll { $0.customerId == user.customerId }
            toasts.showToast(L("common.shareModal.blocked", ["name": "@\(user.username)"]))
        } catch where error.isReplaced {
        } catch {
            toasts.showToast(L("common.shareModal.blockFailed", ["name": "@\(user.username)"]))
        }
    }

    func add(_ user: SearchUserResponse) {
        guard !selectedUsers.contains(where: { $0.customerId == user.customerId }) else { return }
        var added = user
        added.role = "VIEW"
        selectedUsers.append(added)
    }

    func setRole(_ user: SearchUserResponse, _ role: String) {
        if let index = selectedUsers.firstIndex(where: { $0.customerId == user.customerId }) { selectedUsers[index].role = role }
    }
}
