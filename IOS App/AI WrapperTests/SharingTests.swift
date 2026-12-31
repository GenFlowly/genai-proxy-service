import Combine
import Foundation
import SwiftUI
import Testing
import UIKit
@testable import AI_Wrapper

/// Who has access to what, and who is blocked, as the server keeps it.
private nonisolated final class AccessServer: @unchecked Sendable {
    enum Failure {
        /// Refused, or lost on the way there.
        case notDone(StubServer.Answer)
        /// Done, and the answer lost.
        case done
    }

    private let lock = NSLock()
    private var state: (access: [String: String], blocks: Set<String>, calls: [String])
    private var failures: [String: [Failure]]
    /// Whose the items are, as the server tells it.
    private let owner: String

    init(access: [String: String] = [:], blocks: Set<String> = [], owner: String = "mara", failures: [String: [Failure]] = [:]) {
        state = (access, blocks, [])
        self.owner = owner
        self.failures = failures
    }

    var access: [String: String] { lock.withLock { state.access } }
    var blocks: Set<String> { lock.withLock { state.blocks } }
    /// Every change that arrived: "share ada EDIT", "unshare ada", "block mara", "unblock mara".
    var calls: [String] { lock.withLock { state.calls } }

    func answer(_ request: URLRequest) -> StubServer.Answer {
        let url = request.url!, path = url.path, method = request.httpMethod ?? "GET"
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let body = (try? JSONSerialization.jsonObject(with: request.sentBody)) as? [String: Any] ?? [:]
        let target = (body["targetCustomerId"] as? String) ?? query.first { $0.name == "targetCustomerId" }?.value
        return lock.withLock {
            switch (method, path) {
            case ("GET", _) where path.hasSuffix("/shared") || path.hasSuffix("/shared-users"):
                let people = state.access.sorted { $0.key < $1.key }.map { #"{"customerId":"\#($0.key)","username":"\#($0.key)","role":"\#($0.value)"}"# }
                return .status(200, "[\(people.joined(separator: ","))]")
            case ("GET", _) where path.hasSuffix("/shared-item/owner"):
                return .status(200, #"{"ownerCustomerId":"\#(owner)","canBlock":true,"canRemove":true,"alreadyReported":false}"#)
            case ("POST", _) where path.hasSuffix("/share"):
                let role = body["role"] as? String ?? ""
                return change("share \(target ?? "") \(role)") { state.access[target ?? ""] = role }
            case ("DELETE", _) where path.hasSuffix("/share"):
                return change("unshare \(target ?? "")") { state.access[target ?? ""] = nil }
            case ("POST", _) where path.hasSuffix("/blocks"):
                let person = target ?? "mara"
                return change("block \(person)") { _ = state.blocks.insert(person) }
            case ("DELETE", _) where path.contains("/blocks"):
                let named = url.lastPathComponent
                let person = named == "blocks" || named.hasPrefix("item:") ? "mara" : named
                return change("unblock \(person)") { _ = state.blocks.remove(person) }
            default:
                return .status(404)
            }
        }
    }

    private func change(_ call: String, _ make: () -> Void) -> StubServer.Answer {
        state.calls.append(call)
        guard var waiting = failures[call], !waiting.isEmpty else { make(); return .status(200, "{}") }
        let failure = waiting.removeFirst()
        failures[call] = waiting
        guard case .notDone(let answer) = failure else { make(); return .status(502) }
        return answer
    }
}

nonisolated extension URLRequest {
    /// A URLProtocol gets the body as a stream.
    var sentBody: Data {
        guard let stream = httpBodyStream else { return httpBody ?? Data() }
        stream.open()
        defer { stream.close() }
        var data = Data(), buffer = [UInt8](repeating: 0, count: 4096)
        while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 { data.append(contentsOf: buffer[..<count]) }
        return data
    }
}

/// The time between two tries of a call, which a test lets pass.
@MainActor
final class Pause {
    private(set) var isOn = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private var isOver = false

    func wait() async {
        isOn = true
        if !isOver { await withCheckedContinuation { waiting.append($0) } }
    }

    func end() {
        isOver = true
        waiting.forEach { $0.resume() }
        waiting = []
    }
}

private func person(_ name: String, _ role: String = "VIEW") -> SearchUserResponse {
    SearchUserResponse(customerId: name, name: nil, username: name, picture: nil, role: role)
}

extension RepeatedChangesTests {
    /// Sharing and blocking: what the last word on somebody's access is.
    @Suite("Sharing and blocking")
    @MainActor
    struct Sharing {
        private let chat = PagedChat([:])
        private static let item = SharedItem.conversation("c")
        private static let updated = "Share settings updated"

        init() { chat.signIn() }

        private var told: [String] { chat.toasts.toasts.map(\.message) }

        /// A share sheet on the screen, how often it was closed by its save, and how often the page behind it was told that
        /// the people may be others.
        @MainActor private final class Sheet {
            let model: ShareSheetModel
            var closed = 0, saved = 0, changed = 0
            init(_ item: SharedItem, isOwner: Bool = true) {
                model = ShareSheetModel(item: item, isOwner: isOwner)
                model.isOpen = true
            }
        }

        private func opened(_ item: SharedItem = item, isOwner: Bool = true) async -> Sheet {
            let sheet = Sheet(item, isOwner: isOwner)
            await sheet.model.load(auth: chat.auth)
            return sheet
        }

        private func save(_ sheet: Sheet) async {
            await sheet.model.save(auth: chat.auth, toasts: chat.toasts, onPeopleChange: { sheet.changed += 1 }, onClose: { sheet.closed += 1 }) { _ in
                sheet.saved += 1
                chat.toasts.showToast(Self.updated)
            }
        }

        /// Runs `older`, whose first try fails, then `newer` while the second one is due, and then lets that time pass.
        private func overtaken(on server: AccessServer, _ older: @escaping () async -> Void, by newer: () async -> Void) async {
            let pause = Pause()
            await onServer(server.answer, wait: { _ in await pause.wait() }) {
                let first = Task { await older() }
                await settle { pause.isOn }
                #expect(pause.isOn)
                await newer()
                pause.end()
                await first.value
            }
        }

        // MARK: Access

        @Test(arguments: [SharedItem.conversation("c"), .instruction("i"), .part("p")])
        func aGrantThatWaitsDoesNotBringBackAPersonWhoWasRemovedSince(item: SharedItem) async {
            let server = AccessServer(failures: ["share ada EDIT": [.notDone(.status(500))]])
            let first = Sheet(item)
            var second: Sheet?
            await overtaken(on: server) {
                await first.model.load(auth: chat.auth)
                first.model.mode = .specific
                first.model.selectedUsers = [person("ada", "EDIT")]
                await save(first)
            } by: {
                #expect(first.model.isSaving)
                first.model.isOpen = false
                let sheet = await opened(item)
                #expect(sheet.model.mode == .privateMode)
                await save(sheet)
                second = sheet
            }
            #expect(server.access.isEmpty)
            #expect(server.calls == ["unshare PUBLIC", "share ada EDIT", "unshare PUBLIC", "unshare ada"])
            #expect(told == [Self.updated], "the older one ends without a word")
            #expect(first.closed == 0, "its sheet is gone, and the one that is open isn't its own")
            #expect(second?.closed == 1)
        }

        private static let everyone = PublicShare.customerId
        private static let items = [SharedItem.conversation("c"), .instruction("i"), .part("p")]

        /// Gives `person` access from a sheet that is closed while the call is on its way, runs `then` with the sheet that
        /// opened after it, and lets the first call arrive.
        private func closedWhileSaving(
            _ item: SharedItem = item, to whom: String, isOwner: Bool = true, then: (_ second: Sheet, _ saving: () -> Task<Void, Never>) async -> Void
        ) async -> (first: Sheet, second: Sheet) {
            let first = await opened(item, isOwner: isOwner)
            first.model.mode = whom == Self.everyone ? .publicMode : .specific
            if whom != Self.everyone { first.model.add(person(whom)) }
            StubServer.heldMethod = "POST"
            StubServer.isHolding = true
            let older = Task { await save(first) }
            await settle { StubServer.asked.last?.hasPrefix("POST") == true }
            StubServer.isHolding = false
            first.model.isOpen = false
            let second = await opened(item, isOwner: isOwner)
            #expect(second.model.mode == .privateMode, "the list doesn't show what is on its way")
            await then(second) { Task { await save(second) } }
            StubServer.release()
            await older.value
            return (first, second)
        }

        /// The server reads the whole chat before it gives the access: a removal that overtakes that takes nothing away.
        @Test(arguments: items, [everyone, "ada"])
        func whatIsSavedAsPrivateIsPrivateAlsoWhenAGrantWasOnItsWay(item: SharedItem, whom: String) async {
            let server = AccessServer()
            await onServer(server.answer) {
                var newer: Task<Void, Never>?
                let (first, second) = await closedWhileSaving(item, to: whom) { _, saving in
                    newer = saving()
                    await changesWait()
                    #expect(!server.calls.contains("unshare \(whom)"))
                }
                await newer?.value
                #expect(first.saved == 0 && first.closed == 0)
                #expect(second.saved == 1 && second.closed == 1)
            }
            #expect(server.access.isEmpty)
            #expect(server.calls.contains("share \(whom) VIEW"))
            #expect(told == [Self.updated])
        }

        /// It says who has access. The sheet can be closed, by its X or by a tap beside it, before its save has ended.
        @Test(arguments: [true, false], [true, false]) func thePageHearsOfEverySaveThatEnded(isOpen: Bool, isDone: Bool) async {
            let server = AccessServer(failures: isDone ? [:] : ["share PUBLIC VIEW": [.notDone(.status(403))]])
            await onServer(server.answer) {
                let sheet = await opened()
                sheet.model.mode = .publicMode
                StubServer.isHolding = true
                let saving = Task { await save(sheet) }
                await settle { StubServer.asked("/share") == 1 }
                sheet.model.isOpen = isOpen
                #expect(sheet.changed == 0)
                StubServer.release()
                await saving.value
                #expect(sheet.changed == 1 && sheet.closed == (isOpen ? 1 : 0))
            }
            #expect(server.access == (isDone ? ["PUBLIC": "VIEW"] : [:]))
        }

        /// It takes their access away, also when only the answer is missing.
        @Test(arguments: [nil, AccessServer.Failure.done, .notDone(.status(403))]) fileprivate func thePageHearsOfABlockThatEnded(failure: AccessServer.Failure?) async {
            await onServer(AccessServer(access: ["mara": "VIEW"], failures: failure.map { ["block mara": [$0]] } ?? [:]).answer) {
                let sheet = await opened()
                await sheet.model.block(person("mara"), auth: chat.auth, toasts: chat.toasts) { sheet.changed += 1 }
                #expect(sheet.changed == 1)
            }
        }

        /// iOS lets the app go on for a moment after it was closed, when it is asked to.
        @Test(arguments: [true, false]) func aChangeOfAccessGoesOnWhenTheAppIsClosed(bySheet: Bool) async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["PUBLIC": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened(.part("p"))
                sheet.model.mode = .privateMode
                #expect(!BackgroundTime.names.contains("sharing"))
                StubServer.isHolding = true
                let change = Task {
                    if bySheet { return await save(sheet) }
                    await PartLibrary.set(Self.part(.public), isIn: false, auth: chat.auth, toasts: chat.toasts) { nil }
                }
                await settle { StubServer.asked("/share") == 1 }
                chat.auth.logout()
                #expect(BackgroundTime.names.contains("sharing"))
                StubServer.release()
                await change.value
                #expect(!BackgroundTime.names.contains("sharing"))
            }
            #expect(server.access.isEmpty)
        }

        @Test func thePagesThatSayWhoHasAccessReadItAgain() throws {
            let pages = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AI Wrapper/Views/Instructions")
            var sheets = 0
            for file in try FileManager.default.contentsOfDirectory(at: pages, includingPropertiesForKeys: nil) where file.pathExtension == "swift" {
                for call in try String(contentsOf: file, encoding: .utf8).components(separatedBy: "ShareModal(").dropFirst() {
                    sheets += 1
                    #expect(call.prefix { $0 != "\n" }.contains("onPeopleChange: { Task { await "), "\(file.lastPathComponent)")
                }
            }
            #expect(sheets == 2)
        }

        /// The list of the second sheet was read before the server made the change of the first one.
        @Test(arguments: [("EDIT", "VIEW"), ("VIEW", "EDIT")]) func whoeverIsShownWithARoleHasThatRoleAfterTheSave(given: String, shown: String) async {
            let server = AccessServer(access: ["ada": shown])
            await onServer(server.answer) {
                let first = await opened()
                first.model.setRole(person("ada"), given)
                StubServer.heldMethod = "POST"
                StubServer.isHolding = true
                let older = Task { await save(first) }
                await settle { StubServer.asked.last?.hasPrefix("POST") == true }
                first.model.isOpen = false
                let second = await opened()
                #expect(second.model.selectedUsers.map(\.role) == [shown])
                StubServer.release()
                await older.value
                #expect(server.access == ["ada": given])
                await save(second)
            }
            #expect(server.access == ["ada": shown])
            #expect(server.calls.suffix(1) == ["share ada \(shown)"])
        }

        /// An editor gave a person access, and may take that away. Everyone's isn't theirs to take.
        @Test(arguments: items) func anEditorsGrantOnItsWayIsTakenAwayToo(item: SharedItem) async {
            let server = AccessServer()
            await onServer(server.answer) {
                var newer: Task<Void, Never>?
                _ = await closedWhileSaving(item, to: "ada", isOwner: false) { _, saving in
                    newer = saving()
                    await changesWait()
                }
                await newer?.value
            }
            #expect(server.access.isEmpty)
            #expect(server.calls == ["share ada VIEW", "unshare ada"])
            #expect(told == [Self.updated])
        }

        /// The server refuses to take away an access that it never gave.
        @Test func anEditorHearsNothingOfAGrantThatGaveNone() async {
            let forbidden = StubServer.Answer.status(403, #"{"code":"CONVERSATION_UNSHARE_FORBIDDEN","error":"No"}"#)
            let failures: [String: [AccessServer.Failure]] = ["share ada VIEW": [.notDone(Self.blocked)], "unshare ada": [.notDone(forbidden)]]
            for (calls, busy, says) in [(ChangeCalls(), nil, Self.updated), (ChangeCalls(), StubServer.Answer.status(502), "May still be able to open it: @ada.")] {
                var failures = failures
                if let busy { failures["share ada VIEW"]?.insert(.notDone(busy), at: 0) }
                let server = AccessServer(failures: failures)
                await onServer(server.answer, calls: calls) {
                    let sheet = await opened(isOwner: false)
                    sheet.model.mode = .specific
                    sheet.model.add(person("ada"))
                    await save(sheet)
                    await save(await opened(isOwner: false))
                }
                #expect(chat.toasts.toasts.last?.message == says)
                #expect(server.calls.last == "unshare ada")
            }
        }

        @Test func aRemovalDoesNotWaitForeverAndSaysWhoMayStillGetIn() async {
            let server = AccessServer()
            await onServer(server.answer, calls: ChangeCalls(longestWait: .milliseconds(150))) {
                _ = await closedWhileSaving(to: Self.everyone) { second, saving in
                    await saving().value
                    #expect(server.calls == ["unshare PUBLIC"])
                    #expect(told == ["May still be able to open it: everyone."])
                    #expect(second.saved == 0 && second.closed == 1)
                }
            }
        }

        /// A gateway gave up on the grant. Its server may still be at work.
        @Test func aGrantWithoutAnAnswerMayStillCome() async {
            for (calls, says) in [(ChangeCalls(), "May still be able to open it: @ada."), (ChangeCalls(timeAtWork: .zero), Self.updated)] {
                let server = AccessServer(failures: ["share ada VIEW": [.done]])
                let pause = Pause()
                await onServer(server.answer, calls: calls, wait: { _ in await pause.wait() }) {
                    let first = await opened()
                    first.model.mode = .specific
                    first.model.add(person("ada"))
                    let older = Task { await save(first) }
                    await settle { pause.isOn }
                    let second = await opened()
                    second.model.mode = .privateMode
                    await save(second)
                    pause.end()
                    await older.value
                }
                #expect(server.access.isEmpty)
                #expect(chat.toasts.toasts.last?.message == says)
            }
        }

        /// However long it is out, as in an app that was asleep. The two minutes are for one that got no answer.
        @Test func aCallThatIsStillOutIsNotForgotten() async {
            let calls = ChangeCalls(longestWait: .milliseconds(10), timeAtWork: .milliseconds(30))
            func access(_ role: String?, _ number: Int) -> Setting {
                Setting(things: [.access(Self.item, customerId: Self.everyone)], value: role, account: "a", number: number)
            }
            let call = calls.goesOut(access("VIEW", 1))
            // Longer than either.
            try? await Task.sleep(for: .milliseconds(60))
            #expect(calls.mayUndo(access(nil, 2)))
            calls.end(call, isDone: false)
            #expect(!calls.mayUndo(access(nil, 2)))
        }

        /// Published again while the save still has somebody to give access to. Its own removal was done by then, or refused.
        @Test(arguments: [true, false]) func aSaveSaysNothingOnceAnAccessOfItHasANewerChange(isRefused: Bool) async {
            let server = AccessServer(access: ["PUBLIC": "VIEW"], failures: [
                "unshare PUBLIC": isRefused ? [.notDone(.status(403))] : [], "share ada VIEW": [.notDone(.status(502))],
            ])
            let sheet = Sheet(.part("p"))
            await overtaken(on: server) {
                await sheet.model.load(auth: chat.auth)
                sheet.model.mode = .specific
                sheet.model.selectedUsers = [person("ada")]
                await save(sheet)
            } by: {
                #expect(server.calls == ["unshare PUBLIC", "share ada VIEW"])
                _ = await set(Self.everyone, role: "VIEW")
            }
            #expect(server.access == ["PUBLIC": "VIEW", "ada": "VIEW"])
            #expect(told.isEmpty && sheet.saved == 0 && sheet.closed == 1)
        }

        private static func part(_ visibility: PartVisibility) -> PartResponse {
            PartResponse(id: "p", version: 1, name: "Tone", text: "", role: "OWNER", creatorId: "CU", visibility: visibility)
        }

        /// Presses Publish or Unpublish on the page of a part, which then reads the part.
        private func press(isIn: Bool, on server: AccessServer) async -> (reads: Int, inList: PartVisibility?) {
            var reads = 0
            chat.auth.myParts = [Self.part(isIn ? .private : .public)]
            defer { chat.auth.myParts = [] }
            await onServer(server.answer) {
                await PartLibrary.set(Self.part(isIn ? .private : .public), isIn: isIn, auth: chat.auth, toasts: chat.toasts) {
                    reads += 1
                    return Self.part(server.access["PUBLIC"] == nil ? .private : .public)
                }
            }
            return (reads, chat.auth.myParts.first?.visibility)
        }

        /// It was made, and only the answer is missing, or it wasn't.
        private static let noAnswers: [AccessServer.Failure] = [
            .done, .notDone(.status(500)), .notDone(.status(502)), .notDone(.status(503)), .notDone(.status(504)), .notDone(.lost(.networkConnectionLost)),
        ]

        @Test(arguments: [true, false]) func aPublishThatGotNoAnswerIsNotSaidToHaveFailedAndThePartIsReadAgain(isIn: Bool) async {
            for failure in Self.noAnswers {
                let call = isIn ? "share PUBLIC VIEW" : "unshare PUBLIC"
                let server = AccessServer(
                    access: isIn ? [:] : ["PUBLIC": "VIEW"], failures: [call: Array(repeating: failure, count: APIClient.defaultRetries + 1)]
                )
                let (reads, inList) = await press(isIn: isIn, on: server)
                #expect(told == [isIn ? "Access may not be saved: everyone." : "May still be able to open it: everyone."], "\(failure)")
                #expect(reads == 1)
                #expect(inList == (server.access.isEmpty ? .private : .public))
                chat.toasts.clear()
            }
        }

        /// The person signs out while the page still reads it.
        @Test func aPartThatIsReadLateIsNotInTheNextPersonsList() async {
            chat.auth.wipeDevice = {}
            await onServer(AccessServer().answer) {
                await PartLibrary.set(Self.part(.private), isIn: true, auth: chat.auth, toasts: chat.toasts) {
                    chat.auth.logout()
                    chat.signIn(as: "second")
                    return Self.part(.public)
                }
            }
            #expect(chat.auth.myParts.isEmpty)
        }

        /// Its only try fails after that.
        @Test func anUnpublishThatFailsSaysNothingOnceANewerChangeHasBegun() async {
            let server = AccessServer(access: ["PUBLIC": "VIEW"], failures: ["unshare PUBLIC": [.notDone(.status(500))]])
            var reads = 0
            await onServer(server.answer) {
                StubServer.isHolding = true
                let older = Task {
                    await PartLibrary.set(Self.part(.public), isIn: false, auth: chat.auth, toasts: chat.toasts) { reads += 1; return nil }
                }
                await settle { StubServer.asked("/share") == 1 }
                let newer = Task { await set(Self.everyone, role: "VIEW") }
                await changesWait()
                StubServer.release()
                await older.value
                _ = await newer.value
            }
            #expect(server.calls == ["unshare PUBLIC", "share PUBLIC VIEW"])
            #expect(told.isEmpty && reads == 0)
        }

        /// The save of the sheet that came after it says who has access now.
        @Test func aPublishSaysNothingOnceANewerChangeHasBegun() async {
            let server = AccessServer(failures: ["share PUBLIC VIEW": [.notDone(.status(502)), .notDone(.status(502))]])
            var pressed: (reads: Int, inList: PartVisibility?)?
            let pause = Pause()
            await onServer(server.answer, wait: { _ in await pause.wait() }) {
                let older = Task {
                    await PartLibrary.set(Self.part(.private), isIn: true, auth: chat.auth, toasts: chat.toasts) { pressed = (1, nil); return nil }
                }
                await settle { pause.isOn }
                _ = await set(Self.everyone, role: nil)
                chat.toasts.clear()
                pause.end()
                await older.value
            }
            #expect(told.isEmpty && pressed == nil)
        }

        @Test func aPublishThatWasRefusedChangesNothingOnThePage() async {
            let blocked = StubServer.Answer.status(403, #"{"code":"PART_SHARE_FORBIDDEN","error":"No"}"#)
            let gone = StubServer.Answer.status(404, #"{"code":"PART_NOT_FOUND","params":{"name":"p"},"error":"No"}"#)
            for (answer, says) in [(blocked, "Only the part's creator and people it's shared with to edit can share it."), (gone, "This part doesn't exist any more, or you can't see it.")] {
                let (reads, inList) = await press(isIn: true, on: AccessServer(failures: ["share PUBLIC VIEW": [.notDone(answer)]]))
                #expect(told == [says])
                #expect(reads == 0 && inList == .private)
                chat.toasts.clear()
            }
        }

        @Test func aPublishThatWasMadeSaysSoAndIsInTheList() async {
            let (reads, inList) = await press(isIn: true, on: AccessServer())
            #expect(told == ["Tone is in the Library now. Anyone can use it."])
            #expect(reads == 1 && inList == .public)
        }

        /// The owner's word, whatever the list says; an editor's would be refused.
        @Test(arguments: [true, false]) func onlyTheOwnersSaveTakesEveryonesAccessAwayUnasked(isOwner: Bool) async {
            let server = AccessServer(access: ["ben": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened(isOwner: isOwner)
                sheet.model.add(person("ada"))
                await save(sheet)
                #expect(server.calls == (isOwner ? ["unshare PUBLIC"] : []) + ["share ada VIEW"])
                sheet.model.mode = .publicMode
            }
            #expect(told == [Self.updated])
        }

        private func set(_ whom: String, role: String?, on item: SharedItem = .part("p")) async -> Result<SharingFailure?, Error> {
            let access = Access(item: item, customerId: whom, role: role)
            do { return .success(try await SharingService.setAccess(access, of: person(whom), token: "t")) } catch { return .failure(error) }
        }

        private func isReplaced(_ result: Result<SharingFailure?, Error>?) -> Bool {
            if case .failure(let error) = result { return error.isReplaced }
            return false
        }

        /// Publish and Unpublish, each on its way when the sheet of the same part is saved, or when the other one is pressed.
        @Test(arguments: [true, false], [true, false]) func aPublishOnItsWayIsWaitedFor(publishes: Bool, bySheet: Bool) async {
            let server = AccessServer(access: publishes ? [:] : ["PUBLIC": "VIEW"])
            await onServer(server.answer) {
                StubServer.isHolding = true
                let older = Task { await set(Self.everyone, role: publishes ? "VIEW" : nil) }
                await settle { StubServer.asked("/share") == 1 }
                StubServer.isHolding = false
                let newer = Task {
                    if bySheet { await save(await opened(.part("p"))) } else { _ = await set(Self.everyone, role: publishes ? nil : "VIEW") }
                }
                await changesWait()
                #expect(server.calls.isEmpty)
                StubServer.release()
                #expect(isReplaced(await older.value), "the newer one says how it went")
                await newer.value
            }
            #expect(server.access == (publishes ? [:] : ["PUBLIC": "VIEW"]))
        }

        /// The list still shows who is just being removed.
        @Test func whoeverIsKeptIsKeptAlsoWhenTheirRemovalWasOnItsWay() async {
            let server = AccessServer(access: ["ada": "VIEW"])
            await onServer(server.answer) {
                let first = await opened()
                first.model.mode = .privateMode
                StubServer.isHolding = true
                let older = Task { await save(first) }
                await settle { StubServer.asked("/share") == 1 }
                StubServer.isHolding = false
                let newer = Task { await save(await opened()) }
                await changesWait()
                StubServer.release()
                await older.value
                await newer.value
            }
            #expect(server.access == ["ada": "VIEW"])
            #expect(told == [Self.updated])
        }

        /// Everyone's access takes the place of the people's own.
        @Test func nobodyLosesTheirAccessToOneForEveryoneThatIsNotGiven() async {
            for (failures, access, says) in [
                (["share PUBLIC VIEW": [AccessServer.Failure.notDone(Self.filtered)]], ["ben": "EDIT"],
                 "Can still open it: @ben. Access not saved: everyone. Can't share this. It contains language that breaks our content rules, so it stays private."),
                ([:], ["PUBLIC": "VIEW"], Self.updated),
            ] {
                let server = AccessServer(access: ["ben": "EDIT"], failures: failures)
                await onServer(server.answer) {
                    let sheet = await opened()
                    sheet.model.mode = .publicMode
                    await save(sheet)
                }
                #expect(server.access == access)
                #expect(server.calls.first == "share PUBLIC VIEW")
                #expect(chat.toasts.toasts.last?.message == says)
            }
        }

        /// Nobody can take back what is given for somebody who has signed out. What they took away stays taken, also when
        /// the next person of this phone saves the same item.
        @Test func afterASignOutNothingIsGivenAndTheRestIsStillTakenAway() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ben": "VIEW", "cleo": "VIEW"], failures: ["share ada VIEW": [.notDone(.status(500))]])
            await onServer(server.answer) {
                let sheet = await opened()
                sheet.model.selectedUsers = [person("ada")]
                StubServer.isHolding = true
                let saving = Task { await save(sheet) }
                await settle { StubServer.asked("/share") == 1 }
                chat.auth.logout()
                chat.signIn(as: "second")
                StubServer.isHolding = false
                let next = await opened(isOwner: false)
                #expect(next.model.selectedUsers.map(\.customerId).contains("ben"), "the list still shows them")
                next.model.add(person("dan"))
                await save(next)
                StubServer.release()
                await saving.value
            }
            #expect(server.access == ["dan": "VIEW"])
            #expect(told == [Self.updated])
        }

        /// Everyone's access takes the place of theirs, and isn't given any more once its person has signed out.
        @Test(arguments: [true, false]) func theRestIsTakenAwayOnlyWhenEveryoneHasAccess(isOut: Bool) async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ben": "EDIT"])
            await onServer(server.answer) {
                let sheet = await opened()
                sheet.model.mode = .publicMode
                StubServer.isHolding = true
                // The save waits for this one.
                let older: Task<Result<SharingFailure?, Error>, Never>? = isOut ? nil : Task { await set(Self.everyone, role: nil, on: Self.item) }
                if older != nil { await settle { StubServer.asked("/share") == 1 } }
                let saving = Task { await save(sheet) }
                if isOut { await settle { StubServer.asked("/share") == 1 } } else { await changesWait() }
                #expect(StubServer.asked("/share") == 1)
                chat.auth.logout()
                StubServer.release()
                _ = await older?.value
                await saving.value
            }
            #expect(server.calls == (isOut ? ["share PUBLIC VIEW", "unshare ben"] : ["unshare PUBLIC"]))
            #expect(server.access == (isOut ? ["PUBLIC": "VIEW"] : ["ben": "EDIT"]))
            #expect(told.isEmpty)
        }

        /// Nor does the next one's save take it away: it was never given.
        @Test func whomTheLastPersonWasAboutToGiveAccessIsNoConcernOfTheNextOne() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ben": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened(isOwner: false)
                sheet.model.selectedUsers = [person("ada")]
                StubServer.isHolding = true
                let saving = Task { await save(sheet) }
                await settle { StubServer.asked("/share") == 1 }
                chat.auth.logout()
                chat.signIn(as: "second")
                StubServer.release()
                await saving.value
                let next = await opened(isOwner: false)
                next.model.mode = .privateMode
                await save(next)
            }
            #expect(server.calls == ["unshare ben"])
        }

        /// Everyone's access is the owner's to take away: for anybody else it isn't asked, and the sheet says who can.
        @Test(arguments: items) func anEditorIsToldThatEveryonesAccessIsTheOwnersToTakeAway(item: SharedItem) async {
            let server = AccessServer(access: ["PUBLIC": "VIEW", "ben": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened(item, isOwner: false)
                sheet.model.mode = .specific
                sheet.model.add(person("ada"))
                await save(sheet)
                #expect(sheet.saved == 0 && sheet.closed == 1)
            }
            #expect(server.calls == ["share ada VIEW"])
            #expect(told == ["Can still open it: everyone. Only the owner can change that."])
        }

        /// They tried it, and were refused.
        @Test func anEditorsOwnTryForEveryoneIsNotSaidToHaveWorked() async {
            let forbidden = StubServer.Answer.status(403, #"{"code":"CONVERSATION_SHARE_FORBIDDEN","error":"No"}"#)
            let server = AccessServer(failures: ["share PUBLIC VIEW": [.notDone(forbidden)]])
            await onServer(server.answer) {
                let sheet = await opened(isOwner: false)
                sheet.model.mode = .publicMode
                await save(sheet)
                await save(await opened(isOwner: false))
            }
            #expect(server.calls == ["share PUBLIC VIEW"])
            #expect(chat.toasts.toasts.last?.message == Self.updated)
        }

        /// The server names the part by its id.
        @Test func aPartThatIsGoneIsSaidToBeGone() async {
            let gone = StubServer.Answer.status(404, #"{"code":"PART_NOT_FOUND","params":{"name":"p"},"error":"No"}"#)
            let server = AccessServer(access: ["ada": "VIEW"], failures: ["unshare PUBLIC": [.notDone(gone)], "unshare ada": [.notDone(gone)]])
            await onServer(server.answer) {
                let sheet = await opened(.part("p"))
                sheet.model.mode = .privateMode
                await save(sheet)
            }
            #expect(told == ["This part doesn't exist any more, or you can't see it."])
        }

        /// A grant that is held up on its way, and what `then` does after its person has signed out.
        private func signedOutWhileGranting(_ then: (AccessServer) async -> Void) async {
            chat.auth.wipeDevice = {}
            let server = AccessServer()
            await onServer(server.answer) {
                StubServer.heldMethod = "POST"
                StubServer.isHolding = true
                let older = Task { await set("ada", role: "VIEW", on: Self.item) }
                await settle { StubServer.asked("/share") == 1 }
                chat.auth.logout()
                await then(server)
                StubServer.release()
                #expect(isReplaced(await older.value))
            }
        }

        /// The next person doesn't wait for the last one's calls, and hears nothing of them. The same one does, back again.
        @Test func onlyTheAccountThatMadeAnOlderCallWaitsForIt() async {
            await signedOutWhileGranting { server in
                chat.signIn(as: "second")
                let next = await set("ada", role: nil, on: Self.item)
                #expect(server.calls == ["unshare ada"])
                if case .success(nil) = next {} else { Issue.record("\(next)") }

                chat.auth.logout()
                chat.signIn()
                let back = Task { await set("ada", role: nil, on: Self.item) }
                await changesWait()
                #expect(server.calls.count == 1)
                StubServer.release()
                _ = await back.value
                #expect(server.calls == ["unshare ada", "share ada VIEW", "unshare ada"])
                #expect(server.access.isEmpty)
            }
        }

        /// The server may still be making the grant when its person has signed out.
        @Test func aRemovalWaitsForAnOlderGrantAlsoAfterASignOut() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer()
            await onServer(server.answer) {
                var newer: Task<Void, Never>?
                _ = await closedWhileSaving(to: Self.everyone) { _, saving in
                    newer = saving()
                    await changesWait()
                    chat.auth.logout()
                    chat.signIn(as: "second")
                    await staysAway { !server.calls.isEmpty }
                }
                await newer?.value
            }
            #expect(server.calls == ["share PUBLIC VIEW", "unshare PUBLIC"])
            #expect(server.access.isEmpty && told.isEmpty)
        }

        @Test func aGrantThatWaitsForAnOlderRemovalIsGivenUpAsItsPersonSignsOut() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ada": "VIEW"])
            await onServer(server.answer) {
                StubServer.isHolding = true
                let older = Task { await set("ada", role: nil, on: Self.item) }
                await settle { StubServer.asked("/share") == 1 }
                var given: Result<SharingFailure?, Error>?
                let newer = Task { given = await set("ada", role: "EDIT", on: Self.item) }
                await changesWait()
                chat.auth.logout()
                await settle { given != nil }
                #expect(isReplaced(given))
                StubServer.release()
                _ = await older.value
                await newer.value
            }
            #expect(server.calls == ["unshare ada"])
        }

        /// A removal that goes on after its person has signed out is still theirs, not the next one's.
        @Test func theNextPersonsSaveGivesNothingBackThatTheLastOneIsTakingAway() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ben": "VIEW", "cleo": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened(isOwner: false)
                sheet.model.mode = .privateMode
                StubServer.heldMethod = "DELETE"
                StubServer.isHolding = true
                let saving = Task { await save(sheet) }
                await settle { StubServer.asked("/share") == 1 }
                chat.auth.logout()
                chat.signIn(as: "second")
                let next = await opened(isOwner: false)
                StubServer.release()
                StubServer.isHolding = true
                await settle { StubServer.asked("/share") == 2 }
                next.model.add(person("dan"))
                await save(next)
                #expect(server.calls == ["unshare ben", "share dan VIEW"])
                StubServer.release()
                await saving.value
            }
            #expect(server.access == ["dan": "VIEW"])
            #expect(told == [Self.updated])
        }

        @Test func aGrantThatWaitsIsNotSentAgainAfterASignOut() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(failures: ["share ada VIEW": [.notDone(.status(502))]])
            var older: Result<SharingFailure?, Error>?
            await overtaken(on: server) {
                older = await set("ada", role: "VIEW")
            } by: {
                chat.auth.logout()
            }
            #expect(server.calls == ["share ada VIEW"])
            #expect(isReplaced(older))
        }

        /// Whom the last person gave access is no business of the next one's.
        @Test func theNextPersonsSaveTakesNothingAwayThatItDoesNotKnowOf() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer()
            await onServer(server.answer) {
                _ = await set("ada", role: "VIEW", on: Self.item)
                chat.auth.logout()
                chat.signIn(as: "second")
                let sheet = Sheet(Self.item, isOwner: false)
                await onlyList([]) { await sheet.model.load(auth: chat.auth) }
                await save(sheet)
            }
            #expect(server.access == ["ada": "VIEW"])
        }

        /// Runs `body` with a server whose list of people is `people`.
        private func onlyList(_ people: [String], _ body: () async -> Void) async {
            let answer = StubServer.answer
            StubServer.answer = AccessServer(access: Dictionary(uniqueKeysWithValues: people.map { ($0, "VIEW") })).answer
            await body()
            StubServer.answer = answer
        }

        @Test func aPublishThatWaitsGivesWayToASaveOfTheSheet() async {
            let server = AccessServer(failures: ["share PUBLIC VIEW": [.notDone(.lost(.networkConnectionLost))]])
            var older: Error?
            await overtaken(on: server) {
                older = await failure { try await PartService.share(token: "t", partId: "p", targetCustomerId: PublicShare.customerId) }
            } by: {
                await save(await opened(.part("p")))
            }
            #expect(older?.isReplaced == true)
            #expect(server.access.isEmpty)
            #expect(told == ["May still be able to open it: everyone."])
        }

        /// Also before its turn has come.
        @Test func aPersonChangedMeanwhileIsLeftToThatChangeAndTheRestIsSaved() async {
            let server = AccessServer(access: ["ben": "VIEW"], failures: ["share ada VIEW": [.notDone(.status(502))]])
            let sheet = Sheet(Self.item)
            await overtaken(on: server) {
                await sheet.model.load(auth: chat.auth)
                sheet.model.selectedUsers = [person("ada"), person("ben", "EDIT"), person("cleo")]
                await save(sheet)
            } by: {
                try? await ConversationService.unshareConversation(token: "t", conversationId: "c", targetCustomerId: "ben")
            }
            #expect(server.access == ["ada": "VIEW", "cleo": "VIEW"])
            #expect(sheet.saved == 0 && sheet.closed == 1 && told.isEmpty, "the newer change says how it went")
        }

        @Test func aChangeOfSomethingElseLeavesTheWaitingOneBe() async {
            let server = AccessServer(failures: ["share ada EDIT": [.notDone(.status(502))]])
            await overtaken(on: server) {
                try? await ConversationService.shareConversation(token: "t", conversationId: "c", targetCustomerId: "ada", role: "EDIT")
            } by: {
                try? await ConversationService.unshareConversation(token: "t", conversationId: "c", targetCustomerId: "ben")
                try? await InstructionService.unshareInstruction(token: "t", instructionId: "c", targetCustomerId: "ada")
                await save(await opened(.part("c")))
            }
            #expect(server.access == ["ada": "EDIT"])
        }

        // MARK: Before and without a save

        private static let noToken = "Your sign-in couldn't be checked. Check your connection and try again."

        /// "Not shared (Private)" of a chat that everyone can open.
        @Test func nothingIsSaidOrSavedBeforeTheListOfPeopleIsThere() async {
            let server = AccessServer(access: ["PUBLIC": "VIEW"])
            let sheet = Sheet(Self.item)
            #expect(sheet.model.phase == .loading)
            await onServer({ _ in .status(502) }) {
                await save(sheet)
                await sheet.model.load(auth: chat.auth)
                #expect(sheet.model.phase == .failed)
                await save(sheet)
                #expect(StubServer.asked.allSatisfy { $0.hasPrefix("GET") })
            }
            await onServer(server.answer) {
                await sheet.model.load(auth: chat.auth)
                #expect(sheet.model.phase == .loaded)
                #expect(sheet.model.mode == .publicMode)
                sheet.model.mode = .privateMode
                await save(sheet)
            }
            #expect(server.calls == ["unshare PUBLIC"])
            #expect(sheet.saved == 1 && sheet.closed == 1)
        }

        /// The sheet's page appears again after something covered it.
        @Test func whatWasChosenStaysWhenTheListIsAskedForAgain() async {
            await onServer(AccessServer().answer) {
                let sheet = await opened()
                sheet.model.mode = .publicMode
                await sheet.model.load(auth: chat.auth)
                #expect(sheet.model.mode == .publicMode)
                #expect(StubServer.asked.count == 1)
            }
        }

        @Test func withoutASignInTheListIsNotThereEither() async {
            chat.session.failures = [TestSession.offline]
            await onServer(AccessServer(access: ["ben": "VIEW"]).answer) {
                let sheet = await opened()
                #expect(sheet.model.phase == .failed)
                await sheet.model.load(auth: chat.auth)
                #expect(sheet.model.selectedUsers.map(\.customerId) == ["ben"])
            }
        }

        @Test func aSaveWithoutASignInSaysSoAndCanBeMadeAgain() async {
            let server = AccessServer(access: ["ben": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened()
                sheet.model.mode = .privateMode
                chat.session.failures = [TestSession.offline]
                await save(sheet)
                #expect(told == [Self.noToken])
                #expect(sheet.closed == 0 && !sheet.model.isSaving)
                #expect(server.calls.isEmpty)
                await save(sheet)
                #expect(told == [Self.noToken, Self.updated])
                #expect(sheet.closed == 1)
            }
            #expect(server.access.isEmpty)
        }

        /// It changes nothing, so it leaves an older change that waits to be sent again as it is.
        @Test func aSaveWithoutASignInIsNoNewerChange() async {
            let server = AccessServer(access: ["ben": "EDIT"], failures: ["unshare ben": [.notDone(.status(503, #"{"code":"SERVER_BUSY","error":"Busy"}"#))]])
            await overtaken(on: server) {
                try? await ConversationService.unshareConversation(token: "t", conversationId: "c", targetCustomerId: "ben")
            } by: {
                let sheet = await opened()
                chat.session.failures = [TestSession.offline]
                await save(sheet)
            }
            #expect(server.access.isEmpty)
        }

        @Test func aSaveAfterTheSessionEndedSaysThatNothingWasSaved() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ben": "VIEW"])
            await onServer(server.answer) {
                let sheet = await opened()
                sheet.model.mode = .privateMode
                chat.session.delete("refresh_token")
                await save(sheet)
                #expect(sheet.closed == 1 && sheet.saved == 0)
            }
            #expect(told == ["Failed to update share settings"])
            #expect(server.access == ["ben": "VIEW"])
        }

        // MARK: A save that works in part

        private static let refused = StubServer.Answer.status(404)
        private static let blocked = StubServer.Answer.status(403, #"{"code":"BLOCKED","error":"Blocked"}"#)
        private static let filtered = StubServer.Answer.status(403, #"{"code":"CONTENT_BLOCKED","error":"Refused"}"#)
        private static let notAllowed = StubServer.Answer.status(403, #"{"code":"PART_SHARE_FORBIDDEN","error":"No"}"#)

        struct Partly: CustomTestStringConvertible {
            let what: String
            fileprivate let failures: [String: [AccessServer.Failure]]
            let access: [String: String]
            let says: String
            var testDescription: String { what }
        }

        /// Ada is added, Ben removed, and Cleo may edit from now on.
        private static let partly = [
            Partly(what: "a grant that is refused", failures: ["share ada VIEW": [.notDone(blocked)]],
                   access: ["cleo": "EDIT"], says: "Access not saved: @ada. You can't share with this user."),
            Partly(what: "a removal that is refused", failures: ["unshare ben": [.notDone(refused)]],
                   access: ["ada": "VIEW", "ben": "EDIT", "cleo": "EDIT"], says: "Can still open it: @ben."),
            Partly(what: "a removal whose answer is lost", failures: ["unshare ben": [.done]],
                   access: ["ada": "VIEW", "cleo": "EDIT"], says: "May still be able to open it: @ben."),
            Partly(what: "one reason for two people", failures: ["share ada VIEW": [.notDone(notAllowed)], "share cleo EDIT": [.notDone(notAllowed)]],
                   access: ["cleo": "VIEW"],
                   says: "Access not saved: @cleo, @ada. Only the part's creator and people it's shared with to edit can share it."),
            Partly(what: "all of it", failures: ["unshare ben": [.notDone(refused)], "share ada VIEW": [.notDone(filtered)], "share cleo EDIT": Array(repeating: .notDone(.status(500)), count: 4)],
                   access: ["ben": "EDIT", "cleo": "VIEW"],
                   says: "Can still open it: @ben. Access may not be saved: @cleo. Access not saved: @ada. Can't share this. It contains language that breaks our content rules, so it stays private."),
        ]

        @Test(arguments: partly) func whatFailsKeepsNothingElseFromBeingSavedAndIsNamed(failed: Partly) async {
            let server = AccessServer(access: ["ben": "EDIT", "cleo": "VIEW", "dan": "EDIT"], failures: failed.failures)
            await onServer(server.answer) {
                let sheet = await opened()
                #expect(sheet.model.selectedUsers.map(\.customerId) == ["ben", "cleo", "dan"])
                sheet.model.selectedUsers.removeFirst()
                sheet.model.setRole(person("cleo"), "EDIT")
                sheet.model.add(person("ada"))
                await save(sheet)
                #expect(sheet.saved == 0)
                #expect(sheet.closed == 1)
            }
            #expect(server.access == failed.access.merging(["dan": "EDIT"]) { $1 })
            #expect(server.calls.first == "unshare ben")
            #expect(!server.calls.contains("share dan EDIT"), "nothing changed for them")
            #expect(told == [failed.says])
        }

        /// Nothing left the phone, so there is nothing to check.
        @Test func whatIsSavedWithoutANetworkWasNotDone() async {
            let sheet = Sheet(Self.item)
            await onServer(AccessServer(access: ["ben": "VIEW"]).answer) { await sheet.model.load(auth: chat.auth) }
            await onServer({ _ in .lost(.notConnectedToInternet) }, online: [false]) {
                sheet.model.mode = .privateMode
                await save(sheet)
            }
            #expect(told == ["Can still open it: @ben. May still be able to open it: everyone."], "whatever the list said of everyone")
        }

        @Test func publicAccessThatStaysIsNamedToo() async {
            let server = AccessServer(access: ["PUBLIC": "VIEW"], failures: ["unshare PUBLIC": [.notDone(Self.refused)]])
            await onServer(server.answer) {
                let sheet = await opened(.part("p"))
                #expect(sheet.model.mode == .publicMode)
                sheet.model.mode = .specific
                sheet.model.add(person("ada"))
                await save(sheet)
            }
            #expect(server.access == ["PUBLIC": "VIEW", "ada": "VIEW"])
            #expect(told == ["Can still open it: everyone."])
        }

        /// The names of the people are the last account's.
        @Test func whatFailedIsNotToldToTheNextPerson() async {
            chat.auth.wipeDevice = {}
            let server = AccessServer(access: ["ben": "VIEW"], failures: ["unshare ben": [.notDone(Self.refused)]])
            await onServer(server.answer) {
                let sheet = await opened()
                sheet.model.mode = .privateMode
                StubServer.isHolding = true
                let late = Task { await save(sheet) }
                await settle { StubServer.asked("/share") == 1 }
                chat.auth.logout()
                chat.signIn(as: "second")
                StubServer.release()
                await late.value
                #expect(sheet.saved == 0)
            }
            #expect(told.isEmpty)
        }

        @Test func theSheetKnowsWhetherItIsOnTheScreen() async throws {
            let model = ShareSheetModel(item: Self.item, isOwner: true)
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            struct Page: View {
                @ObservedObject var shown: Shown
                let model: ShareSheetModel
                var body: some View { if shown.isOn { ShareModal(model: model, onPeopleChange: {}, onClose: {}) } }
            }
            final class Shown: ObservableObject { @Published var isOn = true }
            let shown = Shown()
            await onServer(AccessServer().answer) {
                window.rootViewController = UIHostingController(rootView: Page(shown: shown, model: model).environmentObject(chat.auth).environmentObject(chat.toasts))
                window.makeKeyAndVisible()
                await settle { model.isOpen }
                #expect(model.isOpen)
                shown.isOn = false
                await settle { !model.isOpen }
                #expect(!model.isOpen)
            }
        }

        // MARK: Blocks

        /// Mara, blocked or unblocked by each name she goes by. The chat "c" is hers.
        enum BlockChange: String, CaseIterable {
            case block, blockByItem, unblock, unblockByItem, unblockByStandIn

            var isBlock: Bool { self == .block || self == .blockByItem }

            @MainActor func make() async throws {
                let item = SharedItem.conversation("c")
                switch self {
                case .block: try await ModerationService.block(token: "t", customerId: "mara")
                case .blockByItem: try await ModerationService.blockOwner(token: "t", item: item)
                case .unblock: try await ModerationService.unblock(token: "t", customerId: "mara")
                case .unblockByItem:
                    let blocked = BlockedUser(customerId: nil, username: nil, name: "Mara", blockedAt: "", entityType: item.entityType, entityId: item.entityId)
                    try await ModerationService.unblock(token: "t", user: blocked)
                case .unblockByStandIn:
                    let blocked = BlockedUser(customerId: item.standInId, username: nil, name: "Mara", blockedAt: "", entityType: item.entityType, entityId: item.entityId)
                    try await ModerationService.unblock(token: "t", user: blocked)
                }
            }
        }

        /// The server is busy at the first try, so that also a call that is never repeated otherwise waits.
        private func blocks(after older: BlockChange, then newer: BlockChange, owner: String) async -> (blocked: Bool, older: Error?) {
            let busy = AccessServer.Failure.notDone(.status(503, #"{"code":"SERVER_BUSY","error":"Busy"}"#))
            let server = AccessServer(blocks: newer.isBlock ? ["mara"] : [], owner: owner, failures: [older.isBlock ? "block mara" : "unblock mara": [busy]])
            var error: Error?
            await overtaken(on: server) {
                _ = try? await ModerationService.owner(token: "t", item: .conversation("c"))
                error = await failure { try await older.make() }
            } by: {
                #expect(await failure { try await newer.make() } == nil)
            }
            return (server.blocks.contains("mara"), error)
        }

        private static let opposites = BlockChange.allCases.flatMap { older in BlockChange.allCases.filter { $0.isBlock != older.isBlock }.map { (older, $0) } }

        @Test(arguments: opposites) func theLastWordOnABlockStaysWhateverThePersonIsCalled(older: BlockChange, newer: BlockChange) async {
            let end = await blocks(after: older, then: newer, owner: "mara")
            #expect(end.blocked == newer.isBlock)
            #expect(end.older?.isReplaced == true)
        }

        /// The server doesn't tell who owns an item of a public link.
        @Test func anItemsOwnerIsOnePersonAlsoWhenNobodyKnowsWho() async {
            for (older, newer) in Self.opposites where older != .block && older != .unblock && newer != .block && newer != .unblock {
                let end = await blocks(after: older, then: newer, owner: SharedItem.conversation("c").standInId)
                #expect(end.blocked == newer.isBlock)
                #expect(end.older?.isReplaced == true)
            }
        }

        @Test func aBlockOfSomebodyElseLeavesTheWaitingOneBe() async {
            let server = AccessServer(blocks: ["ben"], failures: ["block mara": [.notDone(.status(502))]])
            await overtaken(on: server) {
                try? await ModerationService.block(token: "t", customerId: "mara")
            } by: {
                try? await ModerationService.unblock(token: "t", customerId: "ben")
            }
            #expect(server.blocks == ["mara"])
        }

        /// Blocked from the sheet and unblocked in Settings before the block went through.
        @Test func aBlockThatGaveWayEndsWithoutAWord() async {
            let server = AccessServer(access: ["mara": "VIEW"], failures: ["block mara": [.notDone(.status(502))]])
            let sheet = Sheet(Self.item)
            await overtaken(on: server) {
                await sheet.model.load(auth: chat.auth)
                await sheet.model.block(person("mara"), auth: chat.auth, toasts: chat.toasts) {}
            } by: {
                try? await ModerationService.unblock(token: "t", customerId: "mara")
            }
            #expect(server.blocks.isEmpty)
            #expect(told.isEmpty)
            #expect(!sheet.model.isBlocking)
        }

        /// Whose the items of the last account's screens are is no business of the next one's.
        @Test func signingOutForgetsWhoOwnsWhat() async {
            chat.auth.wipeDevice = {}
            await onServer(AccessServer().answer) {
                _ = try? await ModerationService.owner(token: "t", item: Self.item)
                chat.auth.logout()
                let byItem = Change.ofBlock(Self.item.standInId)
                _ = Change.ofBlock("mara")
                #expect(byItem.isNewest)
            }
        }
    }
}
