import Foundation

/// A key as the server lists it, and answers for one that it has stored.
protocol KeyStatus {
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
    /// The accounts whose list of tool keys is here: a name that isn't in it has no key.
    private var listed: Set<String?> = []

    func savedAt(_ key: ChangeOrder.Key, of account: String?) -> String? {
        if let known = known[.key(key, account: account)] { return known }
        if case .tool = key, listed.contains(account) { return Self.noKey }
        return nil
    }

    func learn(_ statuses: [some KeyStatus], of account: String?) {
        for status in statuses {
            known[.key(status.key, account: account)] = .some(status.savedAt ?? (status.isKeyStored ? nil : Self.noKey))
        }
    }

    func learnTools(_ statuses: [ToolCredentialStatus], of account: String?) {
        known = known.filter { if case .key(.tool, account) = $0.key { false } else { true } }
        learn(statuses, of: account)
        if statuses.allSatisfy({ !$0.isKeyStored || $0.savedAt != nil }) { listed.insert(account) } else { listed.remove(account) }
    }

    /// Nobody knows any more which key is stored.
    func forget(_ things: [ChangeOrder.Thing]) {
        for thing in things {
            switch thing {
            case .key: known[thing] = .some(nil)
            case .allKeys(let account):
                known = known.filter { !$0.key.isChanged(with: thing) }
                listed.remove(account)
            default: break
            }
        }
    }
}
