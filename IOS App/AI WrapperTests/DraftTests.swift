import Foundation
import Testing
@testable import AI_Wrapper

private typealias Json = [String: Any]

/// Instructions and parts, their versions, and the person's draft of each, as the server keeps them.
private nonisolated final class DraftServer: @unchecked Sendable {
    enum Failure {
        /// Refused, or lost on the way there.
        case notDone(StubServer.Answer)
        /// Done, and the answer lost.
        case done
    }

    struct Item {
        var versions: [String] = []
        var draft: (rev: Int, base: Int, text: String, restoredFrom: Int?)?
        var revs = 0
        var isPart = false
    }

    private let lock = NSLock()
    private var state: (items: [String: Item], calls: [String])
    private var failures: [String: [Failure]]

    init(_ items: [String: Item] = [:], failures: [String: [Failure]] = [:]) {
        state = (items, [])
        self.failures = failures
    }

    var items: [String: Item] { lock.withLock { state.items } }
    /// Every change that arrived: "create one", "save two", "discard", "commit", "restore 1". Reads aren't here.
    var calls: [String] { lock.withLock { state.calls } }

    /// Saved in another window.
    func saveElsewhere(_ text: String, id: String = "i") {
        lock.withLock { keep(text, id: id, base: state.items[id]?.versions.count ?? 0) }
    }

    func replace(_ id: String, by item: Item) { lock.withLock { state.items[id] = item } }

    private func keep(_ text: String, id: String, base: Int, restoredFrom: Int? = nil) {
        guard var item = state.items[id] else { return }
        item.revs += 1
        item.draft = (item.revs, base, text, restoredFrom)
        state.items[id] = item
    }

    func answer(_ request: URLRequest) -> StubServer.Answer {
        let parts = (request.url?.path ?? "").replacingOccurrences(of: "/api/v1/", with: "").split(separator: "/").map(String.init)
        let body = (try? JSONSerialization.jsonObject(with: request.sentBody)) as? Json ?? [:]
        let sent = Self.text(body["snapshot"] as? Json ?? body)
        let id = parts.count > 2 ? parts[2] : ""
        return lock.withLock {
            switch (request.httpMethod ?? "GET", parts.first ?? "", parts.last ?? "") {
            case ("POST", "instruction", "draft"), ("POST", "part", "draft"):
                return change("create \(sent)") {
                    let new = "new\(state.items.count + 1)"
                    state.items[new] = Item(isPart: parts[0] == "part")
                    keep(sent, id: new, base: 0)
                    return .status(200, #"{"id":"\#(new)"}"#)
                }
            case ("POST", "part", "part"):
                return change("create \(sent)") {
                    let new = "new\(state.items.count + 1)"
                    state.items[new] = Item(versions: [sent], isPart: true)
                    return Self.json(listed(new))
                }
            case ("GET", "instructions", _): return read { Self.json(["instructions": state.items.keys.sorted().map(listed)]) }
            case ("GET", "parts", _): return read { Self.json(["parts": state.items.keys.sorted().map(listed)]) }
            case ("GET", "versioning", "draft"): return read { held(id) }
            case ("PUT", "versioning", "draft"):
                return change("save \(sent)") {
                    guard isAt(body["rev"] as? Int, id) else { return Self.changed }
                    keep(sent, id: id, base: body["baseVersion"] as? Int ?? 0)
                    return held(id)
                }
            case ("DELETE", "versioning", "draft"):
                return change("discard") {
                    let rev = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "rev" }?.value.flatMap(Int.init)
                    guard state.items[id] != nil else { return .status(404) }
                    // Without a revision the server removes whatever draft there is.
                    guard rev == nil || isAt(rev, id) else { return Self.changed }
                    state.items[id]?.draft = nil
                    if state.items[id]?.versions.isEmpty == true {
                        state.items[id] = nil
                        return Self.json(["publishedVersion": 0])
                    }
                    return held(id)
                }
            case ("POST", "versioning", "commit"):
                return change("commit") {
                    guard let draft = state.items[id]?.draft, draft.rev == body["rev"] as? Int else { return Self.changed }
                    state.items[id]?.versions.append(draft.text)
                    state.items[id]?.draft = nil
                    return Self.json(["version": state.items[id]?.versions.count ?? 0])
                }
            case ("POST", "versioning", "restore"):
                let version = body["version"] as? Int ?? 1
                return change("restore \(version)") {
                    guard isAt(body["rev"] as? Int, id), let item = state.items[id] else { return Self.changed }
                    keep(item.versions[version - 1], id: id, base: item.versions.count, restoredFrom: version)
                    return held(id)
                }
            default: return .status(404)
            }
        }
    }

    private static let changed = StubServer.Answer.status(409, #"{"code":"VERSION_DRAFT_CHANGED","error":"Your draft was saved somewhere else."}"#)

    private func isAt(_ rev: Int?, _ id: String) -> Bool { state.items[id] != nil && state.items[id]?.draft?.rev == rev }

    private func held(_ id: String) -> StubServer.Answer {
        guard let item = state.items[id] else { return .status(404) }
        var answer: Json = ["publishedVersion": item.versions.count]
        if let draft = item.draft {
            var summary: Json = ["baseVersion": draft.base, "rev": draft.rev]
            summary["restoredFrom"] = draft.restoredFrom
            answer["draft"] = summary
            answer["snapshot"] = Self.snapshot(draft.text, isPart: item.isPart)
        }
        return Self.json(answer)
    }

    private func listed(_ id: String) -> Json {
        guard let item = state.items[id] else { return [:] }
        let text = item.versions.last ?? item.draft?.text ?? ""
        let own: Json = ["id": id, "version": item.versions.count, "role": "OWNER"]
        let kind: Json = item.isPart ? ["creatorId": "me", "visibility": "private"] : ["instruction": text]
        return own.merging(kind) { $1 }.merging(Self.snapshot(text, isPart: item.isPart)) { $1 }
    }

    private static func snapshot(_ text: String, isPart: Bool) -> Json {
        isPart ? ["name": "Tone", "text": text] : ["name": "", "blocks": text.isEmpty ? [] : [["type": "text", "text": text]]]
    }

    private static func text(_ snapshot: Json) -> String {
        (snapshot["text"] as? String) ?? ((snapshot["blocks"] as? [Json])?.first?["text"] as? String) ?? ""
    }

    private static func json(_ value: Json) -> StubServer.Answer {
        .status(200, String(decoding: (try? JSONSerialization.data(withJSONObject: value)) ?? Data(), as: UTF8.self))
    }

    private func next(_ call: String) -> Failure? {
        guard var waiting = failures[call], !waiting.isEmpty else { return nil }
        defer { failures[call] = waiting }
        return waiting.removeFirst()
    }

    private func change(_ call: String, _ make: () -> StubServer.Answer) -> StubServer.Answer {
        state.calls.append(call)
        switch next(call) {
        case .notDone(let answer): return answer
        case .done:
            _ = make()
            return .lost(.networkConnectionLost)
        case nil: return make()
        }
    }

    private func read(_ make: () -> StubServer.Answer) -> StubServer.Answer {
        if case .notDone(let answer) = next("read") { return answer }
        return make()
    }
}

extension RepeatedChangesTests {
    /// What becomes of a draft, a commit and a new item whose answer never came (UA-866), and of a new item that is emptied (UA-861).
    @Suite("Drafts")
    @MainActor
    struct Drafts {
        private static let empty = InstructionSnapshot(name: "", blocks: [])
        private static let lost = DraftServer.Failure.notDone(.lost(.networkConnectionLost))
        private static let unreadable = Array(repeating: DraftServer.Failure.notDone(.status(502)), count: APIClient.defaultRetries + 1)

        private static func text(_ text: String) -> InstructionSnapshot { InstructionSnapshot(name: "", blocks: text.isEmpty ? [] : [.text(text)]) }

        private final class Told { var stale = 0, left: [String] = [], created: [String] = [] }

        private func draft(id: String, told: Told = Told(), lookAfter: Duration = .milliseconds(40)) -> VersionedDraft<InstructionSnapshot> {
            let draft = VersionedDraft<InstructionSnapshot>(type: "instructions", id: id, delay: .milliseconds(20), lookAfter: lookAfter)
            draft.onStale = { told.stale += 1 }
            draft.onLeftEmpty = { told.left.append($0) }
            draft.onCreated = { told.created.append($0) }
            return draft
        }

        /// Of an instruction whose newest version is `version` and holds "v<version>".
        private func opened(version: Int, told: Told = Told(), restoreFrom: Int? = nil) async -> VersionedDraft<InstructionSnapshot> {
            let draft = self.draft(id: "i", told: told)
            await draft.load(published: version == 0 ? Self.empty : Self.text("v\(version)"), version: version, restoreFrom: restoreFrom) { "t" }
            return draft
        }

        /// Of an instruction that isn't there yet, as its page makes it.
        private func new(told: Told = Told(), lookAfter: Duration = .milliseconds(40)) -> VersionedDraft<InstructionSnapshot> {
            let draft = self.draft(id: "", told: told, lookAfter: lookAfter)
            draft.create = { sent in
                try await InstructionService.createInstructionDraft(token: "t", request: CreateInstructionDraftRequest(name: sent.name, blocks: sent.blocks)).id
            }
            draft.findCreated = { sent in
                InstructionService.created(sent, in: try await InstructionService.getCustomerInstructions(token: "t").instructions, before: ["a-old"])?.id
            }
            draft.start(published: Self.empty) { "t" }
            return draft
        }

        private func type(_ text: String, in draft: VersionedDraft<InstructionSnapshot>, until done: () -> Bool) async {
            draft.update(Self.text(text))
            await settle(done)
        }

        private func item(_ versions: Int, draft: String? = nil) -> DraftServer.Item {
            DraftServer.Item(versions: (0..<versions).map { "v\($0 + 1)" }, draft: draft.map { (1, versions, $0, nil) }, revs: draft == nil ? 0 : 1)
        }

        // MARK: Saves

        /// The page names the revision before the one it saved itself.
        @Test func aSaveWithoutAnAnswerIsGoneOnFrom() async {
            let server = DraftServer(["i": item(1)], failures: ["save one": [.done]])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .saved }
                await type("one two three", in: draft) { server.items["i"]?.draft?.text == "one two three" }
                #expect(await draft.commit() == 2)
                #expect(draft.error == nil)
            }
            #expect(server.items["i"]?.versions == ["v1", "one two three"])
        }

        /// Every try of the save is lost, and the person types on.
        @Test func aSaveThatFailedMayStillBeWhatTheServerHolds() async {
            let server = DraftServer(["i": item(1)], failures: ["save one": [.done] + Array(repeating: Self.lost, count: APIClient.defaultRetries)])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .failed }
                #expect(draft.status == .failed)
                await type("one two", in: draft) { draft.status == .saved }
                #expect(draft.status == .saved && draft.error == nil)
            }
            #expect(server.items["i"]?.draft?.text == "one two")
        }

        /// The server holds the lost one, not the one it answered last.
        @Test func theTextSavedBeforeALostSaveIsSentAgain() async {
            let server = DraftServer(["i": item(1)], failures: ["save two": [.done] + Array(repeating: Self.lost, count: APIClient.defaultRetries)])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .saved }
                await type("two", in: draft) { draft.status == .failed }
                await type("one", in: draft) { draft.status == .saved }
                #expect(draft.status == .saved)
            }
            #expect(server.items["i"]?.draft?.text == "one")
        }

        /// Nothing of the lost save is left for the next time the page opens.
        @Test func thePublishedTextAgainAfterALostSaveLeavesNoDraft() async {
            let server = DraftServer(["i": item(1)], failures: ["save one": [.done] + Array(repeating: Self.lost, count: APIClient.defaultRetries)])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .failed }
                await type("v1", in: draft) { server.items["i"]?.draft == nil && draft.status == nil }
                #expect(draft.error == nil && draft.status == nil)
                #expect(await draft.commit() == nil)
                #expect(draft.failure == L("versionDraft.nothingToCommit", ["version": 1]))
            }
            #expect(server.items["i"]?.draft == nil)
        }

        @Test func aDraftThatWasSavedSomewhereElseIsNotReplaced() async {
            let server = DraftServer(["i": item(1)])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .saved }
                server.saveElsewhere("theirs")
                await type("one two", in: draft) { draft.status == .failed }
                #expect(draft.error == L("serverMessages.VERSION_DRAFT_CHANGED"))
            }
            #expect(server.items["i"]?.draft?.text == "theirs")
        }

        @Test func whatIsTypedWhileASaveFailsIsSaved() async {
            let server = DraftServer(["i": item(1)], failures: ["save one": [.notDone(.status(400))]])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                StubServer.isHolding = true
                draft.update(Self.text("one"))
                await settle { StubServer.asked("/draft") == 2 }
                draft.update(Self.text("one two"))
                StubServer.release()
                await settle { server.items["i"]?.draft?.text == "one two" }
            }
            #expect(server.items["i"]?.draft?.text == "one two")
        }

        /// The published text again, over a draft that started from a version this page doesn't show yet.
        @Test func theTextOfAnOlderVersionIsADraftOfTheNewOne() async {
            let server = DraftServer(["i": item(2, draft: "two")])
            await onServer(server.answer) {
                let draft = self.draft(id: "i")
                await draft.load(published: Self.text("v1"), version: 1, restoreFrom: nil) { "t" }
                await type("v1", in: draft) { server.items["i"]?.draft?.text == "v1" }
            }
            #expect(server.items["i"]?.draft?.text == "v1")
        }

        // MARK: Commit, discard, restore

        @Test func aCommitWithoutAnAnswerWasMade() async {
            let server = DraftServer(["i": item(1)], failures: ["commit": [.done]])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                draft.update(Self.text("two"))
                #expect(await draft.commit() == 2)
                #expect(draft.failure == nil && !draft.autosave.hasDraft)
            }
            #expect(server.calls == ["save two", "commit"])
        }

        /// Nobody could tell at first. The second Commit, or what is typed next, finds out.
        @Test(arguments: [true, false]) func aCommitNobodyKnowsTheEndOfIsNotMadeTwice(isCommittedAgain: Bool) async {
            let server = DraftServer(["i": item(1)], failures: ["commit": [.done]])
            await onServer(server.answer) {
                let told = Told(), draft = await opened(version: 1, told: told)
                await type("two", in: draft) { draft.status == .saved }
                let reads = StubServer.asked.count
                StubServer.answer = { request in
                    let answer = server.answer(request)
                    return request.httpMethod == "GET" ? .lost(.networkConnectionLost) : answer
                }
                #expect(await draft.commit() == nil)
                #expect(draft.failure == lostText)
                #expect(StubServer.asked.count > reads)

                StubServer.answer = server.answer
                if isCommittedAgain {
                    #expect(await draft.commit() == 2)
                } else {
                    await type("three", in: draft) { draft.status == .saved && server.items["i"]?.draft != nil }
                    #expect(server.items["i"]?.draft?.base == 2)
                }
                #expect(told.stale == 1)
            }
            #expect(server.items["i"]?.versions == ["v1", "two"])
            #expect(server.calls.filter { $0 == "commit" }.count == 1)
        }

        /// The page hears of the new version from the list.
        @Test func aNewerVersionSettlesACommitNobodyKnewTheEndOf() async {
            let server = DraftServer(["i": item(1)], failures: ["commit": [.done], "read": []])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("two", in: draft) { draft.status == .saved }
                StubServer.answer = { request in
                    let answer = server.answer(request)
                    return request.httpMethod == "GET" ? .lost(.networkConnectionLost) : answer
                }
                #expect(await draft.commit() == nil)
                StubServer.answer = server.answer
                draft.setPublished(Self.text("two"), version: 2)
                await settle { !draft.autosave.hasDraft }
                #expect(!draft.autosave.hasDraft && draft.draftBase == nil)
            }
        }

        @Test func aDiscardWithoutAnAnswerWasMade() async {
            let server = DraftServer(["i": item(1, draft: "one")], failures: ["discard": [.done]])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                #expect(draft.snapshot == Self.text("one"))
                #expect(await draft.discard() == .gone)
                #expect(draft.snapshot == Self.text("v1") && draft.error == nil)
            }
            #expect(server.items["i"]?.draft == nil)
        }

        /// The person hasn't seen that draft, so it is opened first.
        @Test func aDiscardOpensADraftThatWasSavedSomewhereElse() async {
            let server = DraftServer(["i": item(1)])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .saved }
                server.saveElsewhere("theirs")
                await type("one two", in: draft) { draft.status == .failed }
                #expect(draft.canDiscard)
                #expect(await draft.discard() == .savedElsewhere)
                #expect(draft.snapshot == Self.text("theirs") && draft.error == nil)
                #expect(await draft.discard() == .gone)
            }
            #expect(server.items["i"]?.draft == nil)
        }

        /// The first save was refused, and what it would have saved goes.
        @Test func aDraftThatWasNeverSavedCanBeDiscardedToo() async {
            let server = DraftServer(["i": item(1)], failures: ["save one": [.notDone(.status(400))]])
            await onServer(server.answer) {
                let draft = await opened(version: 1)
                await type("one", in: draft) { draft.status == .failed }
                #expect(draft.canDiscard)
                #expect(await draft.discard() == .gone)
                #expect(draft.snapshot == Self.text("v1"))
            }
        }

        @Test func aRestoreWithoutAnAnswerWasMade() async {
            let server = DraftServer(["i": item(2)], failures: ["restore 1": [.done]])
            await onServer(server.answer) {
                let draft = await opened(version: 2, restoreFrom: 1)
                #expect(draft.snapshot == Self.text("v1") && draft.error == nil)
            }
            #expect(server.calls == ["restore 1"])
        }

        // MARK: A new item

        private static let notSaved = "This isn't saved yet. What you typed is still here."

        @Test func aNewItemMadeWithoutAnAnswerIsFoundAndGoneOnWith() async {
            let server = DraftServer(["a-old": .init(draft: (1, 0, "one", nil))], failures: ["create one": [.done]])
            await onServer(server.answer) {
                let told = Told(), draft = new(told: told)
                await type("one", in: draft) { server.calls.count == 1 }
                await type("one two", in: draft) { !draft.id.isEmpty && draft.status == .saved && server.calls.count == 2 }
                #expect(draft.id == "new2" && told.created == ["new2"])
                #expect(draft.error == nil)
            }
            #expect(server.calls == ["create one", "save one two"])
            #expect(server.items["new2"]?.draft?.text == "one two")
        }

        @Test func aNewItemThatIsNotFoundIsMadeAgainOnlyWhenThePersonAsks() async {
            let server = DraftServer(failures: ["create one": [Self.lost]])
            await onServer(server.answer) {
                let draft = new()
                await type("one", in: draft) { draft.canTryAgain && StubServer.asked("/instructions") == 1 }
                await settle { draft.canTryAgain }
                #expect(draft.error == Self.notSaved)
                draft.update(Self.text("one two"))
                await staysAway { server.calls.count > 1 || StubServer.asked("/instructions") > 1 }
                #expect(server.calls == ["create one"])
                #expect(StubServer.asked("/instructions") == 1, "looked for once")

                await draft.tryAgain()
                #expect(!draft.canTryAgain && draft.error == nil)
            }
            #expect(server.items.values.map(\.draft?.text) == ["one two"])
        }

        /// The list doesn't have it at once.
        @Test func aLookForANewItemWaitsForTheList() async {
            let server = DraftServer(failures: ["create one": [.done]])
            await onServer(server.answer) {
                let draft = new(lookAfter: .milliseconds(400)), clock = ContinuousClock()
                await type("one", in: draft) { server.calls.count == 1 }
                let start = clock.now
                await draft.tryAgain()
                #expect(clock.now - start > .milliseconds(200))
                #expect(!draft.id.isEmpty)
            }
            #expect(server.calls == ["create one"])
        }

        @Test func aNewItemWhoseDraftCouldNotBeReadIsNotMadeTwice() async {
            let server = DraftServer(failures: ["read": Self.unreadable])
            await onServer(server.answer) {
                let draft = new()
                await type("one", in: draft) { draft.canTryAgain }
                #expect(draft.error == Self.notSaved)
                await type("one two", in: draft) { server.calls.count == 2 }
                #expect(draft.error == nil)
            }
            #expect(server.calls == ["create one", "save one two"])
        }

        /// Refused, so it isn't there: the next edit makes it.
        @Test func aRefusedNewItemIsMadeByTheNextEdit() async {
            let server = DraftServer(failures: ["create one": [.notDone(.status(400, #"{"error":"No"}"#))]])
            await onServer(server.answer) {
                let draft = new()
                await type("one", in: draft) { draft.canTryAgain }
                #expect(draft.error == "No")
                await type("one two", in: draft) { !draft.id.isEmpty }
            }
            #expect(server.items.count == 1)
        }

        @Test func aNewItemIsCommittedAtOnce() async {
            let server = DraftServer()
            await onServer(server.answer) {
                let draft = new()
                draft.update(Self.text("one"))
                #expect(await draft.commit() == 1)
            }
            #expect(server.calls == ["create one", "commit"])
        }

        // MARK: Left with nothing in it

        @Test func anEmptiedNewItemStaysWhileItsPageIsOpen() async {
            let server = DraftServer()
            await onServer(server.answer) {
                let told = Told(), draft = new(told: told)
                await type("one", in: draft) { !draft.id.isEmpty }
                await type("", in: draft) { server.calls.count == 2 && draft.status == .saved }
                await type("two", in: draft) { server.calls.count == 3 && draft.status == .saved }
                draft.leave()
                await staysAway { !told.left.isEmpty }
            }
            #expect(server.items["new1"]?.draft?.text == "two")
            #expect(server.calls == ["create one", "save ", "save two"])
        }

        @Test func anItemWithoutAVersionThatIsLeftEmptyGoes() async {
            let server = DraftServer()
            await onServer(server.answer) {
                let told = Told(), draft = new(told: told)
                await type("one", in: draft) { !draft.id.isEmpty }
                draft.update(Self.empty)
                draft.leave()
                await settle { !told.left.isEmpty }
                #expect(told.left == ["new1"])
            }
            #expect(server.items.isEmpty)
        }

        @Test func anEmptyItemWaitedForByTheLibraryStays() async {
            let server = DraftServer(["i": item(0, draft: "")])
            await onServer(server.answer) {
                let draft = await opened(version: 0)
                draft.isKept = { $0 == "i" }
                draft.leave()
                await staysAway { !server.calls.isEmpty }
            }
            #expect(server.items["i"] != nil)
        }

        @Test func whatWasWrittenSomewhereElseSinceStays() async {
            let server = DraftServer(["i": item(0, draft: "")])
            await onServer(server.answer) {
                let told = Told(), draft = await opened(version: 0, told: told)
                server.saveElsewhere("theirs")
                draft.leave()
                await staysAway { !told.left.isEmpty }
            }
            #expect(server.items["i"]?.draft?.text == "theirs")
        }

        /// Left, and opened again before the last save has its answer, as when a part is picked for it.
        @Test func anEmptiedItemThatIsOpenAgainStaysAndIsWrittenOn() async {
            let server = DraftServer(["i": item(0, draft: "one")])
            await onServer(server.answer) {
                let told = Told(), first = await opened(version: 0, told: told)
                StubServer.heldMethod = "PUT"
                StubServer.isHolding = true
                first.update(Self.empty)
                first.leave()
                await settle { StubServer.asked.last?.hasPrefix("PUT") == true }

                let again = draft(id: "i", told: told)
                let opening = Task { await again.load(published: Self.empty, version: 0, restoreFrom: nil) { "t" } }
                await pass()
                #expect(again.snapshot == nil, "it waits for what the first page still saves")
                StubServer.release()
                await opening.value
                #expect(again.snapshot == Self.empty)
                await pass()
                #expect(server.calls == ["save "])
                await type("two", in: again) { again.status != nil && again.status != .saving }
                #expect(again.status == .saved && again.error == nil)
                #expect(server.items["i"]?.draft?.text == "two")

                again.update(Self.empty)
                again.leave()
                await settle { !told.left.isEmpty }
                #expect(told.left == ["i"], "the page that leaves it empty last removes it")
            }
            #expect(server.items.isEmpty)
        }

        /// Side by side on two pages, the first of which made it.
        @Test func anEmptyItemThatAnotherPageHasOpenGoesWithTheLastOne() async {
            let server = DraftServer()
            await onServer(server.answer) {
                let told = Told(), first = new(told: told)
                await type("one", in: first) { !first.id.isEmpty }
                await type("", in: first) { first.status == .saved && server.items["new1"]?.draft?.text == "" }
                let second = draft(id: "new1", told: told)
                await second.load(published: Self.empty, version: 0, restoreFrom: nil) { "t" }
                second.leave()
                await pass()
                #expect(told.left.isEmpty && server.items["new1"] != nil)

                first.leave()
                await settle { !told.left.isEmpty }
                #expect(told.left == ["new1"])
            }
            #expect(server.items.isEmpty)
        }

        /// Left before it was even made.
        @Test func aNewItemThatIsEmptiedAndLeftWhileItIsMadeGoes() async {
            let server = DraftServer()
            await onServer(server.answer) {
                let told = Told(), draft = new(told: told)
                StubServer.isHolding = true
                draft.update(Self.text("one"))
                await settle { !StubServer.asked.isEmpty }
                draft.update(Self.empty)
                draft.leave()
                StubServer.release()
                await settle { !told.left.isEmpty }
                #expect(told.left == ["new1"])
            }
            #expect(server.items.isEmpty)
        }

        /// The draft that follows a commit has the revision that the emptied one had.
        @Test(arguments: [
            DraftServer.Item(versions: ["theirs"], draft: (1, 1, "", nil), revs: 1), DraftServer.Item(draft: (1, 0, "theirs", nil), revs: 1),
        ]) fileprivate func whatIsThereNowAtTheSameRevisionStays(now: DraftServer.Item) async {
            let server = DraftServer(["i": item(0, draft: "")])
            await onServer(server.answer) {
                let told = Told(), draft = await opened(version: 0, told: told)
                server.replace("i", by: now)
                draft.leave()
                await pass()
                #expect(told.left.isEmpty)
            }
            #expect(server.calls.isEmpty)
            #expect(server.items["i"]?.draft?.text == now.draft?.text)
        }

        private func pass() async { try? await Task.sleep(for: .milliseconds(120)) }

        /// The page and its state are gone before the save goes out.
        @Test func theLastEditIsSavedAlsoWhenThePageIsGone() async {
            let server = DraftServer(["i": item(1)])
            await onServer(server.answer) {
                var draft: VersionedDraft<InstructionSnapshot>? = await opened(version: 1)
                draft?.update(Self.text("last"))
                draft?.leave()
                draft = nil
                await settle { server.items["i"]?.draft != nil }
            }
            #expect(server.items["i"]?.draft?.text == "last")
        }

        // MARK: A New part box

        private func editor(_ told: @escaping (String) -> Void) -> (InstructionEditorModel, box: Int) {
            let model = InstructionEditorModel(draft: VersionedDraft(type: "instructions", id: "INS-1", delay: .seconds(3600)))
            model.getToken = { "t" }
            model.toast = told
            model.listedParts = { ["a-old"] }
            model.sync(InstructionSnapshot(name: "VC", blocks: [.newPart(name: "Tone", text: "one")]))
            return (model, model.items.first { if case .box = $0.segment { return true }; return false }!.id)
        }

        private func placed(_ model: InstructionEditorModel) -> String? {
            if case .part(let id, nil)? = model.snapshot.blocks.first { return id }
            return nil
        }

        /// Its answer is lost, and the box is left again as it was, or with more in it.
        @Test(arguments: ["one", "one two"]) func aNewPartBoxMakesOnePart(then text: String) async {
            let old = DraftServer.Item(versions: ["one"], isPart: true)
            let server = DraftServer(["a-old": old], failures: ["create one": [.done]])
            await onServer(server.answer) {
                var said: [String] = []
                let (model, box) = editor { said.append($0) }
                model.createNewPart(box)
                await settle { !said.isEmpty }
                #expect(said == [lostText])
                #expect(placed(model) == nil)
                model.updateNewPart(box, name: "Tone", text: text)
                model.createNewPart(box)
                await settle { placed(model) != nil }
                #expect(placed(model) == "new2")
            }
            #expect(server.items.count == 2)
            #expect(server.items["new2"]?.versions == (text == "one" ? ["one"] : ["one", text]))
        }

        /// Typed on while the part is being made: still being typed in, it stays a box.
        @Test func aNewPartBoxTypedInMeanwhileBecomesTheNextVersion() async {
            let server = DraftServer()
            await onServer(server.answer) {
                let (model, box) = editor { _ in }
                StubServer.isHolding = true
                model.createNewPart(box)
                await settle { StubServer.asked("/part") == 1 }
                model.updateNewPart(box, name: "Tone", text: "one two")
                StubServer.release()
                await settle { !server.calls.isEmpty }
                try? await Task.sleep(for: .milliseconds(30))
                #expect(placed(model) == nil)
                model.createNewPart(box)
                await settle { placed(model) != nil }
                #expect(placed(model) == "new1")
            }
            #expect(server.items.mapValues(\.versions) == ["new1": ["one", "one two"]])
        }

        /// Not there: the commit of the instruction makes it, and a second leaving doesn't.
        @Test func aNewPartThatIsNotFoundStaysABox() async {
            let server = DraftServer(failures: ["create one": [Self.lost]])
            await onServer(server.answer) {
                var said = 0
                let (model, box) = editor { _ in said += 1 }
                model.createNewPart(box)
                await settle { said == 1 }
                model.createNewPart(box)
                await settle { StubServer.asked("/parts") == 1 }
                try? await Task.sleep(for: .milliseconds(30))
                #expect(placed(model) == nil && said == 1)
            }
            #expect(server.calls == ["create one"])
        }

        /// The draft that a lost try left is this one.
        @Test func aPartsNewVersionGoesOnFromTheDraftOfALostTry() async throws {
            let server = DraftServer(["p": DraftServer.Item(versions: ["one"], isPart: true)], failures: ["save two": [.done]])
            let version = try await onServer(server.answer) {
                try await VersioningService.commitPart(token: "t", partId: "p", base: 1, snapshot: PartSnapshot(name: "Tone", text: "two"))
            }
            #expect(version == 2)
            #expect(server.items["p"]?.versions == ["one", "two"])

            server.saveElsewhere("theirs", id: "p")
            await onServer(server.answer) {
                #expect(await failure {
                    _ = try await VersioningService.commitPart(token: "t", partId: "p", base: 2, snapshot: PartSnapshot(name: "Tone", text: "three"))
                } != nil)
            }
            #expect(server.items["p"]?.draft?.text == "theirs")
        }
    }
}
