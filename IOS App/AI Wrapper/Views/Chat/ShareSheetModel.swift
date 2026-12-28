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
    /// be sent, gives way. A person whose access is changed again meanwhile is left to that change. Access is taken away
    /// before any is given, and what fails doesn't keep the rest from being done. `onSaved` hears that all of it was, and
    /// whether somebody has access now.
    func save(auth: AuthStore, toasts: ToastCenter, onClose: () -> Void, onSaved: (Bool) -> Void) async {
        let given: [SearchUserResponse]
        switch mode {
        case .privateMode: given = []
        case .publicMode: given = [SearchUserResponse(customerId: PublicShare.customerId, name: nil, username: "Public", picture: nil, role: "VIEW")]
        case .specific: given = selectedUsers
        }
        let removed = initialUsers.filter { initial in !given.contains { $0.customerId == initial.customerId } }
        let steps = removed.map { Step(user: $0, kind: .remove) } + given.compactMap { user in
            guard let before = initialUsers.first(where: { $0.customerId == user.customerId }) else { return Step(user: user, kind: .add) }
            return before.roleOrView == user.roleOrView ? nil : Step(user: user, kind: .changeRole)
        }
        let access = { [item] (user: SearchUserResponse) in ChangeOrder.Thing.access(item, customerId: user.customerId) }
        let change = APIClient.transport.changes.begin([.sharing(item)] + (given + removed).map(access))

        let session = auth.session
        isSaving = true
        defer { isSaving = false }
        guard let token = try? await auth.getAccessTokenSilently() else { return }
        var failures: [Failure] = []
        for step in steps where change.isNewest(of: access(step.user)) {
            let wasOnline = APIClient.transport.isOnline()
            do {
                switch step.kind {
                case .remove: try await SharingService.unshare(token: token, item: item, customerId: step.user.customerId)
                case .add, .changeRole: try await SharingService.share(token: token, item: item, customerId: step.user.customerId, role: step.user.roleOrView)
                }
            } catch where error.isReplaced {
            } catch {
                failures.append(Failure(step: step, error: error, mayBeDone: error.mayBeDone && !APIClient.neverLeft(wasOnline: wasOnline)))
            }
        }
        guard session == auth.session else { return }
        if !failures.isEmpty {
            toasts.showToast(Self.text(failures), duration: 8)
        } else if change.isNewest(of: .sharing(item)) {
            onSaved(!given.isEmpty)
        }
        if isOpen { onClose() }
    }

    private struct Step {
        enum Kind: String, CaseIterable { case remove = "notRemoved", add = "notAdded", changeRole = "roleNotChanged" }
        let user: SearchUserResponse
        let kind: Kind
    }

    private struct Failure {
        let step: Step
        let error: Error
        let mayBeDone: Bool
    }

    /// Whom each part of the save didn't work for, why when that is theirs to know, and whether it may have worked after all.
    private static func text(_ failures: [Failure]) -> String {
        var lines = Step.Kind.allCases.compactMap { kind -> String? in
            let names = failures.filter { $0.step.kind == kind }.map { failure in
                failure.step.user.customerId == PublicShare.customerId ? L("common.shareModal.publicAccess") : "@\(failure.step.user.username)"
            }
            return names.isEmpty ? nil : L("common.shareModal.\(kind.rawValue)", ["names": names.joined(separator: ", ")])
        }
        for refusal in [ModerationRefusal.blocked, .contentBlocked] where failures.contains(where: { ModerationRefusal(error: $0.error) == refusal }) {
            lines.append(refusal.shareMessage)
        }
        if failures.contains(where: \.mayBeDone) { lines.append(L("common.shareModal.mayBeDone")) }
        return lines.joined(separator: " ")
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

private extension SearchUserResponse {
    var roleOrView: String { role ?? "VIEW" }
}
