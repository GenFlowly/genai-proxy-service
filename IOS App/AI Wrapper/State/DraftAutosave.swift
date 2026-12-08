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
/// Mirrors genai-react-app/src/hooks/useDraftAutosave.ts.
@MainActor
final class DraftAutosave<Snapshot: Equatable>: ObservableObject {
    typealias Status = DraftSaveStatus

    /// How long after the last edit a draft is saved.
    nonisolated static var defaultDelay: Duration { .seconds(1) }

    @Published private(set) var status: Status?
    @Published private(set) var error: String?
    @Published private(set) var hasDraft = false
    /// The rev of the draft the server holds; nil when there is none.
    private(set) var rev: Int?

    /// Saves the snapshot as the draft started from `baseVersion`, replacing the one at `rev`;
    /// returns the saved draft's rev.
    var save: (_ snapshot: Snapshot, _ baseVersion: Int, _ rev: Int?) async throws -> Int?
    /// Drops the draft at `rev`.
    var discard: (_ rev: Int?) async throws -> Void
    /// True when the snapshot is the published item: no draft is kept.
    var matchesPublished: (Snapshot) -> Bool

    private let delay: Duration
    private var baseVersion = 0
    private var lastSaved: Snapshot?
    private var pending: Snapshot?
    private var timer: Task<Void, Never>?
    private var running: Task<Void, Never>?
    private var inFlight = false
    private var failure: String?

    init(
        delay: Duration = DraftAutosave.defaultDelay,
        save: @escaping (Snapshot, Int, Int?) async throws -> Int? = { _, _, _ in nil },
        discard: @escaping (Int?) async throws -> Void = { _ in },
        matchesPublished: @escaping (Snapshot) -> Bool = { _ in false }
    ) {
        self.delay = delay
        self.save = save
        self.discard = discard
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

    /// Leaving the editor: the edit still waiting is saved rather than dropped.
    func leave() {
        guard timer != nil else { return }
        timer?.cancel()
        start()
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
        hasDraft = rev != nil
        status = nil
        error = nil
    }

    /// True while an edit hasn't reached the server.
    var unsaved: Bool { timer != nil || pending != nil || inFlight }

    private func start() {
        timer = nil
        let previous = running
        running = Task {
            await previous?.value
            await self.run()
        }
    }

    private func run() async {
        while let snapshot = pending {
            pending = nil
            if snapshot == lastSaved { continue }
            let same = matchesPublished(snapshot)
            if same && rev == nil {
                lastSaved = snapshot
                status = nil
                continue
            }
            status = .saving
            inFlight = true
            defer { inFlight = false }
            do {
                if same {
                    try await discard(rev)
                    rev = nil
                } else {
                    rev = try await save(snapshot, baseVersion, rev)
                }
                hasDraft = rev != nil
                lastSaved = snapshot
                failure = nil
                status = rev != nil ? .saved : nil
                error = nil
            } catch {
                pending = nil
                failure = error.localizedDescription
                status = .failed
                self.error = failure
                return
            }
        }
    }
}
