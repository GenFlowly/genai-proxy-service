import Foundation

/// Which change of a thing is the newest that this app has begun, as on the web (genai-react-app/src/utils/changeOrder.ts).
/// A failed one that waits to be sent again must not undo a newer one (UA-854).
@MainActor
final class ChangeOrder {
    /// What a change sets, gives or takes away. Every change of a thing names it the same way, also the one that undoes it.
    enum Thing: Hashable {
        /// Everyone who has access to an item: what the share sheet saves.
        case sharing(SharedItem)
        /// One person's access to an item. The Library is a person here too: `PublicShare.customerId`.
        case access(SharedItem, customerId: String)
        /// Whether a person is blocked. They go by their customer id, or by the stand-in of an item of theirs.
        case block(String)
        /// A key of an account, or what is set beside it. The next person's is another thing.
        case key(Key, account: String?)
        /// Every key of an account, with what is set beside it: what the removal of all keys takes away.
        case allKeys(account: String?)

        /// Whether a change of `other` is one of this too.
        func isChanged(with other: Thing) -> Bool {
            switch (self, other) {
            case (.key(_, let account), .allKeys(let all)), (.allKeys(let all), .key(_, let account)): account == all
            default: self == other
            }
        }
    }

    enum Key: Hashable {
        case provider(String)
        case embedding(String)
        /// An account has one, however its vendor is spelled.
        case vectorDb
        /// By the name that a tool or connector reads it under.
        case tool(String)
        /// Kept with a tool's key, but set without it.
        case toolSettings(String)
        /// The model of a provider and its place in the order.
        case model(String)

        /// The server has one list of each.
        enum Kind { case provider, embedding, vectorDb, tool }

        /// Nil for what is only kept beside a key.
        var kind: Kind? {
            switch self {
            case .provider: .provider
            case .embedding: .embedding
            case .vectorDb: .vectorDb
            case .tool: .tool
            case .toolSettings, .model: nil
            }
        }
    }

    /// Who makes a change: an account, until it signs out.
    struct Author {
        fileprivate(set) var account: String?
        fileprivate var stay = 0
    }

    let calls: ChangeCalls
    let keyVersions = KeyVersions()
    /// The saves of preferences: how many are out, and how many have ended.
    private(set) var preferenceSaves = (out: 0, ended: 0)
    /// Who is signed in.
    private(set) var author: Author
    /// Whom this app gave access to an item, by their customer id, until it is taken away again. The list of an item's
    /// people doesn't show them while their grant is on its way.
    var granted: [SharedItem: [String: SearchUserResponse]] = [:]
    private var newest: [Thing: (number: Int, stay: Int, save: Int?)] = [:]
    private var last = 0
    /// The customer ids that the server told of the owners of items, by the item's stand-in.
    private var owners: [String: String] = [:]

    init(calls: ChangeCalls? = nil, author: Author = Author()) {
        self.calls = calls ?? ChangeCalls()
        self.author = author
    }

    func begin(_ things: [Thing]) -> Change { begin(things, gives: false) }

    /// A change that waits for the older calls for the same access.
    func begin(_ access: Access) -> Change {
        begin([access.thing], gives: access.role != nil) { Setting(things: [access.thing], value: access.role, account: $0.account, number: $1) }
    }

    private func begin(_ things: [Thing], gives: Bool, sets: (Author, _ number: Int) -> Setting? = { _, _ in nil }) -> Change {
        let author = Self.save?.author ?? author
        last += 1
        things.forEach { newest[$0] = (last, author.stay, Self.save?.number) }
        return Change(things: things, setting: sets(author, last), gives: gives, number: last, author: author, order: self)
    }

    /// The save that the changes begun now are part of. It goes on for its person after they have signed out, and its own
    /// parts are no newer changes.
    @TaskLocal static var save: Change?

    /// Blocks or unblocks the person that `id` names: a customer id, or the stand-in of an item of theirs, who is then also
    /// known by their customer id once the server has told it.
    func beginBlock(_ id: String) -> Change {
        begin([.block(id)] + (owners[id].map { [.block($0)] } ?? []))
    }

    /// A change that waits for the older calls for one of the same keys.
    func beginKeys(_ keys: [Key], isRemoved: Bool) -> Change {
        let things = keys.map { Thing.key($0, account: author.account) }
        let saved = isRemoved ? nil : keys.first { $0.kind != nil }
        var change = begin(things, gives: !isRemoved) { Setting(things: things, value: saved == nil ? nil : "key", account: $0.account, number: $1) }
        if let saved, let setting = change.setting, !calls.hasOlder(than: setting) {
            change.knownSavedAt = keyVersions.savedAt(saved, of: author.account)
        }
        return change
    }

    /// Removes every key of the account, once the older calls for any of them have their answers. An older save that isn't
    /// out then is left out, unless the removal fails. A newer one goes out after the last try of `remove`.
    func removeAllKeys<Answer>(_ remove: () async throws -> Answer) async throws -> (answer: Answer, removal: KeyRemoval) {
        let all = Thing.allKeys(account: author.account)
        let before = newest[all]
        let change = begin([all], gives: false)
        let setting = Setting(things: [all], value: nil, account: author.account, number: change.number)
        let call = calls.goesOut(setting)
        await calls.olderEnd(than: setting, while: { true })
        calls.isSent(call)
        let answer: Answer
        do {
            answer = try await remove()
        } catch {
            let mayBeDone = error.isAnswerLost || error is CancellationError
            if !mayBeDone, newest[all]?.number == change.number { newest[all] = before }
            if mayBeDone { keyVersions.forget([all]) }
            calls.end(call, isDone: !mayBeDone)
            throw error
        }
        keyVersions.forget([all])
        calls.end(call, isDone: true)
        return (answer, calls.mayUndo(setting) ? .mayComeBack : .gone)
    }

