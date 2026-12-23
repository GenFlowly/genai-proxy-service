import Combine
import Foundation

/// Your draft of a versioned item: opens on it (or the published item), saves every edit a
/// moment later, and commits it with an optional message. A draft from before the latest
/// version says so; an older version restored into it asks first when you already have one.
/// Mirrors genai-react-app/src/hooks/useVersionedDraft.ts.
@MainActor
final class VersionedDraft<Snapshot: Codable & Equatable>: ObservableObject {
    struct Replacing: Equatable {
        let version: Int
        let rev: Int
    }

    /// The kind of item as the server's path says it ("instructions", "memories").
    let type: String
    /// Empty for a new item until `create` makes it on the first save.
    @Published private(set) var id: String
    /// Makes a new item from its first snapshot (POST /instruction/draft); its id comes back.
    var create: ((Snapshot) async throws -> String)?
    /// The new item exists now: its id.
    var onCreated: (String) -> Void = { _ in }
    let autosave: DraftAutosave<Snapshot>

    @Published private(set) var snapshot: Snapshot?
    @Published private(set) var draftBase: Int?
    /// The draft is behind the published version only by parts re-rendered since: it commits onto it.
    @Published private(set) var rebaseable = false
    @Published private(set) var replacing: Replacing?
    @Published private(set) var committing = false
    @Published private(set) var failure: String?
    /// The server's message for the last refused commit, for a refusal the editor answers itself.
    @Published private(set) var commitRefusal: ServerMessage?
    @Published var message = ""
    @Published private(set) var published: Snapshot?
    @Published private(set) var publishedVersion = 0

    /// Whether two snapshots are the same item.
    private let same: (Snapshot, Snapshot) -> Bool
    private var getToken: () async throws -> String = { throw APIError(status: 401, message: "Not signed in") }
    /// A commit was refused because the item changed since: reload it.
    var onStale: () -> Void = {}
    private var forwarding: AnyCancellable?

    init(type: String, id: String, same: @escaping (Snapshot, Snapshot) -> Bool = { $0 == $1 }, delay: Duration = DraftAutosave<Snapshot>.defaultDelay) {
        self.type = type
        self.id = id
        self.same = same
        autosave = DraftAutosave(delay: delay)
        forwarding = autosave.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
        autosave.save = { [weak self] snapshot, baseVersion, rev in
            guard let self else { return rev }
            if self.id.isEmpty, let create = self.create {
                let token = try await self.getToken()
                let created = try await create(snapshot)
                self.id = created
                self.onCreated(created)
                return try await VersioningService.draft(token: token, type: self.type, id: created, as: Snapshot.self).draft?.rev
            }
            let saved = try await VersioningService.saveDraft(
                token: try await self.getToken(), type: self.type, id: self.id,
                request: SaveDraftRequest(baseVersion: baseVersion, rev: rev, snapshot: snapshot)
            )
            self.rebaseable = saved.rebaseable == true
            return saved.draft?.rev
        }
        autosave.discard = { [weak self] rev in
            guard let self, !self.id.isEmpty else { return }
            try await VersioningService.discardDraft(token: try await self.getToken(), type: self.type, id: self.id, rev: rev)
        }
        autosave.matchesPublished = { [weak self] snapshot in
            guard let self, let published = self.published else { return false }
            return self.same(snapshot, published)
        }
    }

    /// The published item the draft is counted against, as it is now.
    func setPublished(_ snapshot: Snapshot, version: Int) {
        published = snapshot
        publishedVersion = version
    }

    /// Opens your draft (or the published item); `restoreFrom` puts an older version into it,
    /// asking first when you already have a draft.
    /// A new item: nothing to open, the first edit creates it.
    func start(published: Snapshot, getToken: @escaping () async throws -> String) {
        self.getToken = getToken
        setPublished(published, version: 0)
        open(DraftState(publishedVersion: 0))
    }

