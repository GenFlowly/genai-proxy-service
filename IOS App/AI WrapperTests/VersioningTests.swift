import Testing
import Foundation
@testable import AI_Wrapper

/// The versioning pieces the instruction editor and every History page share: what the
/// labels say, what the server's answers decode to, and when the draft is saved.
@MainActor
struct VersioningTests {

    @Test func eachReasonHasATitle() {
        func title(_ reason: String, _ details: [String: String] = [:], type: String = "instructions") -> String {
            VersionLabels.reason(VersionSummary(version: 3, authorId: "CU1", reason: reason, details: details), type: type)
        }
        #expect(title("BASELINE") == "Before history was kept")
        #expect(title("COMMITTED") == "Committed")
        #expect(title("RESTORED", ["restoredFrom": "1"]) == "Restored v1")
        #expect(title("CREATED") == "Created")
        #expect(title("LEARNED") == "Learned")
        #expect(title("MOVED", type: "memories") == "Moved")
        #expect(title("FORKED", ["forkedFromVersion": "2"], type: "agents") == "Forked from a System agent's v2")
        #expect(title("FORKED", ["forkedFromVersion": "2"]) == "Your copy of a shared item's v2")
        #expect(title("SOMETHING_NEW") == "Committed")
    }

    @Test func theStatusSaysTheVersionOrWhatYourDraftStartedFrom() {
        #expect(VersionLabels.draftStatus(changed: false, draftBase: nil, published: 4) == "v4")
        #expect(VersionLabels.draftStatus(changed: true, draftBase: nil, published: 4) == "Draft · changes since v4")
        #expect(VersionLabels.draftStatus(changed: true, draftBase: 2, published: 4) == "Draft · changes since v2")
        #expect(VersionLabels.saveState(.saving) == "Saving…")
        #expect(VersionLabels.saveState(.failed) == "Draft not saved")
        #expect(VersionLabels.saveState(nil) == nil)
    }

