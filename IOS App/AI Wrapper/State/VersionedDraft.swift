import Combine
import Foundation

/// The items that the app's pages have open, and what the pages that were left still save of each.
@MainActor
private enum OpenItems {
    private static var pages: [String: NSHashTable<AnyObject>] = [:]
    private static var leaving: [String: Task<Void, Never>] = [:]

    static func open(_ item: String, on page: AnyObject) {
        let others = pages[item] ?? .weakObjects()
        others.add(page)
        pages[item] = others
    }

    static func close(_ item: String, on page: AnyObject) {
        pages[item]?.remove(page)
        if !isOpen(item) { pages[item] = nil }
    }

    /// The page is left. `work` is the last that it does with the item.
    static func leave(_ item: String, on page: AnyObject, _ work: @escaping () async -> Void) {
        close(item, on: page)
        let task = Task { await work() }
        leaving[item] = task
        Task {
            await task.value
            if leaving[item] == task { leaving[item] = nil }
        }
    }

    static func isOpen(_ item: String) -> Bool { pages[item]?.allObjects.isEmpty == false }

    /// Returns once the page that was left last is done with the item.
    static func isLeft(_ item: String) async { await leaving[item]?.value }
}

/// Your draft of a versioned item: opens on it (or the published item), saves every edit a
/// moment later, and commits it with an optional message. A draft from before the latest
/// version says so; an older version restored into it asks first when you already have one.
///
/// A new item is made on its first save. When nobody knows whether that made it, it is looked for once, and made again only
/// when the person asks. Emptied, it stays as long as a page has it open, and goes when the last one leaves it that way.
/// Mirrors genai-react-app/src/hooks/useVersionedDraft.ts.
@MainActor
final class VersionedDraft<Snapshot: Codable & Equatable>: ObservableObject {
    struct Replacing: Equatable {
        let version: Int
        let rev: Int
    }

    /// What a discard left: `savedElsewhere` when what was typed here is gone, and the draft that was saved somewhere else since
    /// is open now.
    enum Discarded { case gone, savedElsewhere }

    /// The kind of item as the server's path says it ("instructions", "memories").
    let type: String
    /// Empty for a new item until `create` makes it on the first save.
    @Published private(set) var id: String
    /// Makes a new item from its first snapshot (POST /instruction/draft); its id comes back.
    var create: ((Snapshot) async throws -> String)?
    /// The id of the item that a `create` of the snapshot made without an answer; nil when there is none.
    var findCreated: (Snapshot) async throws -> String? = { _ in nil }
    /// The new item exists now: its id.
    var onCreated: (String) -> Void = { _ in }
    /// The item had no version, was left with nothing in it, and is gone.
    var onLeftEmpty: (String) -> Void = { _ in }
    /// The item is waited for somewhere, also with nothing in it.
    var isKept: (String) -> Bool = { _ in false }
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
    @Published private var createStatus: DraftSaveStatus?
    @Published private var createFailure: String?

    /// Whether two snapshots are the same item.
    private let same: (Snapshot, Snapshot) -> Bool
    private var getToken: () async throws -> String = { throw APIError(status: 401, message: "Not signed in") }
    /// A commit was refused because the item changed since: reload it.
    var onStale: () -> Void = {}
    private var forwarding: AnyCancellable?

    /// A new item as it was sent to be made. Without its id, nobody knows whether it was.
    private struct Sent {
        let snapshot: Snapshot
        var id: String?
        /// The lists read an index that lags a write.
        var lookFrom = ContinuousClock.Instant.now
        var looked = false
    }
    private var sent: Sent?
    private var createTimer: Task<Void, Never>?
    private var creating: Task<Void, Never>?
    private let delay: Duration
    private let lookAfter: Duration

    /// How long after a lost `create` its item is looked for.
    nonisolated static var defaultLookAfter: Duration { .seconds(3) }

    init(
        type: String, id: String, same: @escaping (Snapshot, Snapshot) -> Bool = { $0 == $1 },
        delay: Duration = DraftAutosave<Snapshot>.defaultDelay, lookAfter: Duration = VersionedDraft.defaultLookAfter
    ) {
        self.type = type
        self.id = id
        self.same = same
        self.delay = delay
        self.lookAfter = lookAfter
        autosave = DraftAutosave(delay: delay)
        forwarding = autosave.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
        autosave.same = same
        autosave.server = server
        autosave.matchesPublished = { [weak self] snapshot, baseVersion in
            guard let self, let published = self.published, self.publishedVersion > 0, baseVersion <= self.publishedVersion else { return false }
            return self.same(snapshot, published)
        }
        autosave.onCommitted = { [weak self] in
            self?.draftBase = nil
            self?.rebaseable = false
            self?.onStale()
        }
    }

