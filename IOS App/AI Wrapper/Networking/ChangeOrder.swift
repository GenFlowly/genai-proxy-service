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
    }

    private var newest: [Thing: Int] = [:]
    private var last = 0
    /// The customer ids that the server told of the owners of items, by the item's stand-in.
    private var owners: [String: String] = [:]

    func begin(_ things: [Thing]) -> Change {
        last += 1
        things.forEach { newest[$0] = last }
        return Change(things: things, number: last, order: self)
    }

    /// Blocks or unblocks the person that `id` names: a customer id, or the stand-in of an item of theirs, who is then also
    /// known by their customer id once the server has told it.
    func beginBlock(_ id: String) -> Change {
        begin([.block(id)] + (owners[id].map { [.block($0)] } ?? []))
    }

    func learnOwner(_ customerId: String, of item: SharedItem) { owners[item.standInId] = customerId }
    func forgetOwners() { owners = [:] }

    /// A save of who has access decides over every older change of one person's.
    fileprivate func isNewest(_ number: Int, of thing: Thing) -> Bool {
        if case .access(let item, _) = thing, newest[.sharing(item), default: 0] > number { return false }
        return newest[thing] == number
    }
}

struct Change {
    fileprivate let things: [ChangeOrder.Thing]
    fileprivate let number: Int
    fileprivate let order: ChangeOrder

    /// False from the moment a newer change of any of its things begins.
    var isNewest: Bool { things.allSatisfy(isNewest(of:)) }
    func isNewest(of thing: ChangeOrder.Thing) -> Bool { order.isNewest(number, of: thing) }

    /// Begins a change of `thing`, for a call of the API that makes it.
    @MainActor static func of(_ thing: ChangeOrder.Thing) -> Change { APIClient.transport.changes.begin([thing]) }
    @MainActor static func ofBlock(_ id: String) -> Change { APIClient.transport.changes.beginBlock(id) }
}

/// A change that wasn't sent, or sent again, because a newer one of the same thing has begun: that one decides, and says
/// how it went.
struct ChangeReplaced: LocalizedError {
    var errorDescription: String? { L("common.changeReplaced") }
}

extension Error {
    var isReplaced: Bool { self is ChangeReplaced }
}
