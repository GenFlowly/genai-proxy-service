import SwiftUI
import Testing
import UIKit
@testable import AI_Wrapper

@Suite("The Outline of a chat in pages")
@MainActor
struct PagedOutlineTests {
    private func list(_ turns: Int) -> [OutlineTurn] {
        (1...turns).map { OutlineTurn(promptMessageId: "a-p\($0)", responseMessageIds: ["a-r\($0)", "x"], preview: "**Question** \($0)") }
    }

    private func items(_ store: ConversationStore) -> [OutlineItem] {
        let olderTurns = store.older?.turns ?? 0
        return ChatOutline.olderItems(outline: store.outline ?? [], olderTurns: olderTurns)
            + ChatOutline.items(blocks: store.blocks, olderTurns: olderTurns, vendorName: { $0 })
    }

    @Test func everyTurnKeepsItsNumberWhateverIsLoaded() async throws {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        let viewed = try #require(chat.store.blocks.first { $0.turnId == "a-p40" }?.conversationBlockId)
        func turn(_ id: String?) -> HeaderTurn? {
            ChatOutline.headerTurn(blocks: chat.store.blocks, olderTurns: chat.store.older?.turns ?? 0, viewedId: id)
        }
        for _ in 0..<3 {
            #expect(turn(viewed) == HeaderTurn(number: 40, prompt: "Question 40", count: 60))
            #expect(turn(nil)?.number == 60)
            #expect(items(chat.store).last?.number == 60)
            await chat.store.loadOlderTurns()
        }
        #expect(items(chat.store).map(\.number) == Array(1...60))
    }

    @Test func theTurnsThatAreNotLoadedComeFromTheList() async {
        let chat = PagedChat(["a": 60])
        var asked = 0
        chat.store.fetchOutline = { _, _ in asked += 1; return self.list(60) }
        await chat.store.loadConversation("a")
        await chat.store.loadOutline()
        await chat.store.loadOutline()
        #expect(asked == 1)
        let all = items(chat.store)
        #expect(all.map(\.number) == Array(1...60))
        #expect(all.map(\.isLoaded) == Array(repeating: false, count: 35) + Array(repeating: true, count: 25))
        #expect(all[0].prompt == "Question 1")
        #expect(all[0].meta == "2 responses")

        await chat.store.loadOlderTurns()
        #expect(items(chat.store).map(\.number) == Array(1...60))
        #expect(items(chat.store).filter { !$0.isLoaded }.count == 10)
    }

