import Foundation
import Testing
@testable import AI_Wrapper

/// The server lists a reply only once its run has started. These chats are opened before that.
@Suite("A chat opened before its newest reply has started", .serialized)
@MainActor
struct AwaitedReplyTests {
    /// Chat "a", whose newest message has no reply for the first `looks` answers.
    @MainActor
    private final class Opened {
        let chat = PagedChat(["a": 3, "b": 3])
        var looks: Int
        var sentAgo: TimeInterval = 1
        var cancelled: [String] = []
        private(set) var waits = 0

        init(looks count: Int) {
            looks = count
            chat.signIn()
            chat.store.cancelOnServer = { [weak self] in self?.cancelled += $0 }
            chat.store.reattachRun = { _, _, _, _, callbacks in
                callbacks.onDelta("The answer")
                try await Task.sleep(for: .seconds(60))
                return true
            }
            chat.store.retrySleep = { [weak self] _ in
                self?.waits += 1
                await Task.yield()
            }
            chat.store.fetchPage = { [weak self, server = chat.server] token, id, cursor in
                var page = try await server.page(id, cursor, token: token)
                guard let self, id == "a" else { return page }
                let last = page.blocks.count - 1
                page.blocks[last].sentAt = Date().addingTimeInterval(-sentAgo)
                if looks > 0 {
                    looks -= 1
                    page.blocks[last].responseMessages = []
                } else {
                    page.blocks[last].responseMessages[0].text = ""
                    page.blocks[last].responseMessages[0].isLoading = true
                    page.pendingRuns = [PendingRunRef(messageId: "a-r3", runId: "run")]
                }
                return page
            }
        }

        var newest: ConversationBlock { chat.store.blocks.last! }
        func open() async { await chat.store.loadConversation("a") }
        func close() { chat.store.resetConversation() }
    }

    @Test func itWaitsForTheReplyAndThenFollowsIt() async throws {
        let opened = Opened(looks: 3)
        defer { opened.close() }
        await opened.open()
        #expect(opened.newest.isLoading && opened.newest.responseMessages.map(\.isLoading) == [true])
        let block = opened.newest.conversationBlockId
        await settle { opened.newest.responseMessages.first?.messageId == "a-r3" }
        #expect(opened.newest.conversationBlockId == block, "the page stays where it is")
        #expect(opened.newest.responseMessages.count == 1 && opened.newest.isLoading)
        #expect(Array(opened.chat.store.generationIds.values) == ["a-r3"])
        #expect(opened.waits == 3)
    }

    @Test func aReplyThatNeverComesIsGivenUp() async throws {
        let opened = Opened(looks: .max)
        defer { opened.close() }
        await opened.open()
        await settle { !opened.newest.isLoading }
        #expect(opened.newest.responseMessages.isEmpty && opened.waits == 15)
        #expect(opened.chat.store.streamTasks.isEmpty && opened.chat.store.generationIds.isEmpty)
    }

    @Test func anOldMessageWithoutAReplyIsNotWaitedFor() async throws {
        let opened = Opened(looks: .max)
        defer { opened.close() }
        opened.sentAgo = 31
        await opened.open()
        #expect(opened.newest.responseMessages.isEmpty && !opened.newest.isLoading)
        #expect(opened.chat.store.streamTasks.isEmpty && opened.waits == 0)
    }

    @Test func aFailedLookIsNotTheLast() async throws {
        let opened = Opened(looks: 1)
        defer { opened.close() }
        await opened.open()
        opened.chat.server.failures = [PagedServer.busy, URLError(.timedOut)]
        await settle { opened.newest.responseMessages.first?.messageId == "a-r3" }
        #expect(opened.waits == 3)
    }

    /// Before its run has started the server knows nothing it could stop.
    @Test func stopCancelsTheReplyOnceItHasStarted() async throws {
        let opened = Opened(looks: 3)
        defer { opened.close() }
        await opened.open()
        opened.chat.store.stopGenerating(blockId: opened.newest.conversationBlockId)
        #expect(opened.newest.responseMessages.map(\.stopReason) == [StopReasonNote.cancelled])
        await settle { opened.chat.store.generationIds.isEmpty }
        #expect(opened.cancelled == ["a-r3"])
        #expect(!opened.newest.isLoading && opened.newest.responseMessages.map(\.stopReason) == [StopReasonNote.cancelled])
    }

    @Test func theChatThatTookItsPlaceIsLeftAlone() async throws {
        let opened = Opened(looks: 3)
        defer { opened.close() }
        await opened.open()
        await opened.chat.store.loadConversation("b")
        await settle { opened.chat.store.generationIds.isEmpty }
        #expect(opened.chat.store.conversationId == "b")
        #expect(opened.newest.responseMessages.map(\.messageId) == ["b-r3"] && !opened.newest.isLoading)
        #expect(opened.cancelled.isEmpty)
    }
}
