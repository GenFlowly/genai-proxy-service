import SwiftUI
import Testing
import UIKit
@testable import AI_Wrapper

/// The chat page itself on a chat in pages, in a window. Every state it hands to the screen is
/// looked at, so a turn that jumps for a single frame is caught.
@MainActor
private final class HostedChat {
    let chat: PagedChat
    let window: UIWindow
    private(set) var scroll: UIScrollView!

    init(_ chats: [String: Int], pageSize: Int = 25, open: String = "a", words: String = "") async throws {
        chat = PagedChat(chats)
        chat.server.pageSize = pageSize
        chat.server.words = words
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window = UIWindow(windowScene: scene)
        let page = UIHostingController(rootView: ChatView()
            .environmentObject(chat.auth)
            .environmentObject(chat.ai)
            .environmentObject(chat.store)
            .environmentObject(chat.toasts)
            .environmentObject(AppRouter(signedIn: true))
            .environmentObject(HistoryStore())
            .environmentObject(MemoriesStore()))
        // Another test's keyboard would move the page.
        page.safeAreaRegions = .container
        window.rootViewController = page
        window.makeKeyAndVisible()
        await chat.store.loadConversation(open)
        await wait { self.findScroll() != nil }
        scroll = try #require(findScroll())
        // It starts at the top.
        await wait { self.scroll.contentOffset.y > self.start }
        try await Task.sleep(for: .milliseconds(900))
        await waitUntilLaidOut()
    }

    /// The first page's turns go in one after the other, above the newest ones.
    private func waitUntilLaidOut() async {
        let answers = chat.store.blocks.compactMap { $0.responseMessages.last?.text.split(separator: " ").last.flatMap { Int($0) } }
        await wait { answers.allSatisfy(self.isLaidOut) }
        try? await Task.sleep(for: .milliseconds(100))
    }

    func close() { window.isHidden = true }

    /// Puts the page's top edge `distance` below the start of the loaded turns.
    func scroll(to distance: CGFloat) async throws {
        scroll.contentOffset.y = start + distance
        try await Task.sleep(for: .milliseconds(60))
        await wait { abs((self.scroll.layer.presentation()?.bounds.minY ?? 0) - self.scroll.contentOffset.y) < 1 }
    }

    /// A turn whose answer starts on the screen now.
    func turnOnScreen() throws -> Int {
        try #require((1...200).first { top(of: $0).map { $0 > 150 && $0 < 700 } ?? false })
    }

    private func all<V: UIView>(_ type: V.Type, in view: UIView) -> [V] {
        (view as? V).map { [$0] } ?? view.subviews.flatMap { all(type, in: $0) }
    }

    /// A text of a reply that is on the page.
    func shows(_ text: String) -> Bool { all(UITextView.self, in: window).contains { $0.text.contains(text) } }

    func times(_ text: String) -> Int { all(UITextView.self, in: window).count { $0.text.contains(text) } }

    /// How far a row on the page reaches past the page's side.
    func overhang(in view: UIView? = nil) -> CGFloat {
        let view = view ?? window
        let own = (view as? UIScrollView).map { $0.contentSize.width - $0.bounds.width } ?? 0
        return view.subviews.map { overhang(in: $0) }.reduce(own, max)
    }

    private func findScroll() -> UIScrollView? {
        all(UIScrollView.self, in: window).filter { !($0 is UITextView) }.max { $0.contentSize.height < $1.contentSize.height }
            .flatMap { $0.contentSize.height > window.bounds.height ? $0 : nil }
    }

    /// Where the answer to a turn is on the screen. The presentation layer holds what was last
    /// committed: the views can be ahead of it, with an offset set and their frames still to come.
    func top(of turn: Int) -> CGFloat? {
        let answer = all(UITextView.self, in: window).first { $0.text.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("Answer \(turn)") }
        guard let layer = answer?.layer.presentation(), let root = window.layer.presentation() else { return nil }
        return layer.convert(CGPoint.zero, to: root).y
    }

    func isInUpperHalf(_ turn: Int) -> Bool { top(of: turn).map { $0 > 0 && $0 < 400 } == true }

    /// The answer to a turn is on the page, on the screen or not.
    func isLaidOut(_ turn: Int) -> Bool { top(of: turn) != nil }

    /// Older turns are laid out one after the other, the oldest last.
    func waitForTurn(_ turn: Int) async {
        await wait { self.isLaidOut(turn) }
        try? await Task.sleep(for: .milliseconds(100))
    }

    var start: CGFloat { -scroll.adjustedContentInset.top }

    func wait(sourceLocation: SourceLocation = #_sourceLocation, _ done: () -> Bool) async {
        await settle(sourceLocation: sourceLocation, done)
    }