    private var server: DraftAutosave<Snapshot>.Server {
        .init(
            read: { [weak self] in
                guard let self else { throw CancellationError() }
                return try await VersioningService.draft(token: try await getToken(), type: type, id: id, as: Snapshot.self)
            },
            save: { [weak self] snapshot, baseVersion, rev in
                guard let self else { throw CancellationError() }
                let saved = try await VersioningService.saveDraft(
                    token: try await getToken(), type: type, id: id,
                    request: SaveDraftRequest(baseVersion: baseVersion, rev: rev, snapshot: snapshot)
                )
                rebaseable = saved.rebaseable == true
                return saved.draft?.rev
            },
            discard: { [weak self] rev in
                guard let self else { throw CancellationError() }
                return try await VersioningService.discardDraft(token: try await getToken(), type: type, id: id, rev: rev, as: Snapshot.self)
            },
            commit: { [weak self] rev, message in
                guard let self else { throw CancellationError() }
                return try await VersioningService.commit(
                    token: try await getToken(), type: type, id: id, request: CommitDraftRequest(rev: rev, message: message)
                ).version
            }
        )
    }

    /// The published item the draft is counted against, as it is now.
    func setPublished(_ snapshot: Snapshot, version: Int) {
        let isNewer = version > publishedVersion
        published = snapshot
        publishedVersion = version
        if isNewer { autosave.settleCommit() }
    }

    /// A new item: nothing to open, the first edit creates it.
    func start(published: Snapshot, getToken: @escaping () async throws -> String) {
        self.getToken = getToken
        setPublished(published, version: 0)
        open(DraftState(publishedVersion: 0))
    }

    /// Opens your draft (or the published item); `restoreFrom` puts an older version into it,
    /// asking first when you already have a draft.
    func load(published: Snapshot, version: Int, restoreFrom: Int?, getToken: @escaping () async throws -> String) async {
        self.getToken = getToken
        setPublished(published, version: version)
        OpenItems.open(item, on: self)
        // What a page saves as it is left is in the draft that is read now, and at its revision.
        await OpenItems.isLeft(item)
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
        // The base is the version on screen, which can be older than the newest one.
        autosave.reset(baseVersion: state.draft?.baseVersion ?? publishedVersion, rev: state.draft?.rev, snapshot: saved)
    }

