import Foundation
import Testing
@testable import AI_Wrapper

private let refusedAccess = APIError(status: 403, message: "no")
private let refusedCursor = APIError(status: 400, message: "cursor")

/// More failures than an older page, or an opening, has tries.
private var outOfTries: [Error] { Array(repeating: TestSession.offline, count: ConversationStore.olderRetryDelays.count + 1) }

/// A guest gets a private chat refused, and the person's own one without its costs through its
/// public link. So whoever is signed in reads with their token or not at all.
@Suite("Reading a chat in pages, signed in")
@MainActor
struct SignedInReadingTests {
    private func opened(_ turns: Int = 60) async -> PagedChat {
        let chat = PagedChat(["a": turns])
        chat.signIn()
        await chat.store.loadConversation("a")
        return chat
    }

    @Test func aGuestReadsWithoutAToken() async {
        let chat = PagedChat(["a": 60])
        await chat.store.loadConversation("a")
        await chat.store.loadOlderTurns()
        #expect(chat.server.tokens == ["", ""])
        #expect(chat.session.refreshes == 0)
    }

    @Test func anOlderPageWaitsForTheToken() async {
        let chat = await opened()
        chat.session.failures = [TestSession.offline, APIError(status: 503, message: "busy")]
        #expect(await chat.store.loadOlderTurns())
        #expect(chat.waits == Array(ConversationStore.olderRetryDelays.prefix(2)))
        #expect(chat.server.tokens == ["token", "token"])
        #expect(chat.turnIds == chat.names("a", 11...60))
    }

    @Test func anOlderPageWithoutATokenIsNotAskedForAsAGuest() async {
        let chat = await opened()
        let costs = chat.store.older?.usage
        chat.session.failures = outOfTries
        #expect(await chat.store.loadOlderTurns() == false)
        #expect(chat.server.tokens == ["token"])
        #expect(chat.store.olderState == .failed)
        #expect(chat.store.conversationId == "a")
        #expect(chat.turnIds == chat.names("a", 36...60))
        #expect(chat.store.older?.usage == costs)
        #expect(chat.toasts.toasts.isEmpty)

        #expect(await chat.store.loadOlderTurns(retrying: true))
        #expect(chat.server.tokens == ["token", "token"])
    }

    @Test func openingWaitsForTheTokenToo() async {
        let chat = PagedChat(["a": 60])
        chat.signIn()
        chat.session.failures = [TestSession.offline]
        await chat.store.loadConversation("a")
        #expect(chat.server.tokens == ["token"])
        #expect(chat.turnIds.count == 25)
    }

    @Test func aChatIsNotOpenedAsAGuestForWantOfAToken() async {
        let chat = PagedChat(["a": 60])
        chat.signIn()
        chat.session.failures = outOfTries
        await chat.store.loadConversation("a")
        #expect(chat.server.tokens.isEmpty)
        #expect(chat.store.openFailure == .init(conversationId: "a", revealMessageId: nil, reason: "Your sign-in couldn't be checked. Check your connection and try again."))
        #expect(chat.toasts.toasts.isEmpty)

        await chat.store.retryOpen()
        #expect(chat.server.tokens == ["token"])
        #expect(chat.store.conversationId == "a")
    }

    @Test func theOpenChatLoadedAgainWithoutATokenStays() async {
        let chat = await opened()
        chat.store.editorPrompt = "Still writing"
        let shown = chat.store.blocks
        chat.session.failures = outOfTries
        await chat.store.loadConversation("a")
        #expect(chat.server.tokens == ["token"])
        #expect(chat.store.openFailure == nil)
        #expect(chat.store.blocks.map(\.conversationBlockId) == shown.map(\.conversationBlockId))
        #expect(chat.store.older?.turns == 35)
        #expect(chat.store.editorPrompt == "Still writing")
    }

    /// Whatever the sign-in service answers, unless it says that the session is over. A page's own
    /// refusals have the same statuses and mean something else.
    @Test(arguments: [404, 413, 500]) func aRefusedTokenIsNotARefusedPage(status: Int) async {
        let chat = await opened()
        chat.session.failures = Array(repeating: APIError(status: status, message: "sign-in"), count: 4)
        await chat.store.loadOlderTurns()
        #expect(chat.waits == ConversationStore.olderRetryDelays)
        #expect(chat.server.tokens == ["token"])
        #expect(chat.store.olderState == .failed)
        #expect(chat.store.olderRefusal == nil)
        #expect(chat.turnIds == chat.names("a", 36...60))
    }

    @Test func aTokenRequestThatHungIsNotRepeated() async {
        let chat = await opened()
        chat.store.tokenRetryWindow = .zero
        chat.session.failures = [URLError(.timedOut)]
        await chat.store.loadOlderTurns()
        #expect(chat.waits.isEmpty)
        #expect(chat.store.olderState == .failed)
        #expect(chat.server.tokens == ["token"])
    }