    /// Every place the answer to `turn` had on the screen while `work` ran, and a moment after.
    func places(of turn: Int, during work: () async -> Void) async throws -> [CGFloat] {
        var seen: [CGFloat] = []
        // After Core Animation's own observer, which commits at 2,000,000.
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity([.beforeWaiting, .exit]).rawValue, true, 2_000_001) { _, _ in
            MainActor.assumeIsolated { if let top = self.top(of: turn) { seen.append(top) } }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        defer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes) }
        await work()
        try await Task.sleep(for: .milliseconds(400))
        return seen
    }
}

private extension [CGFloat] {
    var spread: CGFloat { (self.max() ?? 0) - (self.min() ?? 0) }
}

@Suite("The chat page while older turns come in", .serialized)
@MainActor
struct OlderTurnsViewTests {
    @Test func itOpensAtTheNewestAnswerAndLoadsNothingMore() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        #expect(page.scroll.contentOffset.y > page.start + 1000)
        #expect(page.chat.server.asked.count == 1)
    }

    /// Evaluating every loaded turn takes longer than many frames, and the chat changes with every step of a running reply.
    @Test func aChangeOfTheChatIsEvaluatedOnlyInTheTurnsItIsAbout() async throws {
        let page = try await HostedChat(["evaluations": 60], open: "evaluations")
        defer { page.close() }
        let store = page.chat.store
        page.chat.signIn()
        let turns = store.blocks.map(\.conversationBlockId)
        try #require(turns.count > 25)
        func evaluations(_ change: () async throws -> Void) async rethrows -> [String: Int] {
            try? await Task.sleep(for: .milliseconds(400))
            TurnEvaluations.counts = TurnEvaluations.counts.filter { !turns.contains($0.key) }
            try await change()
            try? await Task.sleep(for: .milliseconds(400))
            return TurnEvaluations.counts.filter { turns.contains($0.key) }
        }
        func evaluated(_ change: () async throws -> Void) async rethrows -> Set<String> { Set(try await evaluations(change).keys) }

        #expect(await evaluated { store.editorPrompt = "typed" }.isEmpty)
        #expect(await evaluated { store.conversationTitle = "Title" }.isEmpty)
        #expect(await evaluated { store.setSelectedResponse(for: turns[3], responseId: "evaluations-r39") } == [turns[3]])
        #expect(await evaluated { store.updateBlock(turns[5]) { $0.responseMessages[0].text = "Another" } } == [turns[5]])

        // A reply with its steps, then its text in pieces, the first of which show at once and the others a second later.
        let steps = DebugFixtures.sortingActivity
        store.streamTurn = { _, _, onMetadata, callbacks in
            onMetadata(StreamMetadata(conversationId: "evaluations", messageId: "evaluations-p61", responseMessageId: "evaluations-r61"))
            try await Task.sleep(for: .milliseconds(300))
            for step in steps { callbacks.onActivity(step); try await Task.sleep(for: .milliseconds(20)) }
            for piece in 1...30 { callbacks.onDelta("Piece \(piece) "); try await Task.sleep(for: .milliseconds(50)) }
        }
        let draft = try #require(store.trailingDraft?.conversationBlockId)
        let sent = await evaluations { await store.generateResponsesStream(blockId: draft, overridePrompt: "Next") }
        #expect(store.blocks.contains { $0.responseMessages.last?.text.contains("Piece 30") == true })
        #expect(sent[draft, default: 0] > steps.count)
        // The turn before it loses Regenerate and Follow up, and one that scrolls by looks at its own place. Neither is
        // evaluated for every step.
        let others = sent.filter { $0.key != draft }
        #expect(others.count < 6 && others.values.allSatisfy { $0 <= 12 }, "\(others)")

        // Once the reply is over its card shows the chat's text, not the last streamed one.
        #expect(page.shows("Piece 30"))
        store.updateBlock(draft) { $0.responseMessages[$0.responseMessages.count - 1].text = "The saved reply" }
        await page.wait { page.shows("The saved reply") }
        #expect(page.shows("The saved reply") && !page.shows("Piece 30"))
    }

    /// Their fallback names fit on the page and the catalog's name doesn't.
    @Test func theModelButtonsTakeTheirNamesFromACatalogThatArrivesLate() async throws {
        let page = try await HostedChat(["late-catalog": 30], open: "late-catalog")
        defer { page.close() }
        let vendor = "late-catalog-vendor"
        let last = try #require(page.chat.store.lastResponseBlockId)
        page.chat.store.updateBlock(last) { $0.responseMessages.append(Message(aiVendor: AIVendor(rawValue: vendor), text: "Mine", messageId: "late-catalog-other")) }
        try await Task.sleep(for: .milliseconds(600))
        #expect(page.overhang() < 1)

        let provider = ProviderInfo(id: vendor, displayName: String(repeating: "A long name ", count: 8), models: [])
        ProviderCatalog.shared.reset()
        defer {
            CacheStore.shared.remove(StorageSuffix.providerCatalogGlobal)
            ProviderCatalog.shared.reset()
        }
        await page.wait {
            // Another test's sign-out empties the catalog they share.
            if ProviderCatalog.shared.providers.isEmpty {
                CacheStore.shared.write(ProviderCatalogResponse(providers: [provider]), key: StorageSuffix.providerCatalogGlobal)
                ProviderCatalog.shared.paintFromCache()
            }
            return page.overhang() > 100
        }
        #expect(page.overhang() > 100)
    }

    /// The page starts at the top and goes to the newest answer once it has laid out, however long
    /// that takes.
    @Test func layingOutSlowlyIsNotScrollingUp() async throws {
        let page = try await HostedChat(["a": 200, "b": 200])
        defer { page.close() }
        try await page.scroll(to: 0)
        await page.wait { page.chat.server.olderAsked.count == 1 }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { Thread.sleep(forTimeInterval: 1) }
        await page.chat.store.loadConversation("b")
        try await Task.sleep(for: .milliseconds(1200))
        await page.wait { page.scroll.contentOffset.y > page.start + 1000 }
        try await Task.sleep(for: .milliseconds(600))
        #expect(page.scroll.contentOffset.y > page.start + 1000)
        #expect(!page.chat.server.asked.contains { $0.chat == "b" && $0.cursor != nil })
    }

    @Test func theAnswerBeingReadStaysWhenAPageComesInAboveIt() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        page.chat.server.isHolding = true
        try await page.scroll(to: 700)
        await page.wait { page.chat.server.olderAsked.count == 1 }
        let places = try await page.places(of: page.turnOnScreen()) {
            page.chat.server.release()
            await page.waitForTurn(151)
        }
        #expect(page.isLaidOut(151))
        #expect(places.count > 1)
        #expect(places.spread < 1, "\(places)")
    }

    /// The page's 25 turns come in at once and are laid out one by one, from the reader outwards.
    @Test func theTurnsOfAPageAreLaidOutOneByOneFromTheReaderOutwards() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        page.chat.server.isHolding = true
        try await page.scroll(to: 700)
        await page.wait { page.chat.server.olderAsked.count == 1 }
        var first: [Int] = []
        _ = try await page.places(of: page.turnOnScreen()) {
            page.chat.server.release()
            await page.wait {
                if let turn = (151...176).first(where: page.isLaidOut), turn != first.last { first.append(turn) }
                return first.last == 151
            }
        }
        #expect(first.first == 176)
        #expect(first == first.sorted(by: >))
        #expect(first.count > 8, "\(first)")
        #expect((151...200).filter { !page.isLaidOut($0) } == [])
        #expect(page.chat.server.olderAsked.count == 1)
    }

    @Test func theTurnsAroundTheOneThePageGoesToAreLaidOutFirst() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        let store = page.chat.store
        let target = try #require(await store.loadBack(toTurn: "a-p110"))
        store.revealMessageId = "a-r110"
        await page.wait { store.revealMessageId == nil }
        #expect(store.blocks.contains { $0.conversationBlockId == target })
        await page.wait { page.isLaidOut(112) }
        #expect(!page.isLaidOut(101))
        try await Task.sleep(for: .milliseconds(1500))
        let top = try #require(page.top(of: 110))
        #expect(top > 0 && top < 400, "\(top)")
        await page.wait { (101...200).allSatisfy(page.isLaidOut) }
        #expect((101...200).filter { !page.isLaidOut($0) } == [])
        let after = try #require(page.top(of: 110))
        #expect(abs(after - top) < 1, "\(after) \(top)")
    }

    @Test func onePageAtATimeIsEnough() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        try await page.scroll(to: 700)
        await page.waitForTurn(151)
        try await Task.sleep(for: .milliseconds(700))
        #expect(page.chat.server.olderAsked.count == 1)
        try await page.scroll(to: 700)
        await page.waitForTurn(126)
        try await Task.sleep(for: .milliseconds(700))
        #expect(page.chat.server.olderAsked.count == 2)
    }

    @Test func itStaysAtTheVeryTopToo() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        page.chat.server.isHolding = true
        try await page.scroll(to: 0)
        await page.wait { page.chat.server.olderAsked.count == 1 }
        try await Task.sleep(for: .milliseconds(200))
        #expect(abs(page.scroll.contentOffset.y - page.start) < 1)
        let places = try await page.places(of: 176) {
            page.chat.server.release()
            await page.waitForTurn(151)
        }
        #expect(page.isLaidOut(151))
        #expect(places.count > 1)
        #expect(places.spread < 1, "\(places)")
    }

    @Test func itStaysWhileAReplyIsStreaming() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        let store = page.chat.store
        let last = try #require(store.blocks.last { $0.status == .resolved }?.conversationBlockId)
        page.chat.server.isHolding = true
        try await page.scroll(to: 600)
        await page.wait { page.chat.server.olderAsked.count == 1 }
        store.updateBlock(last) { $0.isLoading = true; $0.responseMessages[0].isLoading = true }
        try await Task.sleep(for: .milliseconds(500))
        let places = try await page.places(of: page.turnOnScreen()) {
            for word in 0..<30 {
                store.updateMessage(blockId: last, matching: ["a-r200"]) { $0.text += "\n\nmore \(word)" }
                if word == 10 { page.chat.server.release() }
                try? await Task.sleep(for: .milliseconds(30))
            }
            await page.waitForTurn(151)
        }
        #expect(page.isLaidOut(151))
        #expect(store.blocks.contains { $0.responseMessages.first?.text.hasSuffix("more 29") == true })
        #expect(places.spread < 1, "\(places)")
    }

    @Test func itStaysWhenAnythingAboveGrowsLater() async throws {
        let page = try await HostedChat(["a": 200])
        defer { page.close() }
        try await page.scroll(to: 700)
        await page.waitForTurn(151)
        try await Task.sleep(for: .milliseconds(300))
        try await page.scroll(to: 3000)
        let store = page.chat.store
        let places = try await page.places(of: page.turnOnScreen()) {
            store.updateBlock(store.blocks[3].conversationBlockId) { $0.responseMessages[0].text += "\n\nlate\n\nlate\n\nlate" }
        }
        #expect(places.count > 1)
        #expect(places.spread < 1, "\(places)")
    }

    @Test func turningTheDeviceKeepsTheTurn() async throws {
        let page = try await HostedChat(["a": 200], words: String(repeating: "The boats came back a week later. ", count: 20))
        defer { page.close() }
        let turn = 198
        page.scroll.contentOffset.y += try #require(page.top(of: turn)) - 200
        try await Task.sleep(for: .milliseconds(100))
        let size = page.window.bounds.size
        let height = page.scroll.contentSize.height
        for turned in [CGSize(width: size.width * 1.8, height: size.height), size] {
            page.window.frame.size = turned
            await page.wait { (page.scroll.contentSize.height < height * 0.8) == (turned != size) }
            try await Task.sleep(for: .milliseconds(500))
            let top = try #require(page.top(of: turn))
            #expect(abs(top - 200) < 60, "\(top)")
        }
    }

    @Test func smallPagesKeepComingUntilThereIsEnoughToScroll() async throws {
        let page = try await HostedChat(["a": 60], pageSize: 1)
        defer { page.close() }
        func above() -> CGFloat { page.scroll.contentOffset.y - page.start }
        let lead = page.scroll.bounds.inset(by: page.scroll.adjustedContentInset).height * ChatView.olderTurnsLead
        await page.wait { above() >= lead }
        try await Task.sleep(for: .milliseconds(500))
        #expect(above() >= lead)
        let turns = page.chat.turnIds
        #expect(turns.count < 60, "it stops there")
        #expect(turns == page.chat.names("a", (61 - turns.count)...60))
    }

    @Test func aCitedReplyFarBackIsShownOnceAndNeverAgain() async throws {
        let page = try await HostedChat(["a": 200, "b": 30], open: "b")
        defer { page.close() }
        await page.chat.store.openConversation("a", revealing: "a-r110")
        await page.wait { page.chat.store.revealMessageId == nil }
        try await Task.sleep(for: .milliseconds(1200))
        await page.wait { page.isInUpperHalf(110) }
        let top = try #require(page.top(of: 110))
        #expect(top > 0 && top < 400, "\(top)")
        #expect(page.chat.store.revealMessageId == nil)
        // The turns still to be laid out above would move the page away from the start again.
        await page.waitForTurn(101)
        try await page.scroll(to: 200)
        await page.wait { page.chat.server.olderAsked.count == 4 }
        try await Task.sleep(for: .milliseconds(900))
        #expect(!page.isInUpperHalf(110))
    }

    /// Thumbnails of the turns that just came in show up in the frame the page sets off in, as they
    /// do when laying out the turns has kept the phone busy, and once more as it arrives.
    @Test func whatLoadsOnTheWayDoesNotKeepThePageFromTheCitedReply() async throws {
        let page = try await HostedChat(["a": 200, "b": 30], open: "b")
        defer { page.close() }
        let store = page.chat.store
        await store.openConversation("a", revealing: "a-r110")
        await page.wait { store.revealMessageId == nil }
        let turns = store.blocks.map(\.conversationBlockId)
        func grow(_ turns: ArraySlice<String>) {
            for turn in turns { store.updateBlock(turn) { $0.responseMessages[0].text = "late\n\nlate\n\n" + $0.responseMessages[0].text } }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            grow(turns[..<8])
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.32) { grow(turns[8..<16]) }
        }
        Thread.sleep(forTimeInterval: 0.35)
        try await Task.sleep(for: .milliseconds(1200))
        await page.wait { page.isInUpperHalf(110) }
        let top = try #require(page.top(of: 110))
        #expect(top > 0 && top < 400, "\(top)")
    }

    @Test func goingBackToAChatShowsItsNewestAnswerAgain() async throws {
        let page = try await HostedChat(["a": 40, "b": 40])
        defer { page.close() }
        for chat in ["b", "a"] {
            try await page.scroll(to: 300)
            await page.chat.store.loadConversation(chat)
            try await Task.sleep(for: .milliseconds(900))
            await page.wait { page.scroll.contentOffset.y > page.start + 1000 }
            #expect(page.scroll.contentOffset.y > page.start + 1000)
        }
    }

    /// The turns above the newest answer go in once it is on the screen, and it doesn't move.
    @Test(arguments: [40, 25]) func theFirstPageIsLaidOutTurnByTurnAboveTheNewestAnswer(turns: Int) async throws {
        let page = try await HostedChat(["a": turns, "b": turns], words: String(repeating: "The boats came back a week later. ", count: 20))
        defer { page.close() }
        let first = turns - 24
        await page.wait { page.isLaidOut(first) }
        await page.chat.store.loadConversation("b")
        await page.wait { !page.isLaidOut(first) }
        var counts: [Int] = []
        let places = try await page.places(of: turns) {
            await page.wait {
                let count = (first...turns).filter(page.isLaidOut).count
                if count > 0, count != counts.last { counts.append(count) }
                return page.isLaidOut(first)
            }
        }
        #expect(counts.first.map { $0 < 10 } == true, "\(counts)")
        #expect(counts.count > 8, "\(counts)")
        let onScreen = places.drop { $0 > page.window.bounds.height || $0 < 0 }
        #expect(Array(onScreen.suffix(10)).spread < 1, "\(places)")
        let end = page.scroll.contentSize.height + page.scroll.adjustedContentInset.bottom - page.scroll.bounds.height
        #expect(page.scroll.contentOffset.y <= end + 1, "nothing is below the page's end")
        #expect(page.scroll.contentOffset.y > page.start + 1000)
    }

    /// Only the main thread can lay a text out, and a very long one takes it longer than many frames.
    @Test func aLongAnswerGoesOnThePagePartByPart() async throws {
        let page = try await HostedChat(["a": 40, "b": 2])
        defer { page.close() }
        page.chat.server.rest = (1...120).map { "\\n\\n| A | B |\\n|---|---|\\n| \($0) | two |\\n\\nParagraph \($0) of it." }.joined()
        await page.chat.store.loadConversation("b")
        await page.wait { page.isLaidOut(2) && page.scroll.contentOffset.y > page.start + 100 }
        #expect(!page.shows("Paragraph 120 of"), "the first part is on the page before the rest")
        try await Task.sleep(for: .milliseconds(200))
        let places = try await page.places(of: 2) {
            await page.wait { page.times("Paragraph 120 of") == 2 }
        }
        #expect(!places.isEmpty)
        #expect(places.spread < 1, "the answer being read stays while it and the one above it grow")
    }

    @Test func aChatLoadedWholeIsLeftAlone() async throws {
        let page = try await HostedChat(["a": 25])
        defer { page.close() }
        try await page.scroll(to: 700)
        let offset = page.scroll.contentOffset.y
        let store = page.chat.store
        store.updateBlock(store.blocks[0].conversationBlockId) { $0.responseMessages[0].text += "\n\nlate\n\nlate" }
        try await Task.sleep(for: .milliseconds(300))
        #expect(page.scroll.contentOffset.y == offset)
        #expect(page.chat.server.asked.count == 1)
    }
}

