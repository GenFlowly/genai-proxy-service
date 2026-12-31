import Combine
import Foundation

/// Who has access to an item, as the share sheet shows it, and what it saves.
@MainActor
final class ShareSheetModel: ObservableObject {
    enum VisibilityMode { case privateMode, publicMode, specific }
    /// Nothing is said of who has access, and nothing saved, before the list of them is there.
    enum Phase { case loading, failed, loaded }

    let item: SharedItem
    private let isOwner: Bool
    @Published var mode: VisibilityMode = .privateMode
    @Published var selectedUsers: [SearchUserResponse] = []
    @Published private(set) var phase = Phase.loading
    @Published private(set) var isSaving = false
    @Published private(set) var isBlocking = false
    /// Whether the sheet of this model is the one on screen. A save that ends later has none to close.
    var isOpen = false
    private var initialUsers: [SearchUserResponse] = []

    init(item: SharedItem, isOwner: Bool) {
        self.item = item
        self.isOwner = isOwner
    }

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
    /// before any is given, and what fails doesn't keep the rest from being done; only everyone's comes before that, and
    /// when it isn't given, nobody loses theirs. `onSaved` hears that all of it was, and whether somebody has access now.
    /// Of an access whose change isn't the newest any more nothing is said: the newer one says how it went. `onPeopleChange`
    /// hears that the people may be others now, however it went, and also when the sheet was closed meanwhile.
    ///
    /// The list doesn't show a grant that is on its way. So whom this app gave access loses it too, and so does everyone by
    /// the owner's save that isn't for everyone. Nobody else's save asks for that.
    func save(auth: AuthStore, toasts: ToastCenter, onPeopleChange: () -> Void, onClose: () -> Void, onSaved: (Bool) -> Void) async {
        guard phase == .loaded else { return }
        let given: [SearchUserResponse]
        switch mode {
        case .privateMode: given = []
        case .publicMode: given = [PublicShare.user]
        case .specific: given = selectedUsers
        }
        let session = auth.session
        let background = BackgroundTime("sharing")
        isSaving = true
        defer {
            isSaving = false
            background.end()
        }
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
        let changes = APIClient.transport.changes
        let steps = steps(to: given, changes)
        let change = changes.begin([.sharing(item)] + steps.map { access($0).thing })
        var failures: [SharingFailure] = []
        // Everyone's access isn't given any more once its person has signed out.
        var isEveryoneLeftOut = false
        for step in steps {
            let access = access(step)
            var isMade = false
            defer {
                if !step.isRemoval, step.user.customerId == PublicShare.customerId, !isMade, session != auth.session { isEveryoneLeftOut = true }
            }
            guard change.isNewest(of: access.thing), step.isRemoval ? !isEveryoneLeftOut : session == auth.session else { continue }
            if step.isRemoval, let everyone = failures.first(where: { !$0.isRemoval && $0.user.customerId == PublicShare.customerId }) {
                failures.append(SharingFailure(user: step.user, isRemoval: true, error: everyone.error, mayBeDone: !step.isListed))
                continue
            }
            if step.isRemoval, !isOwner, step.user.customerId == PublicShare.customerId {
                failures.append(SharingFailure(user: step.user, isRemoval: true, error: OwnersOnly(), mayBeDone: false))
                continue
            }
            do {
                guard var failure = try await SharingService.setAccess(access, of: step.user, in: change, token: token) else {
                    isMade = true
                    continue
                }
                // An editor may take away only the access they gave: this grant of theirs gave none, and never will.
                if !isOwner, !step.isListed, failure.error.isRefusal, !changes.mayUndo(access) { continue }
                if !step.isListed { failure.mayBeDone = true }
                failures.append(failure)
            } catch {
                isMade = (error as? ChangeReplaced)?.isMade == true
            }
        }
        guard session == auth.session else { return }
        onPeopleChange()
        failures.removeAll { !change.isNewest(of: .access(item, customerId: $0.user.customerId)) }
        if !failures.isEmpty {
            toasts.showToast(SharingFailure.text(failures), duration: 8)
        } else if change.isNewest {
            onSaved(!given.isEmpty)
        }
        if isOpen { onClose() }
    }

    private struct Step {
        let user: SearchUserResponse
        let isRemoval: Bool
        /// Whether the list of people shows them. Nobody knows whether the others have access.
        var isListed = true
    }

    private func access(_ step: Step) -> Access {
        Access(item: item, customerId: step.user.customerId, role: step.isRemoval ? nil : step.user.roleOrView)
    }

    private func steps(to given: [SearchUserResponse], _ changes: ChangeOrder) -> [Step] {
        let isGiven = { (user: SearchUserResponse) in given.contains { $0.customerId == user.customerId } }
        var unlisted = changes.granted[item] ?? [:]
        unlisted[PublicShare.customerId] = isOwner ? PublicShare.user : nil
        initialUsers.forEach { unlisted[$0.customerId] = nil }
        let removals = initialUsers.filter { !isGiven($0) }.map { Step(user: $0, isRemoval: true) }
            + unlisted.values.filter { !isGiven($0) }.sorted { $0.username < $1.username }.map { Step(user: $0, isRemoval: true, isListed: false) }
        // A person who has the role already may be about to lose it to an older change that is on its way, or have another
        // one that this app gave them after the list was read. What somebody else took away, who used this app before,
        // stays taken.
        let grants = given.map { Step(user: $0, isRemoval: false) }.filter { step in
            let role = step.user.roleOrView
            return !initialUsers.contains { $0.customerId == step.user.customerId && $0.roleOrView == role }
                || changes.granted[item]?[step.user.customerId].map { $0.roleOrView != role } == true
                || changes.mayUndo(access(step))
        }
        return isGiven(PublicShare.user) ? grants + removals : removals + grants
    }

    func block(_ user: SearchUserResponse, auth: AuthStore, toasts: ToastCenter, onPeopleChange: () -> Void) async {
        isBlocking = true
        defer { isBlocking = false }
        guard let answer = await auth.ask({ try await ModerationService.block(token: $0, customerId: user.customerId) }) else { return }
        onPeopleChange()
        do {
            try answer.get()
            selectedUsers.removeAll { $0.customerId == user.customerId }
            initialUsers.removeAll { $0.customerId == user.customerId }
            toasts.showToast(L("common.shareModal.blocked", ["name": "@\(user.username)"]))
        } catch where error.isReplaced {
        } catch {
            toasts.showToast(error.changeFailure(L("common.shareModal.blockFailed", ["name": "@\(user.username)"])))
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
