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

    // MARK: A reply made again whose connection broke

    /// What the server has of the reply to a turn, one entry for each look at it.
    private func saves(_ replies: [(text: String, stopReason: String?)], to turn: Int = 60, in chat: PagedChat) {
        var replies = replies
        chat.store.fetchPage = { [server = chat.server] token, chat, cursor in
            var page = try await server.page(chat, cursor, token: token)
            if let index = page.blocks.firstIndex(where: { $0.turnId == "a-p\(turn)" }) {
                let saved = replies.count > 1 ? replies.removeFirst() : replies[0]
                page.blocks[index].responseMessages[0].text = saved.text
                page.blocks[index].responseMessages[0].stopReason = saved.stopReason
            }
            return page
        }
    }

    /// Makes the reply to a turn again. `text` of it streams, as part of `run` when it has one, and the connection breaks.
    private func makeAgain(
        _ turn: Int = 60, streaming text: String, of run: String? = nil, until end: Error = URLError(.networkConnectionLost), in chat: PagedChat, _ stream: TestStream
    ) async throws -> Message {
        let block = try #require(chat.store.blocks.first { $0.turnId == "a-p\(turn)" }?.conversationBlockId)
        let before = stream.sent.count
        try await onEmptyServer {
            let again = Task { await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai) }
            await settle { stream.sent.count > before }
            try #require(stream.sent.count == before + 1)
            let sent = stream.sent[before]
            sent.onMetadata(StreamMetadata(conversationId: "a", messageId: "a-p\(turn)", responseMessageId: "a-r\(turn)"))
            if let run { sent.callbacks.onRun(run, nil) }
            if !text.isEmpty { sent.callbacks.onDelta(text) }
            sent.end.resume(throwing: end)
            await again.value
        }
        return try #require(chat.store.blocks.first { $0.conversationBlockId == block }?.responseMessages.first)
    }

    /// The server saves the new one under the id of the old one, once it is whole.
    @Test func theReplyBeforeIsNotTakenForTheOneMadeAgain() async throws {
        let (chat, stream) = await opened(["a": 60])
        saves([("Answer 60", nil), ("Answer 60", nil), ("A new answer", nil)], in: chat)
        let reply = try await makeAgain(streaming: "A new", in: chat, stream)
        #expect(reply.text == "A new answer" && reply.error == nil && !reply.isLoading)
        #expect(chat.waits == [.seconds(5), .seconds(5), .seconds(5)])
    }

    /// Neither the last whole one, nor what is left of one that failed or was stopped since.
    @Test func aReplyThatNeverCameIsNotOneOfThoseBefore() async throws {
        let (chat, stream) = await opened(["a": 60])
        saves([("Answer 60", nil)], in: chat)
        for streamed in ["A second", "", "A third"] {
            let reply = try await makeAgain(streaming: streamed, in: chat, stream)
            #expect(reply.text == streamed && reply.error != nil && !reply.isLoading)
        }
        saves([("A second", nil)], in: chat)
        #expect(try await makeAgain(streaming: "", in: chat, stream).text.isEmpty)
        saves([("A third that somebody stopped", StopReasonNote.cancelled)], in: chat)
        #expect(try await makeAgain(streaming: "", in: chat, stream).text.isEmpty)
    }

    @Test func aReplyThatSaysTheSameAgainIsTheNewOneOnceAllOfItStreamed() async throws {
        let (chat, stream) = await opened(["a": 60])
        saves([("Answer 60", nil)], in: chat)
        let reply = try await makeAgain(streaming: "Answer 60", in: chat, stream)
        #expect(reply.text == "Answer 60" && reply.error == nil)
        #expect(chat.waits.count == 1)
    }

    /// Its run is over when the app is back. A copy that isn't there yet is no reason to show the part that streamed as all of it.
    @Test(arguments: [true, false]) func aRunThatEndedMeanwhileHasTheNewReplyOrNone(isSaved: Bool) async throws {
        let (chat, stream) = await opened(["a": 60])
        saves([("Answer 60", nil)] + (isSaved ? [("A new answer", nil)] : []), in: chat)
        chat.store.reattachRun = { _, _, _, _, _ in false }
        let reply = try await makeAgain(streaming: "A new", of: "run", in: chat, stream)
        #expect(reply.text == (isSaved ? "A new answer" : "A new"))
        #expect((reply.error == nil) == isSaved)
        #expect(!reply.isLoading)
    }

    @Test func aReplyFurtherUpIsLookedForWhereItsMessageIs() async throws {
        let (chat, stream) = await opened(["a": 60])
        while chat.store.older != nil { #expect(await chat.store.loadOlderTurns()) }
        saves([("Answer 5", nil), ("A new answer", nil)], to: 5, in: chat)
        let before = chat.server.asked.count
        let reply = try await makeAgain(5, streaming: "A new", in: chat, stream)
        #expect(reply.text == "A new answer" && reply.error == nil)
        #expect(chat.server.asked[before...].map(\.cursor) == [nil, "35", "10", "10"], "the second look starts where the first one ended")
    }

    @Test func aReplyTooFarBackIsLookedForOnce() async throws {
        let (chat, stream) = await opened(["a": 400])
        while chat.store.older != nil { #expect(await chat.store.loadOlderTurns()) }
        let before = chat.server.asked.count
        let reply = try await makeAgain(5, streaming: "A new", in: chat, stream)
        #expect(reply.text == "A new" && reply.error != nil && !reply.isLoading)
        #expect(chat.server.asked.count - before == 10)
        #expect(chat.waits.count == 1)
    }

    /// It was saved with as much as there was of it.
    @Test(arguments: [nil, "run"]) func aReplyThatFailedOnTheServerSaysWhy(run: String?) async throws {
        let (chat, stream) = await opened(["a": 60])
        chat.store.reattachRun = { _, _, _, _, _ in false }
        chat.store.fetchPage = { [server = chat.server] token, id, cursor in
            var page = try await server.page(id, cursor, token: token)
            if let index = page.blocks.firstIndex(where: { $0.turnId == "a-p60" }) {
                page.blocks[index].responseMessages[0].text = "Half of it"
                page.blocks[index].responseMessages[0].error = "The model broke off."
            }
            return page
        }
        let reply = try await makeAgain(streaming: "Half", of: run, in: chat, stream)
        #expect(reply.text == "Half of it" && reply.error == "The model broke off." && !reply.isLoading)
    }

    // MARK: A reply that may not be saved

    /// All of it is there. Under its id, the server has the one before.
    @Test(arguments: [nil, "run"]) func aReplyThatMayNotBeSavedSaysSoAndIsNotLookedFor(run: String?) async throws {
        let (chat, stream) = await opened(["a": 60])
        let asked = chat.server.asked.count
        chat.store.reattachRun = { _, _, _, _, callbacks in try NotSaved.follow(NotSaved.rest, callbacks) }
        let reply = try await makeAgain(
            streaming: run == nil ? "A new answer" : "A new", of: run, until: run == nil ? NotSaved.error(NotSaved.end) : URLError(.networkConnectionLost), in: chat, stream
        )
        #expect(reply.text == "A new answer" && reply.error == NotSaved.words && !reply.isLoading)
        #expect(chat.server.asked.count == asked && chat.waits.isEmpty)
    }

    /// Its run was over when the app came back, and the rest of it never comes: "Copy it" would be said of a part. A save that
    /// was only late has all of it.
    @Test(arguments: [true, false]) func aPartOfAReplyThatMayNotBeSavedIsNotShownAsAllOfIt(isLate: Bool) async throws {
        let (chat, stream) = await opened(["a": 60])
        saves([("Answer 60", nil)] + (isLate ? [("A new answer", nil)] : []), in: chat)
        chat.store.reattachRun = { _, _, _, _, callbacks in try NotSaved.follow([NotSaved.end], callbacks) }
        let reply = try await makeAgain(streaming: "A new", of: "run", in: chat, stream)
        #expect(reply.text == (isLate ? "A new answer" : "A new") && !reply.isLoading)
        #expect(reply.error == (isLate ? nil : L("errors.ai.generateTextStreamFailed")))
    }

    // MARK: The end of a look for a saved reply

    enum End: CaseIterable { case stop, leaving, signOut }

    private func end(_ block: String, by end: End, in chat: PagedChat) async {
        switch end {
        case .stop: chat.store.stopGenerating(blockId: block)
        case .leaving: await chat.store.loadConversation("b")
        case .signOut: chat.signOut()
        }
    }

    /// What is there of a look that was ended while it waited. Without its end it would go on for minutes.
    private func expect(_ block: String, endedBy end: End, saying text: String, in chat: PagedChat) throws {
        guard end == .stop else {
            #expect(chat.store.conversationId == (end == .leaving ? "b" : ""))
            #expect(chat.store.blocks.allSatisfy { !$0.isLoading && $0.responseMessages.allSatisfy { $0.error == nil } })
            return
        }
        let card = try #require(chat.store.blocks.first { $0.conversationBlockId == block })
        let reply = try #require(card.responseMessages.first)
        #expect(reply.text == text && reply.error == nil && reply.stopReason == StopReasonNote.cancelled)
        #expect(!card.isLoading && !reply.isLoading)
    }

    @Test(arguments: [nil, "run"], End.allCases) func whatEndsAReplyEndsTheLookForItToo(run: String?, by end: End) async throws {
        let (chat, stream) = await opened(["a": 60, "b": 60])
        var isLooking = false, isOver = false
        chat.store.cancelOnServer = { _ in }
        chat.store.reattachRun = { _, _, _, _, _ in false }
        // The first look of a run that is over doesn't wait.
        chat.store.fetchPage = { [server = chat.server] token, id, cursor in
            if id == "a" { throw URLError(.networkConnectionLost) }
            return try await server.page(id, cursor, token: token)
        }
        chat.store.retrySleep = { _ in
            isLooking = true
            try await Task.sleep(for: .seconds(60))
        }
        let block = try #require(chat.store.lastResponseBlockId)
        try await onEmptyServer {
            Task {
                await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai)
                isOver = true
            }
            await settle { stream.sent.count == 1 }
            let sent = try #require(stream.sent.first)
            sent.onMetadata(StreamMetadata(conversationId: "a", messageId: "a-p60", responseMessageId: "a-r60"))
            if let run { sent.callbacks.onRun(run, nil) }
            sent.callbacks.onDelta("A new")
            sent.end.resume(throwing: URLError(.networkConnectionLost))
            await settle { isLooking }
            #expect(isLooking && !isOver)

            await self.end(block, by: end, in: chat)
            await settle { isOver }
            #expect(isOver)
            try expect(block, endedBy: end, saying: "A new", in: chat)
            #expect(chat.store.streamTasks.isEmpty && chat.store.generationIds.isEmpty, "it can be made again at once")
        }
    }

    @Test(arguments: End.allCases) func whatEndsAReplyThatIsFollowedEndsTheLookForItToo(by end: End) async throws {
        let chat = PagedChat(["a": 60, "b": 60])
        chat.signIn()
        var isLooking = false
        chat.store.cancelOnServer = { _ in }
        chat.store.fetchPage = { [server = chat.server] token, id, cursor in
            var page = try await server.page(id, cursor, token: token)
            if id == "a" { page.pendingRuns = [PendingRunRef(messageId: "a-r60", runId: "run")] }
            return page
        }
        // It ended without a word: its reply is saved in a moment.
        chat.store.reattachRun = { _, _, _, _, _ in true }
        chat.store.retrySleep = { _ in
            isLooking = true
            try await Task.sleep(for: .seconds(60))
        }
        try await onEmptyServer {
            await chat.store.loadConversation("a")
            await settle { isLooking }
            #expect(isLooking)
            let block = try #require(chat.store.lastResponseBlockId)
            await self.end(block, by: end, in: chat)
            await settle { chat.store.generationIds.isEmpty }
            #expect(chat.store.streamTasks.isEmpty && chat.store.generationIds.isEmpty)
            try expect(block, endedBy: end, saying: "", in: chat)
        }
    }

    /// Its request is still open then, for the ids that its answer names.
    @Test func aReplyStoppedBeforeTheServerAnsweredShowsNoError() async throws {
        let (chat, stream) = await opened(["a": 60])
        chat.store.cancelOnServer = { _ in }
        let sending = send("New question", in: chat)
        await settle { stream.sent.count == 1 }
        let sent = try #require(stream.sent.first)
        let block = try #require(chat.store.lastResponseBlockId)
        chat.store.stopGenerating(blockId: block)
        sent.end.resume(throwing: URLError(.networkConnectionLost))
        await sending.value
        let card = try #require(chat.store.blocks.first { $0.conversationBlockId == block })
        #expect(card.responseMessages.map(\.error) == [nil] && card.responseMessages.map(\.stopReason) == [StopReasonNote.cancelled])
        #expect(!card.isLoading && !card.responseMessages[0].isLoading)
    }

    /// The chat was left and opened again before the server had stopped it.
    @Test func aReplyThatIsFollowedAgainCanBeStoppedAgain() async throws {
        let chat = PagedChat(["a": 60])
        chat.signIn()
        var stopped: [String] = []
        chat.store.cancelOnServer = { stopped += $0 }
        chat.store.fetchPage = { [server = chat.server] token, id, cursor in
            var page = try await server.page(id, cursor, token: token)
            page.pendingRuns = [PendingRunRef(messageId: "a-r60", runId: "run")]
            return page
        }
        chat.store.reattachRun = { _, _, _, _, _ in
            try await Task.sleep(for: .seconds(60))
            return true
        }
        try await onEmptyServer {
            for times in 1...2 {
                await chat.store.loadConversation("a")
                let block = try #require(chat.store.lastResponseBlockId)
                chat.store.stopGenerating(blockId: block)
                await settle { stopped.count == times && chat.store.generationIds.isEmpty }
                #expect(stopped == Array(repeating: "a-r60", count: times))
                #expect(chat.store.generationIds.isEmpty)
                chat.store.resetConversation()
            }
        }
    }

    /// Between Send and the first answer: whether that opens the chat, or the next model would have to.
    @Test(arguments: [true, false]) func theOtherModelsAreNotAskedOnceThePersonHasSignedOut(isTaken: Bool) async throws {
        let chat = PagedChat([:])
        chat.signIn()
        chat.auth.wipeDevice = {}
        chat.ai.config.append(AIConfig(aiVendor: .claude, model: "m"))
        let stream = TestStream(chat)
        try await onEmptyServer {
            let sending = send("First", in: chat)
            await settle { stream.sent.count == 1 }
            let sent = try #require(stream.sent.first)
            chat.auth.logout()
            if isTaken { sent.onMetadata(StreamMetadata(conversationId: "new", messageId: "p-1", responseMessageId: "r-1")) }
            // Longer than the others wait for the chat to be there.
            try await Task.sleep(for: .milliseconds(400))
            sent.end.resume(throwing: isTaken ? CancellationError() : APIError(status: 400, message: "No such model"))
            await settle { stream.sent.count > 1 }
            #expect(stream.sent.count == 1)
            for other in stream.sent.dropFirst() { other.end.resume(throwing: CancellationError()) }
            await sending.value
        }
    }

    /// How far a reply had come when its chat was left.
    enum Late: CaseIterable { case streamed, streamedByARun, followedRun, lookedFor }

    /// Its card has the same ids again.
    @Test(arguments: Late.allCases) func whatEndsLateLeavesTheChatThatWasOpenedAgainAlone(late: Late) async throws {
        let (chat, stream) = await opened(["a": 60])
        let answer = Pause()
        var isOver = false
        chat.store.reattachRun = { _, _, _, _, _ in
            await answer.wait()
            throw StreamGenerationError(message: "The model broke off.")
        }
        chat.store.fetchPage = { [server = chat.server] token, id, cursor in
            let page = try await server.page(id, cursor, token: token)
            if late == .lookedFor, !answer.isOn { await answer.wait() }
            return page
        }
        let block = try #require(chat.store.lastResponseBlockId)
        try await onEmptyServer {
            Task {
                await chat.store.generateResponsesStream(blockId: block, vendorToRegenerate: .openai)
                isOver = true
            }
            await settle { stream.sent.count == 1 }
            let sent = try #require(stream.sent.first)
            sent.onMetadata(StreamMetadata(conversationId: "a", messageId: "a-p60", responseMessageId: "a-r60"))
            if late == .streamedByARun || late == .followedRun { sent.callbacks.onRun("run", nil) }
            sent.callbacks.onDelta("A new")
            let breaksOff = { sent.end.resume(throwing: URLError(.networkConnectionLost)) }
            if late == .followedRun || late == .lookedFor {
                breaksOff()
                await settle { answer.isOn }
                #expect(answer.isOn)
            }
            chat.store.resetConversation()
            await chat.store.loadConversation("a")
            #expect(chat.store.lastResponseBlockId == block)
            if late == .streamed || late == .streamedByARun { breaksOff() }
            answer.end()
            await settle { isOver }
            #expect(isOver)
        }
        let reply = try #require(chat.store.blocks.first { $0.conversationBlockId == block }?.responseMessages.first)
        #expect(reply.text == "Answer 60" && reply.error == nil && reply.stopReason == nil)
    }

    /// Opened again, the card shows what the server has, and only that is the reply before.
    @Test func whatACardHasShownGoesWithItsChat() async throws {
        let (chat, stream) = await opened(["a": 60])
        saves([("Answer 60", nil)], in: chat)
        for streamed in ["Another", ""] { #expect(try await makeAgain(streaming: streamed, in: chat, stream).error != nil) }
        chat.store.resetConversation()
        await chat.store.loadConversation("a")
        saves([("Another", nil)], in: chat)
        let reply = try await makeAgain(streaming: "", in: chat, stream)
        #expect(reply.text == "Another" && reply.error == nil)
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

/// What the server sends of a run whose reply may not be saved (UA-853): `rest` while it still follows the run, `end` alone
/// once the run is over (RunActivity.kt).
private enum NotSaved {
    static let end = #"{"t":"done","status":"error","m":"x","c":"TURN_REPLY_NOT_SAVED"}"#
    static let rest = [
        #"{"t":"run","v":"run","s":3}"#, #"{"t":"c","v":" answer","s":4}"#, #"{"t":"done","status":"error","m":"x","c":"TURN_REPLY_NOT_SAVED","s":4}"#,
    ]
    static let words = "This response may not be saved. Copy it if you want to keep it: it might not be here the next time you open this chat."

    @MainActor static func follow(_ lines: [String], _ callbacks: StreamCallbacks) throws -> Bool {
        for line in lines { _ = try GenerateTextStreamService.processLine(line, callbacks) }
        return true
    }

    @MainActor static func error(_ line: String) -> Error {
        do { _ = try follow([line], StreamCallbacks(onDelta: { _ in })) } catch { return error }
        return CancellationError()
    }
}

extension RepeatedChangesTests {
    /// The chat is opened while a run still writes its last reply.
    @Suite("A reply that may not be saved, followed by a chat that opens")
    @MainActor
    struct NotSavedWhenOpened {
        /// `saved`: what the server has under the id of the reply.
        private func open(saved: String, _ lines: [String]) async throws -> (reply: Message, usageAsked: Int) {
            let chat = PagedChat(["a": 60])
            chat.signIn()
            chat.store.fetchPage = { [server = chat.server] token, id, cursor in
                var page = try await server.page(id, cursor, token: token)
                page.pendingRuns = [PendingRunRef(messageId: "a-r60", runId: "run")]
                page.blocks[page.blocks.count - 1].responseMessages[0].text = saved
                return page
            }
            chat.store.reattachRun = { _, _, _, _, callbacks in try NotSaved.follow(lines, callbacks) }
            return try await onServer({ _ in .status(404) }) {
                await chat.store.loadConversation("a")
                await settle { chat.store.generationIds.isEmpty }
                let block = try #require(chat.store.blocks.first { $0.turnId == "a-p60" })
                #expect(!block.isLoading)
                return (try #require(block.responseMessages.first), StubServer.asked.count)
            }
        }

        /// The usage under its id is of the reply before.
        @Test func allOfItIsThereAndSaysSo() async throws {
            let (reply, usageAsked) = try await open(saved: "Answer 60", NotSaved.rest)
            #expect(reply.text == " answer" && reply.error == NotSaved.words && !reply.isLoading)
            #expect(usageAsked == 0)
        }

        @Test func theOneBeforeIsThereAgainOnceTheRunIsOver() async throws {
            let (reply, _) = try await open(saved: "Answer 60", [NotSaved.end])
            #expect(reply.text == "Answer 60" && reply.error == nil && !reply.isLoading)
        }

        @Test func aCardWithNothingOnItSaysThatItFailed() async throws {
            let (reply, _) = try await open(saved: "", [NotSaved.end])
            #expect(reply.text.isEmpty && reply.error == L("errors.ai.generateTextStreamFailed") && !reply.isLoading)
        }
    }
}