    @Test func aDraftFromBeforeTheLatestCommitIsFlagged() {
        #expect(VersionLabels.staleWarning(draftBase: 4, published: 4) == nil)
        #expect(VersionLabels.staleWarning(draftBase: nil, published: 4) == nil)
        #expect(VersionLabels.staleWarning(draftBase: 2, published: 4)
            == "v4 was committed after your draft started from v2. Restore v4 or discard your draft to continue.")
    }

    @Test func theServersAnswersDecode() throws {
        let draft = try JSONDecoder().decode(DraftState<InstructionSnapshot>.self, from: Data("""
        {"publishedVersion":3,"draft":{"baseVersion":3,"rev":2,"updatedAt":"2026-12-08T08:00:00Z","restoredFrom":null},
         "snapshot":{"name":"Helper","instruction":"Be brief."}}
        """.utf8))
        #expect(draft.draft?.rev == 2)
        #expect(draft.snapshot == InstructionSnapshot(name: "Helper", instruction: "Be brief."))
        let none = try JSONDecoder().decode(DraftState<InstructionSnapshot>.self, from: Data(#"{"publishedVersion":3,"draft":null,"snapshot":null}"#.utf8))
        #expect(none.draft == nil && none.snapshot == nil)
        let history = try JSONDecoder().decode(VersionHistoryResponse.self, from: Data("""
        {"type":"instructions","entityId":"INS-1","publishedVersion":2,"nextBefore":null,"draft":null,
         "versions":[{"version":2,"createdAt":"2026-12-08T08:00:00Z","authorId":"CU1","authorName":"nkrt","reason":"RESTORED",
                      "message":"Back to the first","details":{"restoredFrom":"1"}}]}
        """.utf8))
        #expect(VersionLabels.reason(history.versions[0], type: history.type) == "Restored v1")
        let detail = try JSONDecoder().decode(VersionDetail<AnySnapshot>.self, from: Data("""
        {"summary":{"version":1,"createdAt":"2026-12-01T00:00:00Z","authorId":"CU1","reason":"BASELINE","details":{}},
         "snapshot":{"graph":{"nodes":[1,2]}},"text":"name: Agent"}
        """.utf8))
        #expect(detail.text == "name: Agent")
    }

    @Test func requestsLeaveOutWhatIsntThere() throws {
        let save = String(decoding: try JSONEncoder().encode(SaveDraftRequest(baseVersion: 3, rev: nil, snapshot: InstructionSnapshot(name: "", instruction: "x"))), as: UTF8.self)
        #expect(!save.contains("rev"))
        let commit = String(decoding: try JSONEncoder().encode(CommitDraftRequest(rev: 4, message: nil)), as: UTF8.self)
        #expect(commit == #"{"rev":4}"#)
    }

    // MARK: - Autosave

    private final class Calls {
        var saves: [(snapshot: InstructionSnapshot, base: Int, rev: Int?)] = []
        var discards: [Int?] = []
    }

    private func autosave(_ calls: Calls, published: InstructionSnapshot? = nil, failWith: String? = nil) -> DraftAutosave<InstructionSnapshot> {
        DraftAutosave(
            delay: .milliseconds(50),
            save: { snapshot, base, rev in
                if let failWith { throw APIError(status: 409, message: failWith) }
                calls.saves.append((snapshot, base, rev))
                return (rev ?? 0) + 1
            },
            discard: { calls.discards.append($0) },
            matchesPublished: { $0 == published }
        )
    }

    private func text(_ value: String) -> InstructionSnapshot { InstructionSnapshot(name: "Helper", instruction: value) }

    @Test func savesOnceEditsPauseTheNewestOnlyWithTheVersionItStartedFrom() async throws {
        let calls = Calls()
        let draft = autosave(calls)
        draft.reset(baseVersion: 3, rev: nil)

        draft.schedule(text("a"))
        draft.schedule(text("ab"))
        #expect(calls.saves.isEmpty && draft.unsaved)
        try await Task.sleep(for: .milliseconds(200))
        _ = try await draft.flush()

        #expect(calls.saves.count == 1)
        #expect(calls.saves[0].snapshot == text("ab") && calls.saves[0].base == 3 && calls.saves[0].rev == nil)
        #expect(draft.status == .saved && draft.hasDraft && !draft.unsaved)
    }

    @Test func theNextSaveReplacesTheDraftItSavedAndTheSameSnapshotIsntSentTwice() async throws {
        let calls = Calls()
        let draft = autosave(calls)
        draft.reset(baseVersion: 3, rev: 4, snapshot: text("kept"))

        draft.schedule(text("kept"))
        _ = try await draft.flush()
        #expect(calls.saves.isEmpty)

        draft.schedule(text("new"))
        #expect(try await draft.flush() == 5)
        #expect(calls.saves[0].rev == 4)
    }

    @Test func backToThePublishedItemDropsTheDraft() async throws {
        let calls = Calls()
        let draft = autosave(calls, published: text("published"))
        draft.reset(baseVersion: 3, rev: 4)

        draft.schedule(text("published"))
        #expect(try await draft.flush() == nil)

        #expect(calls.discards == [4])
        #expect(!draft.hasDraft && draft.status == nil)
    }

    @Test func thePublishedItemWithNoDraftSendsNothing() async throws {
        let calls = Calls()
        let draft = autosave(calls, published: text("published"))
        draft.reset(baseVersion: 3, rev: nil)

        draft.schedule(text("published"))
        _ = try await draft.flush()

        #expect(calls.saves.isEmpty && calls.discards.isEmpty)
    }

    @Test func aFailedSaveSaysSoAndFlushThrowsWhy() async {
        let draft = autosave(Calls(), failWith: "Your draft was saved somewhere else.")
        draft.reset(baseVersion: 3, rev: nil)

        draft.schedule(text("x"))
        await #expect(throws: DraftSaveFailed.self) { try await draft.flush() }
        #expect(draft.status == .failed)
        #expect(draft.error == "Your draft was saved somewhere else.")
    }

    @Test func leavingSavesTheEditStillWaiting() async throws {
        let calls = Calls()
        let draft = autosave(calls)
        draft.reset(baseVersion: 3, rev: nil)

        draft.schedule(text("last edit"))
        draft.leave()
        _ = try await draft.flush()

        #expect(calls.saves.map(\.snapshot) == [text("last edit")])
    }

    // MARK: - Shared draft and memories

    @Test func itemURLsKeepAMemoryIdsHashInThePath() {
        let url = VersioningService.itemURL("memories", "MEM#9c3f")
        #expect(url.absoluteString.hasSuffix("/api/v1/versioning/memories/MEM%239c3f"))
        #expect(url.appendingPathComponent("draft").absoluteString.hasSuffix("/memories/MEM%239c3f/draft"))
    }

    @Test func aMemoryIsTheSameInItsPlacesInAnyOrder() {
        let core = MemoryPlacement(projectId: nil, kind: .core)
        let project = MemoryPlacement(projectId: "PRJ1", kind: .episodic)
        #expect(MemorySnapshot.same(MemorySnapshot(text: "a", placements: [core, project]), MemorySnapshot(text: "a", placements: [project, core])))
        #expect(!MemorySnapshot.same(MemorySnapshot(text: "a", placements: [core]), MemorySnapshot(text: "a", placements: [project])))
        #expect(!MemorySnapshot.same(MemorySnapshot(text: "a", placements: [core]), MemorySnapshot(text: "b", placements: [core])))
        let legacy = CustomerMemory(memoryId: "MEM#1", text: "Old", kind: .episodic)
        #expect(MemorySnapshot(legacy).placements == [MemoryPlacement(projectId: nil, kind: .episodic)])
    }

    @Test func aDraftCountsAgainstThePublishedItemAsTheItemSaysSameness() {
        let draft = VersionedDraft<MemorySnapshot>(type: "memories", id: "MEM#1", same: MemorySnapshot.same, delay: .seconds(600))
        let core = MemoryPlacement(projectId: nil, kind: .core)
        let project = MemoryPlacement(projectId: "PRJ1", kind: .core)
        draft.setPublished(MemorySnapshot(text: "Runs a studio.", placements: [core, project]), version: 4)
        draft.update(MemorySnapshot(text: "Runs a studio.", placements: [project, core]))
        #expect(!draft.changed && draft.error == nil)
        draft.update(MemorySnapshot(text: "Runs a design studio.", placements: [core, project]))
        #expect(draft.changed && draft.autosave.unsaved)
        #expect(draft.publishedVersion == 4)
    }

    @Test func aMemorysVersionShowsWhatMadeTheChange() {
        let store = MemoriesStore()
        store.projects = [Project(projectId: "PRJ1", name: "Market research")]
        let learned = MemoryChange(
            changeId: "v3", type: "UPDATED", createdAt: "2026-12-08T08:00:00Z", version: 3,
            text: "Runs a design studio.", previousText: "Runs a studio.", sourceType: "CHAT",
            conversationId: "CONV1", reason: "Said so", runId: "RUN1", conversationTitle: "Pitch", youSaid: "I run a design studio"
        )
        var inferred: String?
        let parts = MemoryLabels.versionParts(learned, store: store) { inferred = $0 }
        #expect(parts.title == "Updated from a conversation")
        #expect(parts.facts.map(\.label) == ["You said", "Why", "Change"])
        #expect(parts.conversation?.id == "CONV1" && parts.conversation?.available == true)
        #expect(parts.move == nil)
        parts.inference?.action()
        #expect(inferred == "RUN1")

        let moved = MemoryChange(
            changeId: "v4", type: "MOVED", createdAt: "2026-12-08T09:00:00Z", version: 4,
            from: [MemoryPlacement(projectId: nil, kind: .core)], to: [MemoryPlacement(projectId: "PRJ1", kind: .episodic)]
        )
        let describe = MemoryLabels.describeVersions([moved, learned], store: store)
        let move = describe(VersionSummary(version: 4, authorId: "CU1", reason: "MOVED")).move
        #expect(move?.from == "Profile · Core" && move?.to == "Market research · Episodic")
        #expect(describe(VersionSummary(version: 9, authorId: "CU1", reason: "COMMITTED")).title == nil)
    }
}