@Suite("Which loaded turns are laid out")
@MainActor
struct TurnRowsTests {
    private func laidOut(_ rows: TurnRows, _ ids: [String]) -> String { ids.filter { rows.row($0).isLaidOut }.joined() }

    @Test func onlyTurnsThatCameBeforeTheOthersWait() {
        let rows = TurnRows()
        rows.update(["d", "e"])
        #expect(!rows.isWaiting)
        rows.update(["b", "c", "d", "e", "f"])
        #expect(rows.isWaiting)
        #expect(laidOut(rows, ["b", "c", "d", "e", "f"]) == "def")
        rows.update(["d", "e", "f"])
        #expect(!rows.isWaiting)
        rows.update(["x", "y"])
        #expect(laidOut(rows, ["x", "y"]) == "xy", "another chat")
    }

    @Test func aChatOpensWithItsNewestTurnsAndTheOthersWait() async {
        let rows = TurnRows()
        let ids = "abcdefgh".map(String.init)
        rows.isPaused = { true }
        rows.update(ids)
        #expect(laidOut(rows, ids) == "fgh")
        rows.layOutMore()
        #expect(laidOut(rows, ids) == "cdefgh", "they didn't fill the page")
        rows.isPaused = { false }
        await settle { !rows.isWaiting }
        #expect(laidOut(rows, ids) == "abcdefgh")
    }

