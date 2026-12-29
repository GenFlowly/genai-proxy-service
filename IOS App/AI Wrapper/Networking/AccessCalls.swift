import Foundation

/// One person's access to an item, as a change sets it. The Library is a person here too: `PublicShare.customerId`.
struct Access {
    let item: SharedItem
    let customerId: String
    /// Nil takes the access away.
    let role: String?

    var thing: ChangeOrder.Thing { .access(item, customerId: customerId) }
}

/// The calls that set somebody's access, each from the moment it goes out until the server is done with it, as on the web
/// (genai-react-app/src/utils/accessCalls.ts). The server reads a whole chat before it shares it: a removal that overtakes
/// the grant takes nothing away.
@MainActor
final class AccessCalls {
    /// One that is out, or got no answer.
    final class Call {
        fileprivate let access: Access
        fileprivate let account: String?
        fileprivate let sentAt = ContinuousClock.now
        fileprivate var isOut = true

        fileprivate init(_ access: Access, by account: String?) {
            self.access = access
            self.account = account
        }
    }

    /// The longest that a change waits for the answer to an older one, from the moment that one went out.
    private let longestWait: Duration
    /// How long after it went out the server may still make a change that got no answer.
    private let timeAtWork: Duration
    private var calls: [Call] = []
    private var waiting: [UUID: CheckedContinuation<Void, Never>] = [:]

    init(longestWait: Duration = .seconds(30), timeAtWork: Duration = .seconds(120)) {
        self.longestWait = longestWait
        self.timeAtWork = timeAtWork
    }

    func goesOut(_ access: Access, by account: String?) -> Call {
        let call = Call(access, by: account)
        calls.append(call)
        return call
    }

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

    /// Returns once every call of `account` for the same access has ended, or has been out for the longest wait, and at the
    /// latest when `isWanted` says that `access` isn't to be set any more.
    func olderEnd(than access: Access, by account: String?, while isWanted: () -> Bool) async {
        while isWanted(), let last = older(than: access, by: account).filter(\.isOut).map(\.sentAt).max(), last + longestWait > .now {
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

    /// Whether the server may still make an older call of `account` for the same access, and with it undo what `access` sets.
    func mayUndo(_ access: Access, by account: String?) -> Bool {
        older(than: access, by: account).contains { $0.access.role != access.role }
    }

    private func older(than access: Access, by account: String?) -> [Call] {
        calls.removeAll { !$0.isOut && $0.sentAt + timeAtWork <= .now }
        return calls.filter { $0.access.thing == access.thing && $0.account == account }
    }
}

/// A change of somebody's access that the server made, and may still undo: it can make an older one that got no answer.
struct MayBeUndone: LocalizedError {
    var errorDescription: String? { L("errors.answerLost") }
}
