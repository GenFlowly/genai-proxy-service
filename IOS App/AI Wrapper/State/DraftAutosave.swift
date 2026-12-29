import Combine
import Foundation

/// Why a draft wasn't saved, or why there's nothing to commit.
nonisolated struct DraftSaveFailed: Error, LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// How a draft's autosave is going.
nonisolated enum DraftSaveStatus: Equatable { case saving, saved, failed }

/// Saves a person's draft of a versioned item a moment after they stop editing, one save at a
/// time, the newest last. A snapshot that matches the published item drops the draft instead.
///
/// Every save names the revision it replaces. After one whose answer never came that is an old one, so a refusal for the
/// revision reads the draft: when it is what this page sent, the next save goes on from it. A draft that holds anything
/// else was changed somewhere else, and stays. Mirrors genai-react-app/src/hooks/useDraftAutosave.ts.
@MainActor
final class DraftAutosave<Snapshot: Codable & Equatable>: ObservableObject {
    typealias Status = DraftSaveStatus

    /// The server's side of one item's draft.
    struct Server {
        var read: () async throws -> DraftState<Snapshot> = { DraftState(publishedVersion: 0) }
        /// Saves the snapshot as the draft started from `baseVersion`, replacing the one at `rev`;
        /// returns the saved draft's rev.
        var save: (_ snapshot: Snapshot, _ baseVersion: Int, _ rev: Int?) async throws -> Int? = { _, _, _ in nil }
        /// Drops the draft at `rev`; what is there without it.
        var discard: (_ rev: Int) async throws -> DraftState<Snapshot> = { _ in DraftState(publishedVersion: 0) }
        /// Makes the draft at `rev` the next version; its number.
        var commit: (_ rev: Int, _ message: String?) async throws -> Int = { _, _ in 0 }
    }

    /// How long after the last edit a draft is saved.
    nonisolated static var defaultDelay: Duration { .seconds(1) }

    @Published private(set) var status: Status?
    @Published private(set) var error: String?
    @Published private(set) var hasDraft = false
    /// The rev of the draft the server holds; nil when there is none.
    private(set) var rev: Int?

    var server: Server
    /// True when the snapshot is the published item, and the draft started from it or an older one: no draft is kept. Never for
    /// an item without a version, which is its draft alone: it would go too.
    var matchesPublished: (_ snapshot: Snapshot, _ baseVersion: Int) -> Bool
    /// Whether two snapshots are the same item: the server's copy can differ in its form.
    var same: (Snapshot, Snapshot) -> Bool = { $0 == $1 }
    /// The draft turned out to be a version by now, by a commit whose answer never came.
    var onCommitted: () -> Void = {}

    private let delay: Duration
    private var baseVersion = 0
    private var lastSaved: Snapshot?
    private var pending: Snapshot?
    private var timer: Task<Void, Never>?
    private var running: Task<Void, Never>?
    private var inFlight = false
    private var failure: String?
    /// What was sent since the server last answered: any of it may be what it holds.
    private var unanswered: [Snapshot] = []
    private enum Removal { case discard, commit }
    /// The removal or commit nobody knows the end of: either may have taken the draft away.
    private var removal: Removal?

    init(
        delay: Duration = DraftAutosave.defaultDelay,
        server: Server = Server(),
        matchesPublished: @escaping (Snapshot, Int) -> Bool = { _, _ in false }
    ) {
        self.delay = delay
        self.server = server
        self.matchesPublished = matchesPublished
    }