    func load(published: Snapshot, version: Int, restoreFrom: Int?, getToken: @escaping () async throws -> String) async {
        self.getToken = getToken
        setPublished(published, version: version)
        let restoring = restoreFrom.flatMap { $0 != version ? $0 : nil }
        do {
            let token = try await getToken()
            let state = try await VersioningService.draft(token: token, type: type, id: id, as: Snapshot.self)
            if let restoring {
                if let draft = state.draft {
                    open(state)
                    replacing = Replacing(version: restoring, rev: draft.rev)
                } else {
                    open(try await VersioningService.restore(
                        token: token, type: type, id: id, request: RestoreVersionRequest(version: restoring, rev: nil), as: Snapshot.self
                    ))
                }
            } else {
                open(state)
            }
        } catch {
            failure = error.localizedDescription
            open(DraftState(publishedVersion: version))
        }
    }

    private func open(_ state: DraftState<Snapshot>) {
        let saved = state.draft != nil ? state.snapshot : nil
        snapshot = saved ?? published
        draftBase = saved != nil ? state.draft?.baseVersion : nil
        rebaseable = saved != nil && state.rebaseable == true
        autosave.reset(baseVersion: state.draft?.baseVersion ?? state.publishedVersion, rev: state.draft?.rev, snapshot: saved)
    }

    func update(_ next: Snapshot) {
        snapshot = next
        autosave.schedule(next)
    }

    /// Commits the draft as it is now; the new version's number, or nil (`error` says why).
    func commit() async -> Int? {
        guard let snapshot else { return nil }
        committing = true
        failure = nil
        commitRefusal = nil
        defer { committing = false }
        do {
            autosave.schedule(snapshot)
            guard let rev = try await autosave.flush() else {
                throw DraftSaveFailed(message: L("versionDraft.nothingToCommit", ["version": publishedVersion]))
            }
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            let committed = try await VersioningService.commit(
                token: try await getToken(), type: type, id: id,
                request: CommitDraftRequest(rev: rev, message: trimmed.isEmpty ? nil : trimmed)
            )
            autosave.reset(baseVersion: committed.version, rev: nil)
            draftBase = nil
            rebaseable = false
            message = ""
            return committed.version
        } catch {
            failure = error.localizedDescription
            commitRefusal = (error as? APIError)?.body.flatMap(ServerMessage.init(body:))
            if (error as? APIError)?.status == 409 { onStale() }
            return nil
        }
    }

    /// The commit was answered here (a box naming a deleted part became its text): the message goes.
    func clearFailure() {
        failure = nil
        commitRefusal = nil
    }

    /// Drops your draft; true when it's gone.
    func discard() async -> Bool {
        failure = nil
        do {
            let rev = try await autosave.flush()
            guard !id.isEmpty else {
                open(DraftState(publishedVersion: publishedVersion))
                return true
            }
            try await VersioningService.discardDraft(token: try await getToken(), type: type, id: id, rev: rev)
            open(DraftState(publishedVersion: publishedVersion))
            return true
        } catch {
            failure = error.localizedDescription
            return false
        }
    }

    func replaceDraft() async {
        guard let replacing else { return }
        do {
            open(try await VersioningService.restore(
                token: try await getToken(), type: type, id: id,
                request: RestoreVersionRequest(version: replacing.version, rev: replacing.rev), as: Snapshot.self
            ))
        } catch {
            failure = error.localizedDescription
        }
        self.replacing = nil
    }

    func keepDraft() { replacing = nil }

    /// Leaving the editor: the edit still waiting is saved.
    func leave() { autosave.leave() }

    var changed: Bool {
        guard let snapshot, let published else { return false }
        return !same(snapshot, published)
    }

    /// Why the draft can't be saved or committed as it is, if anything.
    var error: String? {
        failure
            ?? (autosave.status == .failed ? autosave.error : nil)
            ?? VersionLabels.staleWarning(draftBase: draftBase, published: publishedVersion, rebaseable: rebaseable)
    }
}
