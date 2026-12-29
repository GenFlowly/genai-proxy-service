import Foundation

/// One person's access to an item, as a change sets it. The Library is a person here too: `PublicShare.customerId`.
struct Access {
    let item: SharedItem
    let customerId: String
    /// Nil takes the access away.
    let role: String?

    var thing: ChangeOrder.Thing { .access(item, customerId: customerId) }
}

/// What a change sets, to compare its calls with those of other changes.
struct Setting {
    let things: [ChangeOrder.Thing]
    /// What it gives: a role, or a key. Nil for a removal, and for what is only kept beside a key.
    let value: String?
    let account: String?
    /// The place of its change among all: a newer one has a higher one.
    var number = Int.max

    fileprivate func isOlder(than other: Setting) -> Bool {
        number < other.number && account == other.account && things.contains { thing in other.things.contains(where: thing.isChanged(with:)) }
    }
}

/// The calls that set somebody's access or a key, each from the moment it goes out until the server is done with it, as on
/// the web for an access (genai-react-app/src/utils/accessCalls.ts). The server reads a whole chat before it shares it, and
/// asks the provider before it stores its key: a removal that overtakes the older change takes nothing away.
@MainActor
final class ChangeCalls {
    /// One that is out, or got no answer.
    final class Call {
        fileprivate let sets: Setting
        fileprivate var sentAt = ContinuousClock.now
        fileprivate var isOut = true

        fileprivate init(_ setting: Setting) { sets = setting }
    }

    /// The longest that a change waits for the answer to an older one, from the moment that one went out.
    private let longestWait: Duration
    /// How long after it went out the server may still make a change that got no answer.
    private let timeAtWork: Duration
    private var calls: [Call] = []
    /// The changes that wait for another one now.
    private(set) var waiting: [UUID: CheckedContinuation<Void, Never>] = [:]

    init(longestWait: Duration = .seconds(30), timeAtWork: Duration = .seconds(120)) {
        self.longestWait = longestWait
        self.timeAtWork = timeAtWork
    }

    func goesOut(_ setting: Setting) -> Call {
        let call = Call(setting)
        calls.append(call)
        return call
    }

    /// One that newer changes have waited for since before it was sent.
    func isSent(_ call: Call) { call.sentAt = .now }

    /// `isDone`: the server is done with it, whatever its answer.
    func end(_ call: Call, isDone: Bool) {
        call.isOut = false
        if isDone { calls.removeAll { $0 === call } }
        wake()
    }

    /// Lets everybody who waits see whether they still have to.
    func wake() {
        waiting.values.forEach { $0.resume() }
        waiting = [:]
    }

    /// Returns once every older call for one of the same things has ended, or has been out for the longest wait, and at the
    /// latest when `isWanted` says that `setting` isn't to be set any more.
    func olderEnd(than setting: Setting, while isWanted: () -> Bool) async {
        await end(of: { $0.isOlder(than: setting) }, while: isWanted)
    }

    /// The same for a newer removal of all keys.
    func removalOfAllKeysEnds(after setting: Setting) async {
        await end(of: { setting.isOlder(than: $0) && $0.things == [.allKeys(account: setting.account)] }, while: { true })
    }

    private func end(of isAwaited: (Setting) -> Bool, while isWanted: () -> Bool) async {
        while isWanted(), let last = calls.filter({ $0.isOut && isAwaited($0.sets) }).map(\.sentAt).max(), last + longestWait > .now {
            await nextEnd(until: last + longestWait)
        }
    }

    private func nextEnd(until limit: ContinuousClock.Instant) async {
        let id = UUID()
        let timer = Task {
            try? await Task.sleep(until: limit, clock: .continuous)
            waiting.removeValue(forKey: id)?.resume()
        }
        defer { timer.cancel() }
        await withCheckedContinuation { waiting[id] = $0 }
    }

    /// Whether the server may still make an older call for one of the same things, and with it undo what `setting` sets.
    func mayUndo(_ setting: Setting) -> Bool { older(than: setting).contains { $0.sets.value != setting.value } }

    func hasOlder(than setting: Setting) -> Bool { !older(than: setting).isEmpty }

    private func older(than setting: Setting) -> [Call] {
        calls.removeAll { !$0.isOut && $0.sentAt + timeAtWork <= .now }
        return calls.filter { $0.sets.isOlder(than: setting) }
    }
}

/// A change that the server made, and may still undo: it can make an older one that got no answer.
struct MayBeUndone: LocalizedError {
    var errorDescription: String? { L("errors.answerLost") }
}

/// A key that the server removed. No failure either way: the page shows it as removed.
enum KeyRemoval {
    case gone
    /// An older save that got no answer may still store it again.
    case mayComeBack

    /// `remove` throws `MayBeUndone` once the server has removed the key.
    static func of(_ remove: () async throws -> Void) async throws -> KeyRemoval {
        do { try await remove() } catch is MayBeUndone { return .mayComeBack }
        return .gone
    }

    /// Nil when there is nothing more to say than that it was removed.
    var notice: String? { self == .mayComeBack ? L("settingsPage.keyRemoval.mayComeBack") : nil }
    /// The same for the removal of all keys.
    var noticeOfAll: String? { self == .mayComeBack ? L("settingsPage.keyRemoval.someMayComeBack") : nil }
    /// Long enough to read a notice.
    static let noticeDuration: TimeInterval = 8
}