    @Test func anAnswerToARunIsSentWithATokenOrNotAtAll() async {
        let chat = await opened()
        var sent: [String] = []
        chat.store.sendRunAnswer = { token, _, _, _ in sent.append(token); return true }
        chat.store.awaitingInputs["a-r60"] = AwaitingInput(frame: ["type": "approval", "request_id": "q", "run_id": "run"])
        chat.session.failures = [TestSession.offline]
        #expect(await chat.store.submitRunAnswer(messageId: "a-r60", answer: ["decision": "approve"]) == false)
        #expect(sent.isEmpty)
        #expect(chat.toasts.toasts.map(\.message) == [L("conversation.approval.notSent")])
        #expect(chat.store.awaitingInputs["a-r60"] != nil)

        #expect(await chat.store.submitRunAnswer(messageId: "a-r60", answer: ["decision": "approve"]))
        #expect(sent == ["token"])
        #expect(chat.store.awaitingInputs.isEmpty)
    }

    @Test func anotherChatPressedMeanwhileEndsTheWaitForTheToken() async {
        let chat = PagedChat(["a": 60, "b": 10])
        chat.signIn()
        chat.session.failures = [TestSession.offline]
        chat.store.retrySleep = { _ in await chat.store.loadConversation("b") }
        await chat.store.loadConversation("a")
        #expect(chat.server.asked.map(\.chat) == ["b"])
        #expect(chat.store.conversationId == "b")
    }

    @Test func theOutlineIsNotAskedForAsAGuestEither() async {
        let chat = await opened()
        var tokens: [String] = []
        chat.store.fetchOutline = { token, _ in tokens.append(token); return [] }
        chat.session.failures = outOfTries
        await chat.store.loadOutline()
        #expect(tokens.isEmpty)
        #expect(chat.store.outlineState == .failed)

        chat.session.failures = [TestSession.offline]
        await chat.store.loadOutline()
        #expect(tokens == ["token"])
        #expect(chat.store.outlineState == .idle)
    }

    @Test func signingOutDropsThePageOnItsWay() async {
        let chat = await opened()
        chat.server.isHolding = true
        let older = Task { await chat.store.loadOlderTurns() }
        await settle { chat.server.olderAsked.count == 1 }
        chat.signOut()
        chat.server.release()
        #expect(await older.value == false)
        #expect(chat.turnIds.isEmpty)
        #expect(chat.store.conversationId.isEmpty)
        #expect(chat.store.older == nil)
        #expect(chat.store.olderState == .idle)
        #expect(chat.server.asked.count == 2)
    }

    /// Between two tries nobody is signed in any more: the next one would be a guest's.
    @Test func signingOutEndsTheTriesForAPage() async {
        let chat = await opened()
        chat.server.failures = [PagedServer.busy]
        chat.store.retrySleep = { _ in chat.signOut() }
        #expect(await chat.store.loadOlderTurns() == false)
        #expect(chat.server.tokens == ["token", "token"])
        #expect(chat.turnIds.isEmpty)
    }

    @Test func aChatRefusedKeepsTheDraftsOfTheOthers() async {
        let customer = "drafts-of-the-others"
        let chat = PagedChat(["a": 60, "b": 60])
        chat.signIn(as: customer)
        defer { chat.store.resetConversation() }
        chat.store.persistDraft("Still to send", for: "conv-of-another-chat")

        await chat.store.loadConversation("a")
        chat.server.failures = [refusedAccess]
        await chat.store.loadOlderTurns()
        #expect(chat.store.conversationId.isEmpty)
        #expect(chat.store.savedDraft(for: "conv-of-another-chat") == "Still to send")

        chat.server.failures = [refusedAccess]
        await chat.store.loadConversation("b")
        #expect(chat.toasts.toasts.map(\.message) == Array(repeating: L("toasts.conversation.noAccess"), count: 2))
        #expect(chat.store.savedDraft(for: "conv-of-another-chat") == "Still to send")

        chat.store.resetConversation()
        #expect(chat.store.savedDraft(for: "conv-of-another-chat") == nil, "a new chat still starts without any")
    }

    @Test func tryAgainAfterASecondRefusalLoadsTheChatAnew() async {
        let chat = await opened()
        chat.server.failures = [refusedCursor]
        await chat.store.loadOlderTurns()
        chat.server.failures = [refusedCursor]
        await chat.store.loadOlderTurns()
        #expect(chat.store.olderState == .failed)
        #expect(chat.server.asked.filter { $0.cursor == nil }.count == 2)

        chat.server.failures = [refusedCursor]
        await chat.store.loadOlderTurns(retrying: true)
        #expect(chat.server.asked.filter { $0.cursor == nil }.count == 3)
        #expect(chat.store.olderState == .idle)
        #expect(await chat.store.loadOlderTurns())
    }