    /// The order the rows of "a" to "h" were laid out in, "f" to "h" being there from the start.
    private func order(reading: String?, before: (TurnRows) -> Void = { _ in }) async -> String {
        let ids = "abcdefgh".map(String.init)
        let rows = TurnRows()
        rows.reading = { reading }
        rows.update(["f", "g", "h"])
        rows.update(ids)
        before(rows)
        var seen = laidOut(rows, ids)
        var ended = false
        rows.onWaiting = { ended = !$0 }
        for _ in 0..<2000 where !ended {
            for id in ids where rows.row(id).isLaidOut && !seen.contains(id) { seen += id }
            try? await Task.sleep(for: .milliseconds(1))
        }
        #expect(ended)
        #expect(!rows.isWaiting)
        return seen
    }

    @Test func theNearestToTheReaderGoFirst() async {
        #expect(await order(reading: "g") == "fghedcba")
        #expect(await order(reading: nil) == "fghedcba")
        #expect(await order(reading: "a") == "fghabcde")
        #expect(await order(reading: "c") == "fghcdbea", "below before above")
    }

    @Test func whereThePageGoesIsLaidOutAtOnceThenWhatIsAroundIt() async {
        #expect(await order(reading: "g") { $0.layOutNow("b") } == "bcdfghae")
        #expect(await order(reading: "g") { $0.layOutNow("a") } == "abcfghde")
    }