    func update(_ next: Snapshot) {
        snapshot = next
        guard id.isEmpty, create != nil else { return autosave.schedule(next) }
        createTimer?.cancel()
        let delay = delay
        createTimer = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await self?.make()
        }
    }

    // MARK: A new item

    /// Makes the item of the sheet as it is now, once whatever is making it already has ended. `asked`: by the person, so
    /// one that wasn't found is made again.
    private func make(asked: Bool = false) async {
        createTimer?.cancel()
        createTimer = nil
        let previous = creating
        let next = Task {
            await previous?.value
            await self.makeNow(asked: asked)
        }
        creating = next
        await next.value
    }

    private func makeNow(asked: Bool) async {
        guard id.isEmpty, let create, snapshot != nil else { return }
        if let sent, sent.id == nil, sent.looked, !asked { return }
        createStatus = .saving
        do {
            if let lost = sent, lost.id == nil {
                try await Task.sleep(until: lost.lookFrom, clock: .continuous)
                sent?.id = try await findCreated(lost.snapshot)
                if sent?.id == nil, !asked {
                    sent?.looked = true
                    createStatus = .failed
                    createFailure = L("versionDraft.notSaved")
                    return
                }
            }
            if sent?.id == nil {
                guard let now = snapshot, !isBlank else {
                    // Emptied before it was made: there is nothing to make.
                    sent = nil
                    createStatus = nil
                    createFailure = nil
                    return
                }
                sent = Sent(snapshot: now)
                do {
                    sent?.id = try await create(now)
                } catch {
                    if error.isAnswerLost {
                        sent?.lookFrom = .now + lookAfter
                        lookOnceReachable()
                    } else {
                        sent = nil
                    }
                    throw error
                }
            }
            guard let sent, let made = sent.id else { return }
            let state = try await VersioningService.draft(token: try await getToken(), type: type, id: made, as: Snapshot.self)
            let held = state.snapshot ?? sent.snapshot
            autosave.reset(baseVersion: state.draft?.baseVersion ?? state.publishedVersion, rev: state.draft?.rev, snapshot: held)
            draftBase = state.draft?.baseVersion
            id = made
            OpenItems.open(item, on: self)
            createStatus = .saved
            createFailure = nil
            onCreated(made)
            if let snapshot, snapshot != held { autosave.schedule(snapshot) }
        } catch {
            createStatus = .failed
            createFailure = sent == nil ? error.localizedDescription : L("versionDraft.notSaved")
        }
    }

    private func lookOnceReachable() {
        Task { [weak self] in
            await ReconnectGate.shared.waitUntilOpen()
            await self?.make()
        }
    }

    /// Nothing is written in an item that has no version.
    private var isBlank: Bool {
        guard publishedVersion == 0, let snapshot, let published else { return false }
        return same(snapshot, published)
    }

    private var item: String { "\(type):\(id)" }

    /// The item isn't made: the person can have it tried again.
    var canTryAgain: Bool { id.isEmpty && createStatus == .failed }

    /// Makes the item now, after another look for it.
    func tryAgain() async { await make(asked: true) }

    // MARK: Commit and discard

    /// Commits the draft as it is now; the new version's number, or nil (`error` says why).
    func commit() async -> Int? {
        guard let snapshot else { return nil }
        committing = true
        failure = nil
        commitRefusal = nil
        defer { committing = false }
        do {
            if id.isEmpty, create != nil {
                await make(asked: true)
                if id.isEmpty { throw DraftSaveFailed(message: createFailure ?? L("versionDraft.commitFailed")) }
            }
            autosave.schedule(self.snapshot ?? snapshot)
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let version = try await autosave.commit(message: trimmed.isEmpty ? nil : trimmed) else {
                throw DraftSaveFailed(message: L("versionDraft.nothingToCommit", ["version": publishedVersion]))
            }
            draftBase = nil
            rebaseable = false
            createStatus = nil
            message = ""
            return version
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

    /// Drops your draft; nil when that failed (`error` says why).
    func discard() async -> Discarded? {
        guard !id.isEmpty else { return nil }
        failure = nil
        do {
            let state = try await autosave.discard()
            createStatus = nil
            open(state)
            if state.publishedVersion > publishedVersion { onStale() }
            return state.draft == nil ? .gone : .savedElsewhere
        } catch {
            failure = error.localizedDescription
            return nil
        }
    }

    /// There is a draft, or an edit that couldn't be saved.
    var canDiscard: Bool { !id.isEmpty && (autosave.hasDraft || autosave.status == .failed) }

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

    // MARK: Leaving

    /// The edit still waiting is saved now, before something that may not come back to this page.
    func save() { Task { await saveNow() } }

    private func saveNow() async {
        if id.isEmpty, create != nil {
            if createTimer != nil { await make() } else { await creating?.value }
        }
        if !id.isEmpty { _ = try? await autosave.flush() }
    }

    /// The page is gone: the edit still waiting is saved. An item without a version that is left with nothing in it goes too,
    /// as this page saved it last. One that was changed somewhere else since stays, and so does one that is open again or
    /// waited for by then: the page that has it open removes it when it is left empty itself.
    func leave() {
        OpenItems.leave(item, on: self) { [self] in
            await saveNow()
            // A new item may be made only now.
            OpenItems.close(item, on: self)
            guard !id.isEmpty, isBlank, let published else { return }
            let isNeeded = { self.isKept(self.id) || OpenItems.isOpen(self.item) }
            guard (try? await autosave.discardEmpty(published, unless: isNeeded)) == true else { return }
            onLeftEmpty(id)
        }
    }

    var changed: Bool {
        guard let snapshot, let published else { return false }
        return !same(snapshot, published)
    }

    var status: DraftSaveStatus? { autosave.status ?? createStatus }

    /// Why the draft can't be saved or committed as it is, if anything.
    var error: String? {
        failure
            ?? (autosave.status == .failed ? autosave.error : nil)
            ?? (createStatus == .failed ? createFailure : nil)
            ?? VersionLabels.staleWarning(draftBase: draftBase, published: publishedVersion, rebaseable: rebaseable)
    }
}