    func savingPreferences<Answer>(_ save: () async throws -> Answer) async rethrows -> Answer {
        preferenceSaves.out += 1
        defer { preferenceSaves = (preferenceSaves.out - 1, preferenceSaves.ended + 1) }
        return try await save()
    }

    /// Whether an older change of the account that is signed in may still undo what `access` sets.
    func mayUndo(_ access: Access) -> Bool { calls.mayUndo(Setting(things: [access.thing], value: access.role, account: author.account)) }

    func signedIn(as account: String?) { author.account = account }

    func learnOwner(_ customerId: String, of item: SharedItem) { owners[item.standInId] = customerId }

    /// The person signs out. Nothing is given for them any more, and no key of theirs saved. What they take away still is, and
    /// waits for their older calls as before: it mustn't overtake a grant of theirs.
    func leave() {
        author.stay += 1
        owners = [:]
        granted = [:]
        calls.wake()
    }

    /// A save of who has access decides over every older change of one person's, but not over what somebody else began
    /// who used this app before. The removal of all keys decides over every older change of one.
    fileprivate func isNewest(_ change: Change, of thing: Thing) -> Bool {
        if change.gives, change.author.stay != author.stay { return false }
        if case .access(let item, _) = thing, let save = newest[.sharing(item)], save.stay == change.author.stay, save.number > change.number { return false }
        if case .key(_, let account) = thing, let all = newest[.allKeys(account: account)], all.number > change.number { return false }
        return newest[thing].map { $0.number == change.number || $0.save == change.number } ?? false
    }

    /// Waits for the older calls, and until a newer removal of all keys has gone through or failed. Throws when a newer
    /// change decides, or nothing is given any more.
    fileprivate func isDue(_ change: Change, _ setting: Setting) async throws {
        while true {
            await calls.removalOfAllKeysEnds(after: setting)
            guard change.isNewest else { throw ChangeReplaced() }
            await calls.olderEnd(than: setting) { !change.gives || change.author.stay == author.stay }
            if change.isNewest { return }
        }
    }

    fileprivate func note(_ setting: Setting) -> ChangeCalls.Call { calls.goesOut(setting) }

    fileprivate func end(_ call: ChangeCalls.Call, of change: Change, isDone: Bool) {
        if !isDone { keyVersions.forget(change.things) }
        calls.end(call, isDone: isDone)
    }

    fileprivate func isMade(_ change: Change) async throws {
        keyVersions.forget(change.things)
        if let setting = change.setting { await calls.removalOfAllKeysEnds(after: setting) }
        guard change.isNewest else { throw ChangeReplaced(isMade: true) }
        guard let setting = change.setting, calls.mayUndo(setting) else { return }
        // Nobody looks for a key that they removed. One that they saved is missed.
        if case .key = setting.things.first, change.gives { return }
        throw MayBeUndone()
    }
}

struct Change {
    fileprivate let things: [ChangeOrder.Thing]
    /// What its calls are compared by. Nil for a change whose calls wait for none.
    fileprivate let setting: Setting?
    /// It gives access or saves a key, rather than taking one away.
    fileprivate let gives: Bool
    fileprivate let number: Int
    fileprivate let author: ChangeOrder.Author
    fileprivate let order: ChangeOrder
    /// For a saved key, which one was stored when it was typed: what `KeyVersions` knew. Nil where nobody knows.
    fileprivate(set) var knownSavedAt: String?

    /// False from the moment a newer change of any of its things begins.
    var isNewest: Bool { things.allSatisfy(isNewest(of:)) }
    func isNewest(of thing: ChangeOrder.Thing) -> Bool { order.isNewest(self, of: thing) }

    /// Waits for the older calls for the same access or key, and notes the one that goes out now.
    @MainActor func goesOut() async throws -> ChangeCalls.Call? {
        guard let setting else {
            guard isNewest else { throw ChangeReplaced() }
            return nil
        }
        try await order.isDue(self, setting)
        return order.note(setting)
    }

    @MainActor func end(_ call: ChangeCalls.Call?, isDone: Bool) {
        if let call { order.end(call, of: self, isDone: isDone) }
    }

    /// The server has made it. Whether that is the last word on the thing is another question.
    @MainActor func isMade() async throws { try await order.isMade(self) }

    /// The key that the server has stored for it.
    @MainActor func isStored(_ status: some KeyStatus) { order.keyVersions.learn([status], of: author.account) }

    /// The save has ended, and nobody knows which key is stored now.
    @MainActor func leavesKeyUnknown() { order.keyVersions.isToBeAsked(things) }

    /// Begins a change of a person's access, for the call of the API that makes it.
    @MainActor static func ofAccess(_ item: SharedItem, _ customerId: String, role: String?) -> Change {
        APIClient.transport.changes.begin(Access(item: item, customerId: customerId, role: role))
    }
    @MainActor static func ofBlock(_ id: String) -> Change { APIClient.transport.changes.beginBlock(id) }
    /// Of the keys of whoever is signed in: begun before any wait, or it may be the next person's.
    @MainActor static func ofKeys(_ keys: [ChangeOrder.Key], isRemoved: Bool = false) -> Change {
        APIClient.transport.changes.beginKeys(keys, isRemoved: isRemoved)
    }
}

/// A change that isn't the last word on its thing, whether it was sent or not, because a newer one has begun: that one
/// decides, and says how it went.
struct ChangeReplaced: LocalizedError {
    /// The server has made it.
    var isMade = false
    var errorDescription: String? { L("common.changeReplaced") }
}

extension Error {
    var isReplaced: Bool { self is ChangeReplaced }
}