    /// SwiftUI can leave out all but the first of the changes within a frame, so nothing but the
    /// turns themselves may be needed.
    @Test func turnsThatComeInWhileOthersAreLaidOutAreLaidOutToo() async {
        let rows = TurnRows()
        var told: [Bool] = []
        rows.onWaiting = { told.append($0) }
        rows.update(["e"])
        rows.update(["c", "d", "e"])
        await settle { rows.row("d").isLaidOut }
        rows.update(["a", "b", "c", "d", "e"])
        await settle { !rows.isWaiting }
        #expect(laidOut(rows, ["a", "b", "c", "d", "e"]) == "abcde")
        await settle { told.count == 2 }
        #expect(told == [true, false])
    }

    @Test func onItsWayToATurnThePageLaysOutNothing() async throws {
        let rows = TurnRows()
        rows.update(["b"])
        var isPaused = true
        rows.isPaused = { isPaused }
        rows.update(["a", "b"])
        try await Task.sleep(for: .milliseconds(200))
        #expect(rows.isWaiting)
        isPaused = false
        await settle { !rows.isWaiting }
        #expect(!rows.isWaiting)
    }
}

@Suite("Where the page is read")
@MainActor
struct ReadingPlaceTests {
    @Test func olderTurnsNeverCountAsNew() {
        func fresh(_ ids: [String], seen: Set<String>) -> [String] { ChatLanding(chat: UUID(), load: UUID(), ids: ids).fresh(seen: seen) }
        #expect(fresh(["3", "4"], seen: []) == ["3", "4"])
        #expect(fresh(["1", "2", "3", "4"], seen: ["3", "4"]).isEmpty)
        #expect(fresh(["1", "2", "3", "4", "5"], seen: ["3", "4"]) == ["5"])
        #expect(fresh([], seen: ["3"]).isEmpty)
    }

