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
    }

    enum Key: Hashable {
        case provider(String)
        case embedding(String)
        case vectorDb(String)
        /// By the name that a tool or connector reads it under.
        case tool(String)
        /// Kept with a tool's key, but set without it.
        case toolSettings(String)
        /// The model of a provider and its place in the order.
        case model(String)
    }

    /// Who makes a change: an account, until it signs out.
    struct Author {
        fileprivate var account: String?
        fileprivate var stay = 0
    }

    private let calls: AccessCalls
    /// Who is signed in.
    private(set) var author: Author
    /// Whom this app gave access to an item, by their customer id, until it is taken away again. The list of an item's
    /// people doesn't show them while their grant is on its way.
    var granted: [SharedItem: [String: SearchUserResponse]] = [:]
    private var newest: [Thing: (number: Int, stay: Int, save: Int?)] = [:]
    private var last = 0
    /// The customer ids that the server told of the owners of items, by the item's stand-in.
    private var owners: [String: String] = [:]

    init(calls: AccessCalls? = nil, author: Author = Author()) {
        self.calls = calls ?? AccessCalls()
        self.author = author
    }

    func begin(_ things: [Thing], access: Access? = nil, gives: Bool = false) -> Change {
        let author = Self.save?.author ?? author
        last += 1
        things.forEach { newest[$0] = (last, author.stay, Self.save?.number) }
        return Change(things: things, access: access, gives: gives || access?.role != nil, number: last, author: author, order: self)
    }

    /// The save that the changes begun now are part of. It goes on for its person after they have signed out, and its own
    /// parts are no newer changes.
    @TaskLocal static var save: Change?

    /// Blocks or unblocks the person that `id` names: a customer id, or the stand-in of an item of theirs, who is then also
    /// known by their customer id once the server has told it.
    func beginBlock(_ id: String) -> Change {
        begin([.block(id)] + (owners[id].map { [.block($0)] } ?? []))
    }

    func beginKeys(_ keys: [Key], isRemoved: Bool) -> Change {
        begin(keys.map { .key($0, account: author.account) }, gives: !isRemoved)
    }

    /// All keys of the account are being removed: nothing brings back one whose save still waits.
    func beginRemovalOfAllKeys() {
        _ = begin(newest.keys.filter { if case .key(_, author.account) = $0 { true } else { false } })
    }

    /// Whether an older change of the account that is signed in may still undo what `access` sets.
    func mayUndo(_ access: Access) -> Bool { calls.mayUndo(access, by: author.account) }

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
    /// who used this app before.
    fileprivate func isNewest(_ change: Change, of thing: Thing) -> Bool {
        if change.gives, change.author.stay != author.stay { return false }
        if case .access(let item, _) = thing, let save = newest[.sharing(item)], save.stay == change.author.stay, save.number > change.number { return false }
        return newest[thing].map { $0.number == change.number || $0.save == change.number } ?? false
    }

    fileprivate func olderEnd(than access: Access, by author: Author) async {
        await calls.olderEnd(than: access, by: author.account) { access.role == nil || author.stay == self.author.stay }
    }

    fileprivate func note(_ access: Access, by author: Author) -> AccessCalls.Call { calls.goesOut(access, by: author.account) }
    fileprivate func end(_ call: AccessCalls.Call, isDone: Bool) { calls.end(call, isDone: isDone) }
    fileprivate func mayUndo(_ access: Access, of author: Author) -> Bool { calls.mayUndo(access, by: author.account) }
}

struct Change {
    fileprivate let things: [ChangeOrder.Thing]
    fileprivate let access: Access?
    /// It gives access or saves a key, rather than taking one away.
    fileprivate let gives: Bool
    fileprivate let number: Int
    fileprivate let author: ChangeOrder.Author
    fileprivate let order: ChangeOrder

    /// False from the moment a newer change of any of its things begins.
    var isNewest: Bool { things.allSatisfy(isNewest(of:)) }
    func isNewest(of thing: ChangeOrder.Thing) -> Bool { order.isNewest(self, of: thing) }

    /// Waits for the older calls for the same access, and notes the one that goes out now.
    @MainActor func goesOut() async throws -> AccessCalls.Call? {
        if isNewest, let access { await order.olderEnd(than: access, by: author) }
        guard isNewest else { throw ChangeReplaced() }
        return access.map { order.note($0, by: author) }
    }

    @MainActor func end(_ call: AccessCalls.Call?, isDone: Bool) {
        if let call { order.end(call, isDone: isDone) }
    }

    /// The server has made it. Whether that is the last word on the thing is another question.
    @MainActor func isMade() throws {
        guard isNewest else { throw ChangeReplaced(isMade: true) }
        if let access, order.mayUndo(access, of: author) { throw MayBeUndone() }
    }

    /// Begins a change of a person's access, for the call of the API that makes it.
    @MainActor static func ofAccess(_ item: SharedItem, _ customerId: String, role: String?) -> Change {
        let access = Access(item: item, customerId: customerId, role: role)
        return APIClient.transport.changes.begin([access.thing], access: access)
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