    /// The server's own words, also for a code this version doesn't know.
    @Test func aPageThatCannotBeGivenSaysWhatTheServerSays() async {
        let chat = await opened()
        let body = #"{"code":"A_CODE_OF_A_LATER_SERVER","error":"The messages before these are too long to load."}"#
        chat.server.failures = [APIError(status: 413, message: "x", body: Data(body.utf8))]
        await chat.store.loadOlderTurns()
        #expect(chat.store.olderRefusal == "The messages before these are too long to load.")
    }
}

/// A turn's requests, answered by the test.
@MainActor
private final class TestStream {
    struct Sent {
        let request: GenerateTextStreamRequest
        let onMetadata: (StreamMetadata) -> Void
        let callbacks: StreamCallbacks
        let end: CheckedContinuation<Void, Error>
    }
    private(set) var sent: [Sent] = []

    init(_ chat: PagedChat) {
        chat.store.streamTurn = { [weak self] _, request, onMetadata, callbacks in
            try await withCheckedThrowingContinuation { end in
                self?.sent.append(Sent(request: request, onMetadata: onMetadata, callbacks: callbacks, end: end))
            }
        }
    }
}

@Suite("Sending in a chat in pages")
@MainActor
struct PagedChatSendingTests {
    private func opened(_ chats: [String: Int], pageSize: Int = 25) async -> (PagedChat, TestStream) {
        let chat = PagedChat(chats)
        chat.server.pageSize = pageSize
        chat.signIn()
        await chat.store.loadConversation("a")
        return (chat, TestStream(chat))
    }

    private func send(_ prompt: String, in chat: PagedChat) -> Task<Void, Never> {
        chat.store.ensureTrailingDraft()
        let id = chat.store.blocks.last!.conversationBlockId
        return Task { await chat.store.generateResponsesStream(blockId: id, overridePrompt: prompt) }
    }