    @Test func theMarkIsTheLastStartAboveThePagesTop() {
        let tops: [String: CGFloat] = ["a": 56, "a-reply": 200, "b": 900, "b-reply": 1000]
        #expect(ReadingPlace.mark(in: tops, at: 0) == "a")
        #expect(ReadingPlace.mark(in: tops, at: 899) == "a-reply")
        #expect(ReadingPlace.mark(in: tops, at: 900) == "b")
        #expect(ReadingPlace.mark(in: tops, at: 5000) == "b-reply")
        #expect(ReadingPlace.mark(in: [:], at: 0) == nil)
    }

    @Test func thePageMovesAsFarAsItsMark() {
        #expect(ReadingPlace.offset(300, before: 300, movedBy: 900, range: -60...5000, isMoving: false) == 1200)
        #expect(ReadingPlace.offset(290, before: 300, movedBy: 900, range: -60...5000, isMoving: true) == 1190)
    }

    /// The device was turned: the page has its new size first, and the turns their new places later.
    @Test func aNewLayoutIsToldOnceEveryTurnHasItsPlace() async throws {
        let place = ReadingPlace()
        var told: [String?] = []
        place.onSettled = { told.append(place.markedTurn) }
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        scroll.contentSize = CGSize(width: 400, height: 9000)
        scroll.contentOffset.y = 500
        place.scrollView = scroll
        for (id, top) in [("a", 0.0), ("b", 400), ("c", 900)] { place.moved(id, to: top) }
        try await Task.sleep(for: .milliseconds(50))
        #expect(told == ["b"])
        for (id, top) in [("b", 300.0), ("c", 450)] { place.moved(id, to: top) }
        try await Task.sleep(for: .milliseconds(50))
        #expect(told == ["b", "c"])
    }

