import Combine
import Foundation

/// Who has access to an item, as the share sheet shows it, and what it saves.
@MainActor
final class ShareSheetModel: ObservableObject {
    enum VisibilityMode { case privateMode, publicMode, specific }
    /// Nothing is said of who has access, and nothing saved, before the list of them is there.
    enum Phase { case loading, failed, loaded }

    let item: SharedItem
    @Published var mode: VisibilityMode = .privateMode
    @Published var selectedUsers: [SearchUserResponse] = []
    @Published private(set) var phase = Phase.loading
    @Published private(set) var isSaving = false
    @Published private(set) var isBlocking = false
    /// Whether the sheet of this model is the one on screen. A save that ends later has none to close.
    var isOpen = false
    private var initialUsers: [SearchUserResponse] = []

    init(item: SharedItem) { self.item = item }

    func load(auth: AuthStore) async {
        guard phase != .loaded else { return }
        phase = .loading
        do {
            if !item.entityId.isEmpty { show(try await SharingService.users(token: try await auth.getAccessTokenSilently(), item: item)) }
            phase = .loaded
        } catch {
            phase = .failed
        }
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
        guard phase == .loaded else { return }
        let given: [SearchUserResponse]
        switch mode {
        case .privateMode: given = []
        case .publicMode: given = [SearchUserResponse(customerId: PublicShare.customerId, name: nil, username: "Public", picture: nil, role: "VIEW")]
        case .specific: given = selectedUsers
        }
        let removed = initialUsers.filter { initial in !given.contains { $0.customerId == initial.customerId } }
        let steps = removed.map { Step(user: $0, isRemoval: true) } + given.filter { user in
            !initialUsers.contains { $0.customerId == user.customerId && $0.roleOrView == user.roleOrView }
        }.map { Step(user: $0, isRemoval: false) }
        let session = auth.session
        isSaving = true
        defer { isSaving = false }
        let token: String
        do {
            token = try await auth.getAccessTokenSilently()
        } catch Auth0Service.AuthError.loginRequired {
            toasts.showToast(L("conversation.conversationHeader.shareSettingsUpdateFailed"))
            if isOpen { onClose() }
            return
        } catch {
            toasts.showToast(L("conversation.openFailure.noToken"))
            return
        }
        let access = { [item] (user: SearchUserResponse) in ChangeOrder.Thing.access(item, customerId: user.customerId) }
        let change = APIClient.transport.changes.begin([.sharing(item)] + (given + removed).map(access))
        var failures: [Failure] = []
        for step in steps where change.isNewest(of: access(step.user)) {
            let wasOnline = APIClient.transport.isOnline()
            do {
                if step.isRemoval {
                    try await SharingService.unshare(token: token, item: item, customerId: step.user.customerId)
                } else {
                    try await SharingService.share(token: token, item: item, customerId: step.user.customerId, role: step.user.roleOrView)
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
        let user: SearchUserResponse
        let isRemoval: Bool
    }

    private struct Failure {
        let step: Step
        let error: Error
        let mayBeDone: Bool

        var name: String {
            step.user.customerId == PublicShare.customerId ? L("common.shareFailure.everyone") : "@\(step.user.username)"
        }

        /// The server's, when it has one for a person to read.
        var reason: String {
            if mayBeDone { return "" }
            if let refusal = ModerationRefusal(error: error) { return refusal.shareMessage }
            guard let body = (error as? APIError)?.body, let message = ServerMessage(body: body), message.code != nil else { return "" }
            return serverMessageText(message)
        }
    }

    /// Whose access the save didn't change, those who can still open the item first, and each reason after those it is for. A
    /// change whose answer was lost may have been made.
    private static func text(_ failures: [Failure]) -> String {
        let sentences = [(true, false, "canStillOpen"), (true, true, "mayStillOpen"), (false, false, "notSaved"), (false, true, "mayNotBeSaved")]
        var reasons: [String] = []
        for failure in failures where !reasons.contains(failure.reason) { reasons.append(failure.reason) }
        return reasons.flatMap { reason in
            sentences.map { isRemoval, mayBeDone, key in
                let names = failures.filter { $0.reason == reason && $0.step.isRemoval == isRemoval && $0.mayBeDone == mayBeDone }.map(\.name)
                return names.isEmpty ? "" : L("common.shareFailure.\(key)", ["names": names.joined(separator: ", ")])
            } + [reason]
        }.filter { !$0.isEmpty }.joined(separator: " ")
    }

    func block(_ user: SearchUserResponse, auth: AuthStore, toasts: ToastCenter) async {
        isBlocking = true
        defer { isBlocking = false }
        guard let answer = await auth.ask({ try await ModerationService.block(token: $0, customerId: user.customerId) }) else { return }
        do {
            try answer.get()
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