    /// Saves `snapshot` once edits pause.
    func schedule(_ snapshot: Snapshot) {
        pending = snapshot
        timer?.cancel()
        let delay = delay
        timer = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            self?.start()
        }
    }

    /// Saves what's waiting now; returns once nothing is waiting or saving, with the draft's rev
    /// (nil: no draft), and throws when the save failed.
    func flush() async throws -> Int? {
        if timer != nil {
            timer?.cancel()
            start()
        }
        await running?.value
        if let failure { throw DraftSaveFailed(message: failure) }
        return rev
    }

    /// The draft the server holds now (on open, after a commit, a restore or a discard).
    func reset(baseVersion: Int, rev: Int?, snapshot: Snapshot? = nil) {
        timer?.cancel()
        timer = nil
        pending = nil
        self.rev = rev
        self.baseVersion = baseVersion
        lastSaved = snapshot
        failure = nil
        answered()
        hasDraft = rev != nil
        status = nil
        error = nil
    }

    /// Makes the draft, with what's waiting, the next version: its number, or nil when there's no draft. The draft may be
    /// that version already, by a commit whose answer never came.
    func commit(message: String?) async throws -> Int? {
        _ = try await flush()
        if removal == .commit, await takeOwn() { return baseVersion }
        guard let rev else { return nil }
        let version = try await removing(.commit) { try await server.commit(rev, message) }
        reset(baseVersion: version, rev: nil)
        return version
    }

    /// Removes the draft, and with it what's waiting to be saved; `reset` opens what is there then. A draft saved somewhere
    /// else since isn't removed, as nobody here has seen it: it is in the answer.
    func discard() async throws -> DraftState<Snapshot> {
        timer?.cancel()
        timer = nil
        let waiting = pending
        pending = nil
        await running?.value
        let remove = { (rev: Int) async throws -> DraftState<Snapshot> in try await self.removing(.discard) { try await self.server.discard(rev) } }
        do {
            if let rev {
                do { return try await remove(rev) } catch where error.isDraftChanged {}
            }
            let state = try await server.read()
            guard let draft = state.draft, let held = state.snapshot, unanswered.contains(where: { same($0, held) }) else { return state }
            return try await remove(draft.rev)
        } catch {
            // An item without a version is gone with its draft.
            if baseVersion == 0, (error as? APIError)?.status == 404 { return DraftState(publishedVersion: 0) }
            if let waiting { schedule(waiting) }
            throw error
        }
    }

    /// Removes the draft of an item without a version when it holds `empty`, is the one this page saved last, and isn't
    /// needed by then; whether it did. The revision alone doesn't say so: the draft that follows a commit counts from 1 again.
    func discardEmpty(_ empty: Snapshot, unless isNeeded: () -> Bool) async throws -> Bool {
        guard let rev = try await flush() else { return false }
        let state = try await server.read()
        guard state.publishedVersion == 0, let held = state.snapshot, same(held, empty), !isNeeded() else { return false }
        _ = try await removing(.discard) { try await server.discard(rev) }
        reset(baseVersion: baseVersion, rev: nil)
        return true
    }

    /// The item has a newer version: whether a commit whose answer never came made it.
    func settleCommit() {
        guard removal == .commit else { return }
        enqueue { if self.removal == .commit { _ = await self.takeOwn() } }
    }

    /// True while an edit hasn't reached the server.
    var unsaved: Bool { timer != nil || pending != nil || inFlight }

    private func start() {
        timer = nil
        enqueue { await self.run() }
    }

    private func enqueue(_ work: @escaping () async -> Void) {
        let previous = running
        running = Task {
            await previous?.value
            await work()
        }
    }

    private func run() async {
        while let snapshot = pending {
            pending = nil
            if snapshot == lastSaved { continue }
            let matches = matchesPublished(snapshot, baseVersion)
            if matches && rev == nil {
                if !unanswered.isEmpty {
                    // A save whose answer never came may have left a draft.
                    if await takeOwn() {
                        pending = pending ?? snapshot
                        continue
                    }
                    guard unanswered.isEmpty else { return }
                }
                lastSaved = snapshot
                failure = nil
                status = nil
                error = nil
                continue
            }
            status = .saving
            inFlight = true
            defer { inFlight = false }
            do {
                if matches, let at = rev {
                    _ = try await removing(.discard) { try await server.discard(at) }
                    rev = nil
                } else {
                    unanswered.append(snapshot)
                    rev = try await server.save(snapshot, baseVersion, rev)
                }
                answered()
                hasDraft = rev != nil
                lastSaved = snapshot
                failure = nil
                status = rev != nil ? .saved : nil
                error = nil
            } catch {
                if error.isDraftChanged, await takeOwn() {
                    pending = pending ?? snapshot
                    continue
                }
                // What the server holds now isn't known, so the last saved text is sent too when it comes back.
                lastSaved = nil
                failure = error.localizedDescription
                status = .failed
                self.error = failure
                return
            }
        }
    }

    private func answered() {
        unanswered = []
        removal = nil
    }

    /// `send`, which takes the draft away; noted as long as its answer is missing.
    private func removing<Answer>(_ kind: Removal, _ send: () async throws -> Answer) async throws -> Answer {
        let before = removal
        removal = kind
        do {
            return try await send()
        } catch {
            if !error.isAnswerLost { removal = before }
            throw error
        }
    }

    /// Goes on from the draft this page's own unanswered call left; false when it isn't that, or can't be read.
    private func takeOwn() async -> Bool {
        guard let state = try? await server.read() else { return false }
        let own = state.draft == nil ? nil : state.snapshot.flatMap { held in unanswered.first { same($0, held) } }
        let removed = state.draft == nil ? removal : nil
        answered()
        guard own != nil || removed != nil else { return false }
        rev = state.draft?.rev
        lastSaved = own
        if removed == .commit {
            baseVersion = state.publishedVersion
            onCommitted()
        }
        failure = nil
        hasDraft = rev != nil
        status = rev != nil ? .saved : nil
        error = nil
        return true
    }
}
