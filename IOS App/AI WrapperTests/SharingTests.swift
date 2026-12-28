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

private nonisolated extension URLRequest {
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

        /// A share sheet on the screen, and how often it was closed by its save.
        @MainActor private final class Sheet {
            let model: ShareSheetModel
            var closed = 0, saved = 0
            init(_ item: SharedItem) { model = ShareSheetModel(item: item); model.isOpen = true }
        }

        private func opened(_ item: SharedItem = item) async -> Sheet {
            let sheet = Sheet(item)
            await sheet.model.load(auth: chat.auth)
            return sheet
        }

        private func save(_ sheet: Sheet) async {
            await sheet.model.save(auth: chat.auth, toasts: chat.toasts, onClose: { sheet.closed += 1 }) { _ in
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
            let server = AccessServer(failures: ["share ada EDIT": [.done]])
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
                #expect(sheet.model.selectedUsers.map(\.customerId) == ["ada"])
                sheet.model.selectedUsers = []
                sheet.model.mode = .privateMode
                await save(sheet)
                second = sheet
            }
            #expect(server.access.isEmpty)
            #expect(server.calls == ["share ada EDIT", "unshare ada"])
            #expect(told == [Self.updated], "the older one ends without a word")
            #expect(first.closed == 0, "its sheet is gone, and the one that is open isn't its own")
            #expect(second?.closed == 1)
        }

        /// The sheet that was opened since showed nobody, so that nobody is what was saved.
        @Test func theLastSaveDecidesAlsoOverPeopleItDidNotShow() async {
            let server = AccessServer(failures: ["share ada EDIT": [.notDone(.status(502))]])
            await overtaken(on: server) {
                let sheet = await opened()
                sheet.model.mode = .specific
                sheet.model.selectedUsers = [person("ada", "EDIT")]
                await save(sheet)
            } by: {
                let sheet = await opened()
                #expect(sheet.model.mode == .privateMode)
                await save(sheet)
            }
            #expect(server.access.isEmpty)
            #expect(told == [Self.updated])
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
            #expect(sheet.saved == 1 && sheet.closed == 1)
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
            #expect(told == ["Can still open it: @ben."])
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
            let model = ShareSheetModel(item: Self.item)
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            struct Page: View {
                @ObservedObject var shown: Shown
                let model: ShareSheetModel
                var body: some View { if shown.isOn { ShareModal(model: model, onClose: {}) } }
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
                await sheet.model.block(person("mara"), auth: chat.auth, toasts: chat.toasts)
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