    /// A page can be a single turn: nothing before it names a parent, so its own prompt has to be named.
    @Test func regeneratingAgainAfterAFailureIsStillThatTurn() async throws {
        let (chat, stream) = await opened(["a": 60], pageSize: 1)
        let block = try #require(chat.store.lastResponseBlockId)
        for attempt in 1...3 {
            let again = Task { await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai) }
            await settle { stream.sent.count == attempt }
            try #require(stream.sent.count == attempt)
            #expect(stream.sent[attempt - 1].request.regenerateMessageId == "a-p60")
            stream.sent[attempt - 1].end.resume(throwing: TestSession.offline)
            await again.value
            #expect(chat.store.blocks[0].turnId == "a-p60")
        }
        #expect(await chat.store.loadOlderTurns())
        #expect(chat.turnIds == ["a-p59", "a-p60"])
    }

    /// As the card made for a run that the server lists without a reply.
    @Test func aReplyThatDoesNotNameItsPromptIsStillThatTurns() async throws {
        let (chat, stream) = await opened(["a": 60], pageSize: 1)
        let block = try #require(chat.store.lastResponseBlockId)
        chat.store.updateBlock(block) { $0.responseMessages[0].previousMessageId = nil }
        let again = Task { await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai) }
        await settle { stream.sent.count == 1 }
        try #require(stream.sent.count == 1)
        #expect(stream.sent[0].request.regenerateMessageId == "a-p60")
        stream.sent[0].end.resume(throwing: TestSession.offline)
        await again.value
    }

    /// The same for a turn sent from here, whose prompt only its reply names.
    @Test func regeneratingATurnSentFromHereIsStillThatTurn() async throws {
        let (chat, stream) = await opened(["a": 60])
        let sending = send("New question", in: chat)
        await settle { stream.sent.count == 1 }
        try #require(stream.sent.count == 1)
        stream.sent[0].onMetadata(StreamMetadata(conversationId: "a", messageId: "p-new", responseMessageId: "r-new"))
        stream.sent[0].end.resume(throwing: CancellationError())
        await sending.value

        let block = try #require(chat.store.lastResponseBlockId)
        for attempt in 2...3 {
            let again = Task { await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai) }
            await settle { stream.sent.count == attempt }
            try #require(stream.sent.count == attempt)
            #expect(stream.sent[attempt - 1].request.regenerateMessageId == "p-new")
            stream.sent[attempt - 1].end.resume(throwing: TestSession.offline)
            await again.value
        }
    }

    @Test func comingBackBeforeTheOtherChatIsThereFindsTheReplyStillWritten() async throws {
        let (chat, stream) = await opened(["a": 60, "b": 60])
        let sending = send("New question", in: chat)
        await settle { stream.sent.count == 1 }
        try #require(stream.sent.count == 1)

        chat.server.isHolding = true
        let other = Task { await chat.store.loadConversation("b") }
        await settle { chat.server.asked.last?.chat == "b" }
        let back = Task { await chat.store.loadConversation("a") }
        try await Task.sleep(for: .milliseconds(50))
        chat.server.release()
        await other.value
        await back.value
        #expect(chat.store.conversationId == "a")

        stream.sent[0].onMetadata(StreamMetadata(conversationId: "a", messageId: "p-new", responseMessageId: "r-new"))
        stream.sent[0].callbacks.onDelta("The answer")
        stream.sent[0].end.resume(throwing: CancellationError())
        await sending.value
        let block = try #require(chat.store.blocks.last { !$0.responseMessages.isEmpty })
        #expect(block.prompt == "New question")
        #expect(block.responseMessages.map(\.text) == ["The answer"])
        #expect(!block.isLoading && !block.responseMessages[0].isLoading)
        #expect(chat.store.streamTasks.isEmpty)
    }

    /// Its request stays open until the server has taken the turn. That is no reply of the next chat.
    @Test func aRequestOfAChatThatWasLeftDoesNotHoldUpTheNextOne() async throws {
        let (chat, stream) = await opened(["a": 60, "b": 60])
        let sending = send("New question", in: chat)
        await settle { stream.sent.count == 1 }
        try #require(stream.sent.count == 1)
        await chat.store.loadConversation("b")

        chat.server.chats["b"] = 61
        await chat.store.loadConversation("b")
        #expect(chat.turnIds.last == "b-p61")
        chat.server.failures = [refusedCursor]
        await chat.store.loadOlderTurns()
        #expect(chat.store.olderState == .idle, "the chat was loaded anew for its cursor")

        stream.sent[0].end.resume(throwing: TestSession.offline)
        await sending.value
        #expect(chat.turnIds == chat.names("b", 37...61))
    }

    /// Every new chat's first turn has the same key.
    @Test func theAnswerToANewChatThatWasLeftDoesNotEndTheNextOnes() async throws {
        let chat = PagedChat([:])
        chat.signIn()
        let stream = TestStream(chat)
        let first = send("First", in: chat)
        await settle { stream.sent.count == 1 }
        chat.store.resetConversation()
        let second = send("Second", in: chat)
        await settle { stream.sent.count == 2 }
        try #require(stream.sent.count == 2)

        stream.sent[0].onMetadata(StreamMetadata(messageId: "p-1", responseMessageId: "r-1"))
        #expect(chat.store.streamTasks.values.map(\.isCancelled) == [false])
        #expect(chat.store.headersReceived.isEmpty)
        #expect(chat.store.blocks[0].prompt == "Second")
        #expect(chat.store.blocks[0].isLoading)
        stream.sent[0].end.resume(throwing: TestSession.offline)
        await first.value
        #expect(chat.store.streamTasks.count == 1)
        stream.sent[1].end.resume(throwing: TestSession.offline)
        await second.value
        #expect(!chat.store.blocks[0].isLoading)
    }

    /// The first answer opens the chat; only then do the turn's other models start in it, and only
    /// then does it get its title.
    @Test func aNewChatThatWasLeftIsFinishedOutOfSight() async throws {
        let chat = PagedChat(["b": 10])
        chat.signIn()
        chat.ai.config.append(AIConfig(aiVendor: .claude, model: "m"))
        var titled: [String] = []
        chat.store.createTitle = { _, request in
            titled.append(request.conversationId)
            return CreateConversationTitleResponse(title: "Title of the new chat")
        }
        let stream = TestStream(chat)
        let sending = send("First", in: chat)
        await settle { stream.sent.count == 1 }
        await chat.store.loadConversation("b")
        try #require(stream.sent.count == 1)

        stream.sent[0].onMetadata(StreamMetadata(conversationId: "new", messageId: "p-1", responseMessageId: "r-1"))
        for _ in 0..<100 where stream.sent.count < 2 { try await Task.sleep(for: .milliseconds(20)) }
        try #require(stream.sent.count == 2)
        #expect(stream.sent[1].request.conversationId == "new")
        #expect(chat.store.streamTasks.isEmpty, "not a reply of the chat on screen")
        stream.sent[1].onMetadata(StreamMetadata(conversationId: "new", messageId: "p-1", responseMessageId: "r-2"))
        for sent in stream.sent { sent.end.resume(throwing: CancellationError()) }
        await sending.value
        #expect(titled == ["new"])
        #expect(chat.store.conversationId == "b")
        #expect(chat.store.conversationTitle == "b from 0")
        #expect(chat.turnIds == chat.names("b", 1...10))
        #expect(chat.store.streamTasks.isEmpty)
    }
}