    @Test func aLongListIsAskedForPageByPageAndReadsFromTheFirstTurnOn() async throws {
        typealias Page = ConversationService.OutlinePage
        let all = list(450)
        var asked: [String?] = []
        let whole = try await ConversationService.wholeOutline { cursor in
            asked.append(cursor)
            let end = cursor.flatMap(Int.init) ?? 450
            let start = max(0, end - 200)
            return Page(turns: Array(all[start..<end]), older: start == 0 ? nil : Page.Older(cursor: String(start), turns: start))
        }
        #expect(whole == all)
        #expect(asked == [nil, "250", "50"])
        #expect(try await ConversationService.wholeOutline { _ in Page(turns: nil, older: nil) } == nil)
        await #expect(throws: APIError.self) {
            try await ConversationService.wholeOutline { _ in Page(turns: all, older: Page.Older(cursor: "x", turns: 5)) }
        }
    }

    @Test func aTurnWithoutTextInTheListIsStillARow() {
        let rows = ChatOutline.olderItems(outline: [OutlineTurn(promptMessageId: "p", responseMessageIds: ["r"], preview: "")], olderTurns: 1)
        #expect(rows.map(\.number) == [1])
        #expect(rows.map(\.prompt) == ["…"])
    }

    @Test func aServerThatCannotListThemLeavesWhatIsLoaded() async throws {
        let chat = PagedChat(["a": 60])
        chat.store.fetchOutline = { _, _ in nil }
        await chat.store.loadConversation("a")
        await chat.store.loadOutline()
        #expect(items(chat.store).map(\.number) == Array(36...60))
        #expect(chat.store.outlineState == .idle)
    }

    @Test func aListThatFailsCanBeAskedForAgain() async {
        let chat = PagedChat(["a": 60])
        var failures = 1
        chat.store.fetchOutline = { _, _ in
            if failures > 0 { failures -= 1; throw PagedServer.busy }
            return self.list(60)
        }
        await chat.store.loadConversation("a")
        await chat.store.loadOutline()
        #expect(chat.store.outlineState == .failed)
        await chat.store.loadOutline()
        #expect(chat.store.outline?.count == 60)
        #expect(chat.store.outlineState == .idle)
    }

    @Test func aTurnThatIsNotLoadedIsLoadedBackTo() async {
        let chat = PagedChat(["a": 200])
        await chat.store.loadConversation("a")
        let block = await chat.store.loadBack(toTurn: "a-p120")
        #expect(block != nil)
        #expect(block == chat.store.blocks.first { $0.turnId == "a-p120" }?.conversationBlockId)
        #expect(chat.server.olderAsked == ["175", "150", "125"])
        #expect(await chat.store.loadBack(toTurn: "a-p120") == block)
        #expect(chat.server.olderAsked.count == 3)
    }

    /// The sheet on screen, over a chat whose last 25 turns are loaded.
    private func sheet(of turns: Int, listed: Bool = true, reading: String?) async throws -> (window: UIWindow, scroll: UIScrollView, chat: PagedChat) {
        let chat = PagedChat(["a": turns])
        if listed { chat.store.fetchOutline = { _, _ in self.list(turns) } }
        await chat.store.loadConversation("a")
        let olderTurns = chat.store.older?.turns ?? 0
        let items = ChatOutline.items(blocks: chat.store.blocks, olderTurns: olderTurns, vendorName: { $0 })
        let current = chat.store.blocks.first { $0.turnId == reading }?.conversationBlockId
        let window = UIWindow(windowScene: try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let page = UIHostingController(rootView: OutlineSheet(items: items, olderTurns: olderTurns, currentId: current, onSelect: { _ in }, onClose: {})
            .environment(\.windowHeight, 844)
            .environmentObject(chat.store)
            .environmentObject(ToastCenter()))
        // Another test's keyboard would make the sheet lower and scroll its list.
        page.safeAreaRegions = .container
        window.rootViewController = page
        window.makeKeyAndVisible()
        func find(_ view: UIView) -> UIScrollView? { view as? UIScrollView ?? view.subviews.lazy.compactMap(find).first }
        await settle { (find(window)?.contentSize.height ?? 0) > 40 * CGFloat(listed ? turns : items.count) }
        try await Task.sleep(for: .milliseconds(1200))
        return (window, try #require(find(window)), chat)
    }

    /// Its list goes with the chat that was loaded before, and a spinner would stand in for it.
    @Test func theListComesAnewWhenTheChatIsLoadedAnewUnderTheSheet() async throws {
        let (window, _, chat) = try await sheet(of: 60, reading: "a-p60")
        defer { window.isHidden = true }
        #expect(chat.store.outline?.count == 60)
        chat.server.chats["a"] = 61
        chat.store.fetchOutline = { _, _ in self.list(61) }
        await chat.store.loadConversation("a")
        await settle { chat.store.outline?.count == 61 }
        #expect(chat.store.outline?.count == 61)
        #expect(chat.store.outlineState == .idle)
    }

    private func layers(in layer: CALayer) -> Int { 1 + (layer.sublayers ?? []).map(layers).reduce(0, +) }

    @Test func theListOpensAtTheTurnBeingReadAndDrawsOnlyWhatIsNearIt() async throws {
        let (window, scroll, _) = try await sheet(of: 1700, reading: "a-p1690")
        defer { window.isHidden = true }
        let row = scroll.contentSize.height / 1700
        #expect(row > 40 && row < 80)
        #expect(abs(scroll.contentOffset.y + scroll.bounds.height / 2 - row * 1689.5) < row, "it is in the middle")
        #expect(layers(in: scroll.layer) < 1000)
    }

    @Test func aShortListIsAsTallAsItsRows() async throws {
        let (window, scroll, _) = try await sheet(of: 3, reading: "a-p2")
        defer { window.isHidden = true }
        #expect(abs(scroll.bounds.height - scroll.contentSize.height) < 1)
        #expect(scroll.bounds.height > 150 && scroll.bounds.height < 250)
    }
}
