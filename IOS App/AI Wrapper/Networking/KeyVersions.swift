import Foundation

/// A key as the server lists it, and answers for one that it has stored.
protocol KeyStatus {
    static var kind: ChangeOrder.Key.Kind { get }
    var key: ChangeOrder.Key { get }
    var isKeyStored: Bool { get }
    /// When the key was saved, which names it to the server: only another key changes it. Nil without a key, and from a
    /// server that doesn't say.
    var savedAt: String? { get }
}

/// When each stored key was saved, as the server last said. A save that is sent again names the key that it may replace, so
/// that it leaves alone one that was saved elsewhere meanwhile.
@MainActor
final class KeyVersions {
    /// What the server calls the key of a name that has none.
    static let noKey = "none"

    /// Nil for one that nobody knows.
    private var known: [ChangeOrder.Thing: String?] = [:]

    private struct List: Hashable {
        let kind: ChangeOrder.Key.Kind
        let account: String?
    }

    /// The lists that are here: a key that isn't in its list isn't stored.
    private var listed: Set<List> = []
    /// The lists that a save left out of date without saying which key is stored now.
    private var toBeAsked: Set<List> = []
    /// Grows with every change of a key: a list that was asked for before one may not show it.
    private(set) var changes = 0

    func savedAt(_ key: ChangeOrder.Key, of account: String?) -> String? {
        if let known = known[.key(key, account: account)] { return known }
        if let kind = key.kind, listed.contains(List(kind: kind, account: account)) { return Self.noKey }
        return nil
    }

    func learn(_ statuses: [some KeyStatus], of account: String?) {
        for status in statuses {
            toBeAsked.remove(List(kind: type(of: status).kind, account: account))
            known[.key(status.key, account: account)] = .some(status.savedAt ?? (status.isKeyStored ? nil : Self.noKey))
        }
    }

    /// Every stored key of one kind. A server that doesn't say when one was saved leaves the others unknown.
    func learnAll<Status: KeyStatus>(_ statuses: [Status], of account: String?) {
        known = known.filter { if case .key(let key, account) = $0.key { key.kind != Status.kind } else { true } }
        learn(statuses, of: account)
        let list = List(kind: Status.kind, account: account)
        toBeAsked.remove(list)
        if statuses.allSatisfy({ !$0.isKeyStored || $0.savedAt != nil }) { listed.insert(list) } else { listed.remove(list) }
    }

    /// Every stored key of one kind, as `ask` gives them. Asked for again when a key has changed meanwhile.
    func list<Status: KeyStatus>(of account: String?, _ ask: () async throws -> [Status]) async throws -> [Status] {
        while true {
            let before = changes
            let statuses = try await ask()
            if changes == before {
                learnAll(statuses, of: account)
                return statuses
            }
        }
    }

    /// Nobody knows which of these is stored: their lists are to be asked for again.
    func isToBeAsked(_ things: [ChangeOrder.Thing]) {
        forget(things)
        for case .key(let key, let account) in things {
            if let kind = key.kind { toBeAsked.insert(List(kind: kind, account: account)) }
        }
    }

    /// The kinds whose lists `account` has to ask for again. Each is given once.
    func takeToBeAsked(by account: String?) -> Set<ChangeOrder.Key.Kind> {
        let kinds = toBeAsked.filter { $0.account == account }
        toBeAsked.subtract(kinds)
        return Set(kinds.map(\.kind))
    }

    /// Nobody knows any more which key is stored.
    func forget(_ things: [ChangeOrder.Thing]) {
        for thing in things {
            switch thing {
            case .key:
                changes += 1
                known[thing] = .some(nil)
            case .allKeys(let account):
                changes += 1
                known = known.filter { !$0.key.isChanged(with: thing) }
                listed = listed.filter { $0.account != account }
            default: break
            }
        }
    }
}