    @Test func onItsWayToATurnThePageIsLeftAloneAndThenHeldAgain() async throws {
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        scroll.contentSize = CGSize(width: 400, height: 9000)
        scroll.contentOffset.y = 500
        let place = ReadingPlace()
        place.scrollView = scroll
        place.isHeld = true
        /// The marks come first, then the content is drawn.
        func move(to top: CGFloat) async throws {
            place.moved("a", to: top)
            scroll.contentSize.height += 1
            try await Task.sleep(for: .milliseconds(20))
        }
        try await move(to: 400)
        var again = 0
        place.endJump(place.startJump { again += 1 })
        #expect(again == 0, "nothing moved")
        let jump = place.startJump { again += 1 }
        try await move(to: 700)
        #expect(scroll.contentOffset.y == 500)
        place.isAnimating = true
        place.endJump(jump)
        try await move(to: 720)
        #expect(scroll.contentOffset.y == 500, "still on its way")
        place.isAnimating = false
        #expect(again == 1)
        try await Task.sleep(for: .milliseconds(20))
        try await move(to: 920)
        #expect(scroll.contentOffset.y == 700)
        _ = place.startJump { again += 1 }
        place.endJump(jump)
        try await move(to: 1000)
        #expect(scroll.contentOffset.y == 700, "only its own end ends it")
        place.cancelJump()
        try await move(to: 1100)
        #expect(scroll.contentOffset.y == 800, "a finger has the page")
        #expect(again == 1)
    }

    @Test func thePageMovesInTheFrameTheMarkIsDrawnIn() async throws {
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        scroll.contentSize = CGSize(width: 400, height: 9000)
        scroll.contentOffset.y = 500
        var checks: [@MainActor () -> Void] = []
        let place = ReadingPlace(afterLayout: { check in checks.append(check) })
        place.scrollView = scroll
        place.isHeld = true
        place.moved("a", to: 400)
        try await Task.sleep(for: .milliseconds(20))
        place.moved("a", to: 6400)
        try await Task.sleep(for: .milliseconds(20))
        #expect(scroll.contentOffset.y == 500, "not drawn yet")
        #expect(!place.isNearStart(within: 1600), "but it is known where the page will be")
        scroll.contentSize.height = 15000
        #expect(scroll.contentOffset.y == 6500)
        try await Task.sleep(for: .milliseconds(20))
        scroll.contentSize.height = 15100
        place.moved("a", to: 6500)
        #expect(scroll.contentOffset.y == 6600, "drawn first, told after")
        try await Task.sleep(for: .milliseconds(20))
        place.moved("a", to: 6600)
        #expect(scroll.contentOffset.y == 6600, "it may still change the size")
        let check = try #require(checks.last)
        check()
        #expect(scroll.contentOffset.y == 6700, "a layout that leaves the size alone")
    }

