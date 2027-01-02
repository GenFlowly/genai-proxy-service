import Combine
import SwiftUI
import Testing
import UIKit
@testable import AI_Wrapper

/// A chat on a server that knows pages: `count` turns, `pageSize` of them at a time.
@MainActor
final class PagedServer {
    var chats: [String: Int]
    var pageSize = 25
    /// What every answer says before its number.
    var words = ""
    /// And after it.
    var rest = ""
    /// Every page asked for, with the cursor it was asked with.
    private(set) var asked: [(chat: String, cursor: String?)] = []
    /// The token of each of them; empty for a guest.
    private(set) var tokens: [String] = []
    /// Thrown, one after the other, before anything is answered.
    var failures: [Error] = []
    /// While set, answers wait for `release`.
    var isHolding = false
    private var held: [CheckedContinuation<Void, Never>] = []

    init(_ chats: [String: Int]) { self.chats = chats }

    var olderAsked: [String] { asked.compactMap(\.cursor) }

    func release() {
        isHolding = false
        held.forEach { $0.resume() }
        held = []
    }

    func page(_ chat: String, _ cursor: String?, token: String = "") async throws -> GetConversationResult {
        asked.append((chat, cursor))
        tokens.append(token)
        if isHolding { await withCheckedContinuation { held.append($0) } }
        if !failures.isEmpty { throw failures.removeFirst() }
        return try Self.answer(chat, turns: chats[chat] ?? 0, pageSize: pageSize, cursor: cursor, words: words, rest: rest)
    }