    /// A finger moves the page between the first turn's new place and the last one's.
    @Test func aScrollWhileTheTurnsAreLaidOutDoesNotChangeWhatIsHeld() async throws {
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        scroll.contentSize = CGSize(width: 400, height: 9000)
        scroll.contentOffset.y = 500
        let place = ReadingPlace()
        place.scrollView = scroll
        place.isHeld = true
        place.moved("read", to: 400)
        try await Task.sleep(for: .milliseconds(20))
        place.moved("older", to: 450)
        place.scrolled(to: 490)
        place.moved("read", to: 6400)
        scroll.contentSize.height = 15000
        #expect(scroll.contentOffset.y == 6500)
    }

    @Test func atRestThePageStaysBelowItsStart() {
        #expect(ReadingPlace.offset(-60, before: -60, movedBy: -56, range: -60...5000, isMoving: false) == -60)
        #expect(ReadingPlace.offset(-60, before: -60, movedBy: -56, range: -60...5000, isMoving: true) == -116)
    }

    @Test func onlyImagesNearThePageAreAskedFor() {
        func isNear(_ top: CGFloat) -> Bool {
            ResolvedAttachmentThumbnails.isNear(CGRect(x: 0, y: top, width: 300, height: 64), pageHeight: 800)
        }
        #expect(isNear(300))
        #expect(isNear(-700))
        #expect(isNear(1500))
        #expect(!isNear(-900))
        #expect(!isNear(1700))
        #expect(!isNear(-15_000))
    }

    @Test func aTurnIsAWholeNumberOfPixelsTall() {
        #expect(WholePixelHeight.rounded(361.4, displayScale: 2) == 361.5)
        #expect(WholePixelHeight.rounded(361.4, displayScale: 3) == 1085.0 / 3)
        #expect(WholePixelHeight.rounded(361.0000001, displayScale: 3) == 361)
        #expect(WholePixelHeight.rounded(0, displayScale: 3) == 0)
    }

    @Test func anOffsetTheShorterContentCutIsNotCutTwice() {
        #expect(ReadingPlace.offset(9000, before: 13500, movedBy: -4000, range: -60...9000, isMoving: false) == 9500)
        #expect(ReadingPlace.offset(8000, before: 8000, movedBy: -4000, range: -60...9000, isMoving: false) == 4000)
    }
}

@Suite("What a turn shows of its chat")
@MainActor
struct TurnStateTests {
    private let store = ConversationStore()

    /// Two answered turns, the second one by two models, and an editor.
    init() {
        func turn(_ id: String, _ vendors: [AIVendor]) -> ConversationBlock {
            ConversationBlock(conversationBlockId: id, prompt: id, responseMessages: vendors.map { Message(aiVendor: $0, text: "Hi", messageId: "\(id)-\($0.rawValue)") }, isLoading: false, status: .resolved)
        }
        store.conversationId = "c"
        store.blocks = [turn("a", [.openai]), turn("b", [.openai, .claude]), ConversationBlock(conversationBlockId: "draft", prompt: "", responseMessages: [], isLoading: false, status: .draft)]
    }

    private var states: [TurnState] {
        let states = TurnStates(store)
        return store.blocks.map(states.state)
    }

    @Test func onlyTheEndOfTheChatIsTheLast() {
        #expect(states.map(\.isLast) == [false, false, true])
        #expect(states.map(\.isLastWithResponses) == [false, true, false])
        #expect(states.allSatisfy { $0.conversationId == "c" && $0.role == .owner && $0.frontRequest == nil })
    }

    @Test func aRequestIsKnownToItsOwnTurnAndTheLast() {
        store.awaitingInputs = ["b-CLAUDE": DebugFixtures.approvalRequest]
        #expect(states.map { $0.frontRequest?.messageId } == [nil, "b-CLAUDE", "b-CLAUDE"])
        #expect(states.map { $0.requests.keys.sorted() } == [[], ["b-CLAUDE"], []])
        #expect(states[2].frontRequest?.source == AIVendor.claude.displayName)
        store.awaitingInputs["a-OPENAI"] = DebugFixtures.approvalRequest
        #expect(states.map { $0.frontRequest?.messageId } == ["a-OPENAI", nil, "a-OPENAI"])
        #expect(states[2].frontRequest?.source == nil, "it has no other reply")
    }

    @Test func aPickChangesOnlyItsOwnTurn() {
        let before = states
        store.setVendorSelection(for: "b", vendors: ["CLAUDE"])
        store.setSelectedResponse(for: "b", responseId: "b-CLAUDE")
        store.editorPrompt = "typed"
        #expect(zip(before, states).map { $0 == $1 } == [true, false, true])
        #expect(states[1].vendorSelection == ["CLAUDE"] && states[1].selectedResponse == "b-CLAUDE")
        store.conversationRole = .view
        #expect(zip(before, states).allSatisfy { $0 != $1 })
    }
}