    static func answer(_ chat: String, turns: Int, pageSize: Int, cursor: String?, words: String = "", rest: String = "") throws -> GetConversationResult {
        let end = cursor.map { Int($0)! } ?? turns
        let start = max(0, end - pageSize)
        let items = (start..<end).map { index in
            #"{"prompt":{"prompt":"Question \#(index + 1)","instructionId":"\#(index == 0 ? "ins-first" : "")"},"promptMessageId":"\#(chat)-p\#(index + 1)","responses":[{"text":"\#(words)Answer \#(index + 1)\#(rest)","aiVendor":"OPENAI","messageId":"\#(chat)-r\#(index + 1)","inputTokens":10,"outputTokens":1,"totalTokens":11,"costUsd":0.5}]}"#
        }
        let older = start == 0 ? "null" : #"{"cursor":"\#(start)","turns":\#(start),"usage":[{"aiVendor":"OPENAI","inputTokens":\#(start * 10),"outputTokens":\#(start),"totalTokens":\#(start * 11),"tokensReadFromCache":0,"reasoningTokens":0,"costUsd":\#(Double(start) * 0.5),"reasoningCostUsd":null}],"instruction":{"instructionId":"ins-first","instructionVersion":"1"}}"#
        return try result(#"{"title":"\#(chat) from \#(start)","role":"\#(cursor == nil ? "OWNER" : "VIEW")","promptAndResponseList":[\#(items.joined(separator: ","))],"older":\#(older)}"#, chat: chat)
    }

    static let busy = APIError(status: 503, message: "busy", body: Data(#"{"code":"SERVER_BUSY","error":"busy"}"#.utf8))

    static func result(_ json: String, chat: String = "a") throws -> GetConversationResult {
        let parsed = try #require(JSONValue.parse(Data(json.utf8)))
        return ConversationService.result(conversationId: chat, backend: try #require(BackendGetConversationResponse(json: parsed)))
    }
}

/// Auth0 for one device: a session in memory, whose token is out of date each time it is asked for.
@MainActor
final class TestSession: TokenVault {
    static let offline = URLError(.notConnectedToInternet)
    private var values: [String: String] = [:]
    /// Thrown, one after the other, before a new token is given.
    var failures: [Error] = []
    private(set) var refreshes = 0
    /// While set, answers wait for `release`.
    var isHolding = false
    private var held: [CheckedContinuation<Void, Never>] = []

    func release() {
        isHolding = false
        held.forEach { $0.resume() }
        held = []
    }

    func get(_ key: String) -> String? { values[key] }
    func set(_ value: String, for key: String) { values[key] = value }
    func delete(_ key: String) { values[key] = nil }

    func refresh(_ request: URLRequest) async throws -> (Data, URLResponse) {
        refreshes += 1
        let failure = failures.isEmpty ? nil : failures.removeFirst()
        if isHolding { await withCheckedContinuation { held.append($0) } }
        if let failure { throw failure }
        return (Data(#"{"access_token":"token","expires_in":0}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

/// The store on that server, with what it needs around it.
@MainActor
final class PagedChat {
    let server: PagedServer
    let store = ConversationStore()
    let session: TestSession
    let auth: AuthStore
    let ai = AIStore()
    /// They stay until the test is over: other tests can hold the main actor for longer than a toast is shown.
    let toasts = ToastCenter(after: { _, _ in })
    private(set) var waits: [Duration] = []

    init(_ chats: [String: Int]) {
        server = PagedServer(chats)
        let session = TestSession()
        self.session = session
        auth = AuthStore(auth0: Auth0Service(vault: session, send: { try await session.refresh($0) }))
        store.configure(auth: auth, ai: ai, toasts: toasts)
        store.fetchPage = { [server] token, id, cursor in try await server.page(id, cursor, token: token) }
        store.retrySleep = { [weak self] in self?.waits.append($0) }
        // No real time passes between the tries, but the other tests can hold the main actor for longer than the app allows.
        store.tokenRetryWindow = .seconds(3600)
        store.markReadOnServer = { _, _ in }
        store.streamTurn = { _, _, _, _ in throw URLError(.notConnectedToInternet) }
    }

    /// As `customer`, wired as the App does it.
    func signIn(as customer: String = "paged-chat-tests") {
        session.set("refresh", for: "refresh_token")
        auth.customerId = customer
        auth.isAuth0Authenticated = true
        ai.config = [AIConfig(aiVendor: .openai, model: "m")]
        auth.onLogout = { [store] in store.resetConversation() }
    }

    /// `AuthStore.logout` without its wipe of the device, which other tests are using.
    func signOut() {
        auth.onLogout?()
        auth.customerId = nil
        auth.isAuth0Authenticated = false
    }

    var turnIds: [String] { store.blocks.compactMap(\.turnId) }

    func names(_ chat: String, _ turns: ClosedRange<Int>) -> [String] { turns.map { "\(chat)-p\($0)" } }
}

/// Runs what is due on the main actor until `done`, for work the test doesn't await. The other tests can hold the main actor
/// for most of a minute on a busy runner; a wait that is never over is the test's failure.
@MainActor
func settle(sourceLocation: SourceLocation = #_sourceLocation, _ done: () -> Bool) async {
    let deadline = ContinuousClock.now + .seconds(120)
    while !done() {
        guard ContinuousClock.now < deadline else {
            Issue.record("what the test waits for never came", sourceLocation: sourceLocation)
            return
        }
        try? await Task.sleep(for: .milliseconds(5))
    }
}

/// Gives what must not happen two seconds to happen.
@MainActor
func staysAway(sourceLocation: SourceLocation = #_sourceLocation, _ happened: () -> Bool) async {
    for _ in 0..<400 where !happened() { try? await Task.sleep(for: .milliseconds(5)) }
    #expect(!happened(), "it must not happen", sourceLocation: sourceLocation)
}

private let refused = APIError(status: 400, message: "cursor")

@Suite("A page of a chat")
@MainActor
struct ConversationPageTests {
    @Test func aPageSaysWhatLiesBeforeIt() throws {
        let page = try PagedServer.answer("a", turns: 60, pageSize: 25, cursor: nil)
        let older = try #require(page.older)
        #expect(older.cursor == "35")
        #expect(older.turns == 35)
        #expect(older.usage.map(\.vendor) == [.openai])
        #expect(older.usage[0].totals.inputTokens == 350)
        #expect(older.usage[0].totals.costUsd == 17.5)
        #expect(older.instructionId == "ins-first")
    }

    /// The server leaves out what is empty, and names no vendor or version it doesn't know.
    @Test func aPageCanSayLittleAboutWhatLiesBeforeIt() throws {
        func older(_ json: String) throws -> OlderTurns? { OlderTurns(json: try #require(JSONValue.parse(Data(json.utf8)))) }
        #expect(try older(#"{"cursor":"c","turns":3}"#) == OlderTurns(cursor: "c", turns: 3))
        let told = try #require(try older(#"{"cursor":"c","turns":3,"usage":[{"aiVendor":"UNKNOWN","inputTokens":5}],"instruction":{"instructionId":"i","instructionVersion":""}}"#))
        #expect(told.usage.map(\.totals.inputTokens) == [5])
        #expect(told.instructionId == "i")
    }

    @Test(arguments: ["", #","older":null"#, #","older":{}"#])
    func withoutOlderTheChatIsWhole(_ older: String) throws {
        let page = try PagedServer.result(#"{"promptAndResponseList":[{"prompt":{"prompt":"Hi"},"promptMessageId":"p1","responses":[]}]\#(older)}"#)
        #expect(page.older == nil)
        #expect(page.blocks.count == 1)
    }

    @Test func aTurnIsNamedByItsPromptWhicheverPageItIsOn() throws {
        let nameless = { (prompt: String) in
            #"{"promptAndResponseList":[{"prompt":{"prompt":"Hi"},"promptMessageId":"\#(prompt)","responses":[{"text":"Yes","aiVendor":"OPENAI"}]}]}"#
        }
        let first = try PagedServer.result(nameless("p1")).blocks[0]
        let second = try PagedServer.result(nameless("p2")).blocks[0]
        #expect(first.turnId == "p1")
        #expect(first.conversationBlockId != second.conversationBlockId)
        #expect(first.responseMessages[0].messageId != second.responseMessages[0].messageId)
        #expect(try PagedServer.result(nameless("p1")).blocks[0] == first)
    }

    @Test func theInstructionComesFromTheLoadedPromptsThenFromTheOlderOnes() throws {
        #expect(try PagedServer.answer("a", turns: 60, pageSize: 25, cursor: nil).instructionId == "ins-first")
        let loaded = #"{"promptAndResponseList":[{"prompt":{"prompt":"Hi","instructionId":"ins-new"},"promptMessageId":"p9","responses":[]}],"older":{"cursor":"c","turns":8,"usage":[],"instruction":{"instructionId":"ins-old","instructionVersion":"1"}}}"#
        #expect(try PagedServer.result(loaded).instructionId == "ins-new")
    }

    @Test func theAddressAsksForAPage() throws {
        let newest = try #require(ConversationService.pageURL("c 1", cursor: nil).query(percentEncoded: true))
        #expect(newest == "conversationId=c%201&limit=50")
        let older = try #require(ConversationService.pageURL("c1", cursor: "a+b/=&?").query(percentEncoded: true))
        #expect(older.hasSuffix("&limit=50&cursor=a%2Bb/%3D%26?"))
        #expect(ConversationService.outlineURL("c1").query() == "conversationId=c1&view=outline&limit=200")
    }
}

@Suite("Older turns")
@MainActor
struct OlderTurnsTests {
    @Test func aChatOpensWithItsNewestTurnsAndTheRestComeBeforeThem() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        #expect(chat.turnIds == chat.names("a", 36...60))
        #expect(chat.server.asked.count == 1)

        #expect(await chat.store.loadOlderTurns())
        #expect(chat.turnIds == chat.names("a", 11...60))
        #expect(chat.store.older?.turns == 10)

        #expect(await chat.store.loadOlderTurns())
        #expect(chat.turnIds == chat.names("a", 1...60))
        #expect(chat.store.older == nil)
        #expect(chat.server.olderAsked == ["35", "10"])
    }

    @Test(arguments: [24, 25])
    func aChatOfOnePageIsWholeAndAsksForNothingMore(_ turns: Int) async {
        let chat = PagedChat(["a": turns])
        await chat.store.loadConversation("a")
        #expect(chat.turnIds.count == turns)
        #expect(chat.store.older == nil)
        #expect(await chat.store.loadOlderTurns() == false)
        await chat.store.loadOutline()
        #expect(chat.store.outline == nil)
        #expect(chat.server.asked.count == 1)
    }

    @Test func anOlderPageChangesNothingElse() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        chat.store.ensureTrailingDraft()
        chat.ai.selectedInstructionId = "ins-picked-since"
        let loaded = chat.store.blocks
        await chat.store.loadOlderTurns()
        #expect(Array(chat.store.blocks.suffix(loaded.count)) == loaded)
        #expect(chat.store.conversationTitle == "a from 35")
        #expect(chat.store.conversationRole == .owner)
        #expect(chat.ai.selectedInstructionId == "ins-picked-since")
    }

    /// Each turn would pick its vendors as it is laid out, and tell every loaded turn of it.
    @Test func olderTurnsComeWithTheirVendorsPicked() async throws {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        let picked = try #require(PagedServer.answer("a", turns: 60, pageSize: 25, cursor: "35").blocks.first).conversationBlockId
        chat.store.setVendorSelection(for: picked, vendors: ["CLAUDE"])
        await chat.store.loadOlderTurns()
        #expect(chat.store.getVendorSelection(for: picked) == ["CLAUDE"])
        for block in chat.store.blocks[1..<25] {
            #expect(chat.store.getVendorSelection(for: block.conversationBlockId) == ["OPENAI"])
        }
    }

    @Test func oneRequestAtATime() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        chat.server.isHolding = true
        let calls = (1...2).map { _ in Task { await chat.store.loadOlderTurns() } }
        await settle { !chat.server.olderAsked.isEmpty }
        try? await Task.sleep(for: .milliseconds(20))
        chat.server.release()
        for call in calls { #expect(await call.value) }
        #expect(chat.server.olderAsked == ["35"])
        #expect(chat.turnIds == chat.names("a", 11...60))
    }

    @Test func aTurnThatIsAlreadyThereIsNotRepeated() async {
        let chat = PagedChat(["a": 60])
        chat.store.fetchPage = { [server = chat.server] _, id, cursor in
            var page = try await server.page(id, cursor)
            if cursor != nil { page.blocks += try await server.page(id, nil).blocks.prefix(2) }
            return page
        }
        await chat.store.loadConversation("a")
        await chat.store.loadOlderTurns()
        #expect(chat.turnIds == chat.names("a", 11...60))
    }

    @Test func aPageOfTheChatThatWasLeftIsDropped() async {
        let chat = PagedChat(["a": 60, "b": 40])
        await chat.store.loadConversation("a")
        chat.server.isHolding = true
        let older = Task { await chat.store.loadOlderTurns() }
        await settle { chat.server.olderAsked.count == 1 }
        #expect(chat.store.olderState == .loading)

        // "a" stays on screen until "b" has come, and both answers come at once.
        let other = Task { await chat.store.loadConversation("b") }
        await settle { chat.server.asked.count == 3 }
        chat.server.isHolding = false
        chat.store.fetchPage = { [server = chat.server] _, id, cursor in try await server.page(id, cursor) }
        await chat.store.loadConversation("b")
        #expect(chat.store.olderState == .idle)
        chat.server.release()
        #expect(await older.value == false)
        await other.value
        #expect(chat.turnIds == chat.names("b", 16...40))
        #expect(chat.store.older?.turns == 15)
        #expect(chat.store.olderState == .idle)
    }

    @Test func aPageOfTheSameChatLoadedAgainIsDropped() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        chat.server.isHolding = true
        let older = Task { await chat.store.loadOlderTurns() }
        await settle { chat.server.olderAsked.count == 1 }
        chat.server.isHolding = false
        await chat.store.loadConversation("a")
        chat.server.release()
        #expect(await older.value == false)
        #expect(chat.turnIds == chat.names("a", 36...60))
        #expect(await chat.store.loadOlderTurns())
        #expect(chat.turnIds == chat.names("a", 11...60))
    }

    @Test func onlyAnotherChatCountsAsOpened() async {
        let chat = PagedChat(["a": 60, "b": 10])
        await chat.store.loadConversation("a")
        let opened = chat.store.openedChat
        await chat.store.loadOlderTurns()
        await chat.store.loadConversation("a")
        #expect(chat.store.openedChat == opened)
        await chat.store.loadConversation("b")
        await chat.store.loadConversation("a")
        #expect(chat.store.openedChat != opened)
        let again = chat.store.openedChat
        chat.store.resetConversation()
        #expect(chat.store.openedChat != again)
    }

    @Test func loadingTheOpenChatAgainKeepsItsOlderTurns() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        await chat.store.loadOlderTurns()
        chat.server.chats["a"] = 62
        await chat.store.loadConversation("a")
        #expect(chat.turnIds == chat.names("a", 11...62))
        #expect(chat.store.older?.turns == 10)

        // More came than a page holds: what is loaded no longer leads up to it.
        chat.server.chats["a"] = 200
        await chat.store.loadConversation("a")
        #expect(chat.turnIds == chat.names("a", 176...200))
        #expect(chat.store.older?.turns == 175)
    }

    @Test func aFailedPageIsAskedForAgainThenWaitsForThePerson() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        chat.server.failures = [PagedServer.busy, URLError(.networkConnectionLost)]
        #expect(await chat.store.loadOlderTurns())
        #expect(chat.waits == Array(ConversationStore.olderRetryDelays.prefix(2)))
        #expect(chat.store.olderState == .idle)

        chat.server.failures = Array(repeating: PagedServer.busy, count: ConversationStore.olderRetryDelays.count + 1)
        #expect(await chat.store.loadOlderTurns() == false)
        #expect(chat.store.olderState == .failed)
        #expect(chat.turnIds == chat.names("a", 11...60))
        #expect(chat.store.older?.turns == 10)

        let asked = chat.server.asked.count
        #expect(await chat.store.loadOlderTurns() == false)
        #expect(chat.server.asked.count == asked, "scrolling doesn't ask again")
        #expect(await chat.store.loadOlderTurns(retrying: true))
        #expect(chat.store.olderState == .idle)
        #expect(chat.turnIds == chat.names("a", 1...60))
    }

    @Test func aRefusedCursorLoadsTheChatAnewOnce() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        await chat.store.loadOlderTurns()
        chat.server.failures = [refused]
        #expect(await chat.store.loadOlderTurns() == false)
        #expect(chat.turnIds == chat.names("a", 36...60))
        #expect(chat.store.older?.turns == 35)
        #expect(chat.store.olderState == .idle)
        #expect(chat.waits.isEmpty)

        chat.server.failures = [refused]
        #expect(await chat.store.loadOlderTurns() == false)
        #expect(chat.store.olderState == .failed)
        #expect(chat.server.asked.filter { $0.cursor == nil }.count == 2)
    }

    /// One turn can be more than the server reads at once.
    @Test func aPageTheServerCannotGiveSaysWhyAndIsNotAskedForAgain() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        let tooLarge = APIError(status: 413, message: "large", body: Data(#"{"code":"CONVERSATION_TOO_LARGE","error":"x"}"#.utf8))
        chat.server.failures = [tooLarge]
        await chat.store.loadOlderTurns()
        await chat.store.loadOlderTurns()
        #expect(chat.server.olderAsked.count == 1)
        #expect(chat.store.olderState == .failed)
        #expect(chat.store.olderRefusal == L("serverMessages.CONVERSATION_TOO_LARGE"))
        #expect(chat.turnIds == chat.names("a", 36...60))

        chat.server.failures = [URLError(.badURL)]
        await chat.store.loadOlderTurns(retrying: true)
        #expect(chat.store.olderRefusal == nil, "another failure can be tried again")
        chat.server.failures = [tooLarge]
        await chat.store.loadOlderTurns(retrying: true)
        await chat.store.loadConversation("a")
        #expect(chat.store.olderRefusal == nil)
    }

    @Test func accessTakenAwayEndsTheChat() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        chat.server.failures = [APIError(status: 403, message: "no")]
        await chat.store.loadOlderTurns()
        #expect(chat.store.conversationId.isEmpty)
        #expect(chat.toasts.toasts.map(\.message) == [L("toasts.conversation.noAccess")])
    }

    @Test func aPageThatLeadsNowhereIsNotAskedForForever() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        chat.store.fetchPage = { [server = chat.server] _, id, cursor in
            if server.asked.count > 20 { throw APIError(status: 500, message: "enough") }
            var page = try await server.page(id, cursor)
            page.blocks = []
            page.older = OlderTurns(cursor: cursor ?? "", turns: 35)
            return page
        }
        #expect(await chat.store.loadBack(toTurn: "a-p1") == nil)
        #expect(chat.server.olderAsked.count == 1)
        #expect(chat.store.olderState == .failed)
    }

    @Test func aReplyThatFinishesWhileAPageLoadsKeepsWhatItSays() async throws {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        let block = try #require(chat.store.blocks.last?.conversationBlockId)
        chat.store.updateBlock(block) { $0.isLoading = true; $0.responseMessages[0].isLoading = true }
        chat.server.isHolding = true
        let older = Task { await chat.store.loadOlderTurns() }
        await settle { chat.server.olderAsked.count == 1 }

        chat.store.updateMessage(blockId: block, matching: ["a-r60"]) { $0.text = "Finished meanwhile"; $0.isLoading = false }
        chat.store.updateBlock(block) { $0.isLoading = false }
        chat.store.ensureTrailingDraft()
        chat.server.release()
        #expect(await older.value)
        #expect(chat.turnIds == chat.names("a", 11...60))
        let last = try #require(chat.store.blocks.last { $0.status == .resolved })
        #expect(last.conversationBlockId == block)
        #expect(last.responseMessages[0].text == "Finished meanwhile")
        #expect(!last.isLoading && !last.responseMessages[0].isLoading)
        #expect(chat.store.trailingDraft != nil)
    }

    @Test func oneSavedReplyIsLookedForOnTheNewestPageOnly() async {
        let chat = PagedChat(["a": 60])
        for (id, text) in [("a-r60", "Answer 60"), ("a-r1", nil)] {
            var look = SavedReplyLook(conversationId: "a", messageId: id)
            #expect(await chat.store.fetchPersistedResponse(token: "", &look)?.text == text)
        }
        #expect(chat.server.asked.count == 2)
        #expect(chat.server.olderAsked.isEmpty)
    }
}

@Suite("A cited reply on an older page")
@MainActor
struct CitedReplyTests {
    @Test func theChatLoadsBackToItAndPutsThePagesInTogether() async {
        let chat = PagedChat(["a": 200])
        var sizes: Set<Int> = []
        let watch = chat.store.$blocks.sink { sizes.insert($0.count) }
        defer { watch.cancel() }
        await chat.store.openConversation("a", revealing: "a-r110")
        #expect(chat.store.blockId(holding: "a-r110") != nil)
        #expect(chat.store.revealMessageId == "a-r110", "the view takes it from here")
        #expect(chat.server.olderAsked == ["175", "150", "125"])
        #expect(chat.turnIds.first == "a-p101")
        #expect(sizes == [1, 25, 100])
        #expect(!chat.store.isSeeking)
    }

    @Test func aReplyThatIsLoadedNeedsNoOlderPage() async {
        let chat = PagedChat(["a": 200])
        await chat.store.openConversation("a", revealing: "a-r190")
        #expect(chat.store.revealMessageId == "a-r190")
        #expect(chat.server.olderAsked.isEmpty)
    }

    @Test func aReplyThatCannotBeReachedIsLetGo() async {
        let chat = PagedChat(["a": 60, "b": 60])
        await chat.store.openConversation("a", revealing: "gone")
        #expect(chat.store.revealMessageId == nil)
        #expect(chat.toasts.toasts.isEmpty)

        chat.server.failures = []
        chat.store.fetchPage = { [server = chat.server] _, id, cursor in
            if cursor != nil { throw APIError(status: 500, message: "boom") }
            return try await server.page(id, cursor)
        }
        await chat.store.openConversation("b", revealing: "b-r1")
        #expect(chat.store.revealMessageId == nil)
        #expect(chat.toasts.toasts.map(\.message) == [L("conversation.olderTurns.failed")])
    }

    @Test func aPersonWhoStartsReadingIsNotMovedLater() async {
        let chat = PagedChat(["a": 200])
        await chat.store.loadConversation("a")
        chat.server.isHolding = true
        let open = Task { await chat.store.openConversation("a", revealing: "a-r160") }
        await settle { chat.server.asked.count == 2 }
        chat.server.release()
        chat.server.isHolding = true
        await settle { chat.server.olderAsked.count == 1 }
        #expect(chat.store.isSeeking)
        chat.store.stopSeeking()
        chat.server.release()
        await open.value
        #expect(chat.store.revealMessageId == nil)
        #expect(chat.server.olderAsked.count == 1, "the pages after it aren't asked for")
    }

    @Test func openingAnotherChatForgetsIt() async {
        let chat = PagedChat(["a": 60, "b": 60])
        chat.server.isHolding = true
        let cited = Task { await chat.store.openConversation("a", revealing: "a-r1") }
        await settle { chat.server.asked.count == 1 }
        let other = Task { await chat.store.loadConversation("b") }
        await settle { chat.server.asked.count == 2 }
        chat.server.release()
        await cited.value
        await other.value
        #expect(chat.turnIds == chat.names("b", 36...60))
        #expect(chat.store.revealMessageId == nil)
        #expect(chat.server.olderAsked.isEmpty)
    }
}

@Suite("Opening a chat that fails")
@MainActor
struct OpenFailureTests {
    @Test func theErrorTakesThePlaceOfThePreviousChat() async {
        let chat = PagedChat(["a": 10, "b": 60])
        await chat.store.loadConversation("a")
        let tooLong = APIError(status: 413, message: "too long", body: Data(#"{"code":"CONVERSATION_TOO_LARGE","error":"x"}"#.utf8))
        chat.server.failures = [tooLong]
        await chat.store.openConversation("b", revealing: "b-r1")
        #expect(chat.turnIds.isEmpty)
        #expect(chat.store.conversationId.isEmpty)
        #expect(chat.store.openFailure == .init(conversationId: "b", revealMessageId: "b-r1", reason: L("serverMessages.CONVERSATION_TOO_LARGE")))

        await chat.store.retryOpen()
        #expect(chat.store.openFailure == nil)
        #expect(chat.store.conversationId == "b")
        #expect(chat.store.revealMessageId == "b-r1")
        #expect(chat.store.blockId(holding: "b-r1") != nil)
    }

    @Test func theReasonIsOnlyTextWrittenForAPerson() {
        #expect(ConversationStore.reason(PagedServer.busy) == L("serverMessages.SERVER_BUSY"))
        #expect(ConversationStore.reason(URLError(.notConnectedToInternet)) == L("connectivity.noInternet"))
        #expect(ConversationStore.reason(URLError(.badServerResponse)) == nil)
        #expect(ConversationStore.reason(APIError(status: 500, message: "Request failed: 500", body: Data("<html>".utf8))) == nil)
    }

    @Test func anotherChatOrANewOneTakesTheErrorAway() async {
        let chat = PagedChat(["a": 10])
        chat.server.failures = [PagedServer.busy, PagedServer.busy]
        await chat.store.loadConversation("b")
        #expect(chat.store.openFailure != nil)
        await chat.store.loadConversation("b")
        chat.store.resetConversation()
        #expect(chat.store.openFailure == nil)
        chat.server.failures = [PagedServer.busy]
        await chat.store.loadConversation("b")
        await chat.store.loadConversation("a")
        #expect(chat.store.openFailure == nil)
        #expect(chat.turnIds.count == 10)
    }

    @Test func aMessageSentWhileTheChatIsLoadedAgainStays() async {
        let chat = PagedChat(["a": 10])
        await chat.store.loadConversation("a")
        chat.server.isHolding = true
        let again = Task { await chat.store.loadConversation("a") }
        await settle { chat.server.asked.count == 2 }
        chat.store.ensureTrailingDraft()
        let sent = Task { try await Task.sleep(for: .seconds(60)) }
        chat.store.streamTasks["sent"] = sent
        chat.server.release()
        await again.value
        #expect(chat.store.trailingDraft != nil)
        sent.cancel()
    }

    @Test func theChatOnScreenStaysWhenLoadingItAgainFails() async {
        let chat = PagedChat(["a": 10])
        await chat.store.loadConversation("a")
        chat.server.failures = [PagedServer.busy]
        await chat.store.loadConversation("a")
        #expect(chat.turnIds.count == 10)
        #expect(chat.store.openFailure == nil)
    }

    @Test func onlyTheChatAskedForLastIsShown() async {
        let chat = PagedChat(["a": 10, "b": 12])
        chat.server.isHolding = true
        let first = Task { await chat.store.loadConversation("a") }
        await settle { chat.server.asked.count == 1 }
        chat.server.isHolding = false
        await chat.store.loadConversation("b")
        chat.server.failures = [PagedServer.busy]
        chat.server.release()
        await first.value
        #expect(chat.store.conversationId == "b")
        #expect(chat.turnIds.count == 12)
        #expect(chat.store.openFailure == nil)

        chat.server.isHolding = true
        let left = Task { await chat.store.loadConversation("a") }
        await settle { chat.server.asked.count == 3 }
        chat.store.resetConversation()
        chat.server.release()
        await left.value
        #expect(chat.store.conversationId.isEmpty)
        #expect(chat.turnIds.isEmpty)
    }
}

@Suite("The usage of a chat in pages")
@MainActor
struct PagedUsageTests {
    @Test func theUsageAddsTheOlderTurnsOnce() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        for _ in 0..<3 {
            let usage = VendorUsage.byVendor(chat.store.blocks, older: chat.store.older?.usage ?? [])
            #expect(usage.count == 1)
            #expect(usage[0].totals.inputTokens == 600)
            #expect(usage[0].totals.totalTokens == 660)
            #expect(usage[0].totals.costUsd == 30)
            await chat.store.loadOlderTurns()
        }
    }

    @Test func aVendorOnlyTheOlderTurnsUsedIsListedFirst() {
        var older = UsageTotals()
        older.inputTokens = 5
        let reply = Message(aiVendor: .openai, text: "a", messageId: "m", inputTokens: 1)
        let block = ConversationBlock(conversationBlockId: "b", prompt: "Q", responseMessages: [reply], isLoading: false, status: .resolved)
        let usage = VendorUsage.byVendor([block], older: [VendorUsage(vendor: .claude, totals: older)])
        #expect(usage.map(\.vendor) == [.claude, .openai])
        #expect(usage[0].totals.costUsd == nil)
    }
}
