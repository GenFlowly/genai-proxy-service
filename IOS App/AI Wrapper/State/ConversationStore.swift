import Foundation
import SwiftUI
import Combine

/// Mirrors src/context/ConversationContext.tsx — the block list, streaming generation
/// with per-vendor cancellation, durable-run reattach and human-in-the-loop, background
/// recovery, conversation load/reset, fork and titles.
@MainActor
final class ConversationStore: ObservableObject {
    @Published var conversationId: String = ""
    @Published var conversationTitle: String?
    @Published var conversationRole: ConversationRole = .owner
    /// The open conversation is a build conversation: the page shows only `opensInMacAppNote`.
    @Published var opensInMacApp = false
    static let opensInMacAppNote = ServerMessage(code: "CONVERSATION_OPENS_IN_MAC_APP")
    @Published var blocks: [ConversationBlock] = [ConversationStore.defaultBlock()]
    @Published var selectedResponseByBlock: [String: String] = [:]
    @Published var vendorSelectionByBlock: [String: [String]] = [:]
    /// Active draft text (web: ConversationUIContext.editorPrompt) — feeds the TokenCounter.
    @Published var editorPrompt: String = ""
    /// Project the NEXT brand-new conversation is created into (history's per-project
    /// "new conversation"); cleared by resetConversation.
    @Published var pendingProjectId: String?
    /// messageId → the durable run's pending input request (RunHitlBanner).
    @Published var awaitingInputs: [String: AwaitingInput] = [:]
    /// Ask-from-selection: quotes waiting for the draft editor (AskSelectionContext).
    @Published var pendingAsks: [String] = []
    /// Bumped to hand keyboard focus to the trailing draft editor (follow-up flow).
    @Published var focusDraftRequest = 0
    /// Last request a composer acted on. Following up creates the composer that must take focus,
    /// and a view created after the change never sees it through `onChange`.
    var handledFocusDraftRequest = 0
    /// Bumped when the conversation is dragged back up: a draft editor in use is put away.
    @Published var putAwayDraftRequest = 0
    /// A reply to show once its conversation has loaded (a cited past conversation opened at the
    /// reply the source came from).
    @Published var revealMessageId: String?

    /// What lies before the loaded turns; nil when they are the whole chat.
    @Published private(set) var older: OlderTurns?
    @Published private(set) var olderState = LoadState.idle
    enum LoadState { case idle, loading, failed }
    /// The server's words when it can't give the page before at all. Asking again is no use.
    @Published private(set) var olderRefusal: String?
    /// Turns are being loaded back to one the person asked for: a cited reply, or a pick in the Outline.
    @Published private(set) var isSeeking = false
    /// Every turn of the chat by its prompt, once the Outline asked for them. Empty from a server
    /// that can't list them.
    @Published private(set) var outline: [OutlineTurn]?
    @Published private(set) var outlineState = LoadState.idle
    /// The chat that couldn't be opened, shown in place of the previous one.
    @Published private(set) var openFailure: OpenFailure?
    struct OpenFailure: Equatable {
        let conversationId: String
        let revealMessageId: String?
        /// Why, when the server or the phone says so in words for a person.
        let reason: String?
    }

    /// Changes whenever a chat is put on screen or leaves it. Older turns asked for by an earlier
    /// one don't belong on this one.
    @Published private(set) var openLoad = UUID()
    /// Changes when a different chat is opened, or the open one is left; not when it is loaded again.
    @Published private(set) var openedChat = UUID()
    /// The chat asked for last. An answer for any other is dropped.
    private var openRequest = UUID()
    private var olderTask: Task<Bool, Never>?
    private var seek: UUID?
    /// The server refused this chat's cursor and the chat was loaded anew for it. A second refusal
    /// in a row waits for the person, or the two would take turns forever.
    private var wasCursorRefused = false
    /// A failed older page is asked for again after these delays, then waits for "Try again".
    static let olderRetryDelays: [Duration] = [.seconds(1), .seconds(2), .seconds(4)]
    /// A token request can hang for longer than all these pauses: none is tried again after this.
    /// Replaced in tests.
    var tokenRetryWindow: Duration = .seconds(15)

    /// One page of a chat: its newest turns, or the ones before the cursor. Replaced in tests.
    var fetchPage: (_ token: String, _ conversationId: String, _ cursor: String?) async throws -> GetConversationResult = { token, id, cursor in
        // An older page has retries of its own.
        try await ConversationService.getConversation(token: token, conversationId: id, cursor: cursor, retries: cursor == nil ? APIClient.defaultRetries : 0)
    }
    /// Replaced in tests.
    var fetchOutline: (_ token: String, _ conversationId: String) async throws -> [OutlineTurn]? = { token, id in
        try await ConversationService.getOutline(token: token, conversationId: id)
    }
    var retrySleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    /// Sends a turn to one model and streams its reply. Replaced in tests.
    var streamTurn: (_ token: String, _ request: GenerateTextStreamRequest, _ onMetadata: @escaping (StreamMetadata) -> Void, _ callbacks: StreamCallbacks) async throws -> Void = { token, request, onMetadata, callbacks in
        try await GenerateTextStreamService.generateTextStream(token: token, request: request, onMetadata: onMetadata, callbacks: callbacks)
    }
    /// Picks up the stream of a reply still being written. Replaced in tests.
    var reattachRun: (_ token: String, _ runId: String, _ conversationId: String, _ fromSeq: Int, _ callbacks: StreamCallbacks) async throws -> Bool = { token, runId, id, fromSeq, callbacks in
        try await StreamRecoveryService.reattachRun(token: token, runId: runId, conversationId: id, fromSeq: fromSeq, callbacks: callbacks)
    }
    /// Replaced in tests.
    var sendRunAnswer: (_ token: String, _ runId: String, _ conversationId: String, _ answer: [String: String]) async throws -> Bool = { token, runId, id, answer in
        try await StreamRecoveryService.resumeRun(token: token, runId: runId, conversationId: id, answer: answer)
    }
    /// Replaced in tests.
    var createTitle: (_ token: String, _ request: CreateConversationTitleRequest) async throws -> CreateConversationTitleResponse = { token, request in
        try await CreateConversationTitleService.createConversationTitle(token: token, request: request)
    }
    /// Replaced in tests.
    var markReadOnServer: (_ token: String, _ conversationId: String) async -> Void = { token, id in
        try? await ConversationHistoryService.markConversationRead(token: token, conversationId: id)
    }

    var streamTasks: [String: Task<Void, Error>] = [:]
    /// The text of each reply still streaming, by message id: its placeholder's, then the
    /// server's once the headers name it.
    private var streamingTexts: [String: StreamingText] = [:]
    /// Client-minted generation ids per stream key, so Stop can cancel server-side work
    /// even before the response headers arrive.
    var generationIds: [String: String] = [:]
    /// Every text that a card whose reply was made again has shown, also those of tries that failed, by block and vendor.
    private var shownReplies: [String: Set<String>] = [:]
    /// Streams Stop was pressed for, and streams whose response headers have arrived. A stream
    /// stopped before its headers keeps its request open until they come: they carry the
    /// conversation id a new chat's other vendors join, and without it the next vendor starts a
    /// conversation of its own. A vendor stopped before it launched still sends its request, so
    /// the server records it as stopped.
    private var stopRequested: Set<String> = []
    var headersReceived: Set<String> = []
    /// Changes when the user leaves the conversation. A stream from an earlier session belongs
    /// to a conversation no longer on screen: it must not write into this one.
    private var streamSession = UUID()
    /// How long a reply stopped before its headers waits for them before giving up on them.
    private static let stopHeadersTimeoutNanoseconds: UInt64 = 30_000_000_000
    private var askSourceMessageId: String?

    private weak var auth: AuthStore?
    private weak var ai: AIStore?
    private weak var toasts: ToastCenter?
    private weak var history: HistoryStore?

    func configure(auth: AuthStore, ai: AIStore, toasts: ToastCenter, history: HistoryStore? = nil) {
        self.auth = auth
        self.ai = ai
        self.toasts = toasts
        self.history = history
    }

    func streamingText(for messageId: String) -> StreamingText {
        streamingTexts[messageId] ?? .idle
    }

    static func defaultBlock() -> ConversationBlock {
        ConversationBlock(conversationBlockId: "conv-default", prompt: "", responseMessages: [], isLoading: false, status: .draft)
    }

    // MARK: - Block helpers

    func updateBlock(_ id: String, _ transform: (inout ConversationBlock) -> Void) {
        guard let index = blocks.firstIndex(where: { $0.conversationBlockId == id }) else { return }
        transform(&blocks[index])
    }

    func updateMessage(blockId: String, matching ids: Set<String>, _ transform: (inout Message) -> Void) {
        guard let blockIndex = blocks.firstIndex(where: { $0.conversationBlockId == blockId }) else { return }
        for messageIndex in blocks[blockIndex].responseMessages.indices
        where ids.contains(blocks[blockIndex].responseMessages[messageIndex].messageId) {
            transform(&blocks[blockIndex].responseMessages[messageIndex])
        }
    }

    @discardableResult
    func addNewBlock() -> String {
        let id = "conv-\(Int(Date().timeIntervalSince1970 * 1000))"
        blocks.append(ConversationBlock(conversationBlockId: id, prompt: "", responseMessages: [], isLoading: false, status: .draft))
        return id
    }

    func getSelectedResponse(for blockId: String) -> String? {
        let value = selectedResponseByBlock[blockId]
        return (value?.isEmpty ?? true) ? nil : value
    }

    func setSelectedResponse(for blockId: String, responseId: String) {
        selectedResponseByBlock[blockId] = responseId
    }

    func getVendorSelection(for blockId: String) -> [String] {
        vendorSelectionByBlock[blockId] ?? []
    }

    func setVendorSelection(for blockId: String, vendors: [String]) {
        vendorSelectionByBlock[blockId] = vendors
    }

    /// The last block that has responses — only it offers Regenerate / Follow up.
    var lastResponseBlockId: String? {
        blocks.last { !$0.responseMessages.isEmpty }?.conversationBlockId
    }

    // MARK: - Drafts

    private func draftKey(_ blockId: String) -> String? {
        auth?.customerId.map { StorageSuffix.customerKey($0, StorageSuffix.promptEditorContentPrefix + "conv-\(blockId)") }
    }

    func savedDraft(for blockId: String) -> String? {
        draftKey(blockId).flatMap { CacheStore.shared.readString($0) }
    }

    func persistDraft(_ text: String, for blockId: String) {
        guard let key = draftKey(blockId) else { return }
        CacheStore.shared.writeString(text.isEmpty ? nil : text, key: key)
    }

    /// The empty last block waiting for input. A block mid-generation is also still `draft`, but isn't one.
    var trailingDraft: ConversationBlock? {
        guard let last = blocks.last, last.status == .draft, last.responseMessages.isEmpty, !last.isLoading else { return nil }
        return last
    }

    /// An empty editor follows a sent last turn as soon as it starts generating, so the editor stays
    /// on the bottom of the page and a follow-up is always one tap away (ConversationWidget). A
    /// viewer who can only read gets none.
    func ensureTrailingDraft() {
        guard conversationRole != .view, let last = blocks.last, last.status == .resolved || last.isLoading else { return }
        addNewBlock()
    }

    // MARK: - Follow up (ConversationBlock.handleFollowUp + Response.handleFollowUp)

    func followUp(fromBlock blockId: String, messageId: String) {
        // A viewer has no editor to follow up in (ensureTrailingDraft); the server refuses their posts.
        guard conversationRole != .view else { return }
        setSelectedResponse(for: blockId, responseId: messageId)
        if let draft = trailingDraft {
            setSelectedResponse(for: draft.conversationBlockId, responseId: messageId)
        } else {
            let id = addNewBlock()
            setSelectedResponse(for: id, responseId: messageId)
        }
        focusDraftRequest += 1
    }

    // MARK: - Ask from selection (AskSelectionContext)

    /// "foo\nbar" → "> foo\n> bar" (blank selected lines become bare ">").
    static func markdownQuote(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: "\n")
            .map { line -> String in
                var quoted = "> \(line)"
                while quoted.last?.isWhitespace == true { quoted.removeLast() }
                return quoted
            }
            .joined(separator: "\n")
    }

    /// Queues selected response text as a quote for the draft; all asks of one draft come
    /// from one response, so quoting another one switches the chain and tells the user.
    func ask(selectedText: String, fromBlock blockId: String, message: Message) {
        let hadAsks = askSourceMessageId != nil
        let switched = hadAsks && askSourceMessageId != message.messageId
        askSourceMessageId = message.messageId
        pendingAsks.append(Self.markdownQuote(selectedText))
        followUp(fromBlock: blockId, messageId: message.messageId)
        if switched {
            toasts?.showToast(L("conversation.response.askSourceSwitched", ["vendor": message.aiVendor.displayName]))
        }
    }

    func resetAskSession() {
        askSourceMessageId = nil
        pendingAsks = []
    }

    // MARK: - Stop

    /// Freezes the stopped replies and cancels their server work (the Stop button). Without a
    /// block it stops every reply in progress and drops their requests at once.
    func stopGenerating(blockId: String? = nil, vendor: AIVendor? = nil) {
        let keys = generationIds.keys.filter { key in
            guard !stopRequested.contains(key) else { return false }
            guard let blockId else { return true }
            if let vendor { return key == "\(blockId)-\(vendor.rawValue)" }
            return key.hasPrefix("\(blockId)-")
        }
        guard !keys.isEmpty else { return }
        var idsToCancel: [String] = []
        for key in keys {
            stopRequested.insert(key)
            guard let generationId = generationIds[key] else { continue }
            // A reply that hasn't started is cancelled once it has (`awaitStart`).
            if !generationId.hasPrefix(Self.awaitedPrefix) { idsToCancel.append(generationId) }
            if blockId == nil || headersReceived.contains(key) {
                streamTasks[key]?.cancel()
            } else {
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: Self.stopHeadersTimeoutNanoseconds)
                    guard let self, self.generationIds[key] == generationId else { return }
                    self.streamTasks[key]?.cancel()
                }
            }
        }
        if let blockId {
            let vendors = Set(keys.map { String($0.dropFirst(blockId.count + 1)) })
            updateBlock(blockId) { block in
                for index in block.responseMessages.indices
                where block.responseMessages[index].isLoading && vendors.contains(block.responseMessages[index].aiVendor.rawValue) {
                    Self.markStopped(&block.responseMessages[index])
                }
            }
        }
        guard !idsToCancel.isEmpty else { return }
        // Cancelling the request only detaches this client — generation survives
        // disconnects by design and keeps billing, so a true Stop also cancels server-side.
        let cancel = cancelOnServer
        Task { await cancel(idsToCancel) }
    }

    /// Cancels generations on the server by client generation id. Replaced in tests.
    lazy var cancelOnServer: ([String]) async -> Void = { [weak self] ids in
        _ = await self?.auth?.ask { token in
            for id in ids { await StreamRecoveryService.cancelGeneration(token: token, id: id) }
        }
    }

    // MARK: - Fork

    /// Fork at [messageId]: the backend copies every message up to it into a new
    /// conversation; history nests it under its parent, and we open it.
    func forkFromMessage(_ messageId: String) async {
        let id = conversationId
        guard !id.isEmpty, let answer = await auth?.ask({
            try await ConversationHistoryService.forkConversation(token: $0, conversationId: id, messageId: messageId)
        }) else { return }
        do {
            let fork = try answer.get()
            history?.didFork(fork)
            toasts?.showToast(L("conversation.conversationHistory.forkedToast"))
            await loadConversation(fork.conversationId)
        } catch {
            toasts?.showToast(error.changeFailure(L("conversation.conversationHistory.forkFailed")))
        }
    }

    // MARK: - Load / reset

    /// Opens a conversation at one of its replies: the view scrolls to it once it has loaded.
    func openConversation(_ id: String, revealing messageId: String?) async {
        await loadConversation(id, revealing: messageId)
    }

    /// The turn holding the reply with this id, if it is on screen.
    func blockId(holding messageId: String) -> String? {
        blocks.first { $0.responseMessages.contains { $0.messageId == messageId } }?.conversationBlockId
    }

    /// Opens a chat with its newest turns. `anew` drops the older ones already loaded.
    func loadConversation(_ id: String, revealing messageId: String? = nil, anew: Bool = false) async {
        revealMessageId = messageId
        guard let auth else { return }
        let request = UUID()
        openRequest = request
        // Another chat's replies stay attached until it is on screen: the person may come back first.
        if id == conversationId, !streamTasks.isEmpty {
            // already on screen and streaming live
            await loadBackToCitedReply()
            return
        }
        resetAskSession()
        do {
            let token = try await token(auth) { openRequest == request }
            let data = try await fetchPage(token, id, nil)
            guard openRequest == request else { return }
            // A message sent in this chat meanwhile isn't in the answer.
            if id == conversationId, !streamTasks.isEmpty {
                await loadBackToCitedReply()
                return
            }
            show(data, anew: anew)
            // Nothing of a build conversation shows here, so the chat's instruction pick stays.
            if data.opensInMacApp { return }
            ai?.selectedInstructionId = data.instructionId
            if data.role == .owner, !token.isEmpty { markRead(data.conversationId, token: token) }
            reattachRuns(data, token: token)
            awaitStart(data, auth: auth)
            await loadBackToCitedReply()
        } catch let error as APIError where error.status == 403 {
            guard openRequest == request else { return }
            toasts?.showToast(L("toasts.conversation.noAccess"))
            clearChat()
        } catch is CancellationError {
            return
        } catch {
            guard openRequest == request else { return }
            Self.capture(error, where: "loadConversation")
            guard id != conversationId else { return }
            clearChat()
            openFailure = OpenFailure(conversationId: id, revealMessageId: messageId, reason: Self.reason(error))
        }
    }

    /// "Try again" on a chat that couldn't be opened.
    func retryOpen() async {
        guard let openFailure else { return }
        await loadConversation(openFailure.conversationId, revealing: openFailure.revealMessageId)
    }

    /// What to tell the person about a failed load: the server's own message, or that the phone is
    /// offline. Nil for anything else, whose text isn't written for them.
    static func reason(_ error: Error) -> String? {
        if error is TokenUnavailable { return L("conversation.openFailure.noToken") }
        if let error = error as? APIError {
            let text = serverMessageText(error.body.flatMap(ServerMessage.init(body:)))
            return text.isEmpty ? nil : text
        }
        guard let code = (error as? URLError)?.code else { return nil }
        return code == .notConnectedToInternet || code == .dataNotAllowed ? L("connectivity.noInternet") : nil
    }

    /// A token request that failed in passing, its retries included. The person is still signed in.
    struct TokenUnavailable: Error {
        let underlying: Error
    }

    /// The token to read a chat with, empty for a guest. Someone signed in never reads as a guest
    /// for want of a token: their private chat would be refused, and their own shared one would
    /// come as its public link shows it. The end of the session is thrown at once.
    private func token(_ auth: AuthStore, while isWanted: () -> Bool) async throws -> String {
        guard auth.isAuth0Authenticated else { return "" }
        let start = ContinuousClock.now
        var delays = Self.olderRetryDelays[...]
        while true {
            do {
                return try await auth.getAccessTokenSilently()
            } catch Auth0Service.AuthError.loginRequired {
                throw Auth0Service.AuthError.loginRequired
            } catch {
                guard isWanted(), ContinuousClock.now - start < tokenRetryWindow, let delay = delays.popFirst() else {
                    throw TokenUnavailable(underlying: error)
                }
                try await retrySleep(delay)
                guard isWanted() else { throw CancellationError() }
            }
        }
    }

    private static func capture(_ error: Error, where place: String) {
        AppObservability.capture((error as? TokenUnavailable)?.underlying ?? error, context: ["where": place])
    }

    private func show(_ data: GetConversationResult, anew: Bool) {
        // Loading the open chat again keeps the older turns that lead up to the page, and with them
        // the reader's place.
        let kept = data.conversationId == conversationId && !anew ? turnsLeading(to: data.blocks) : []
        if data.conversationId != conversationId {
            detachStreams()
            wasCursorRefused = false
            openedChat = UUID()
        }
        startLoad()
        openFailure = nil
        conversationId = data.conversationId
        blocks = data.blocks.isEmpty ? [Self.defaultBlock()] : kept + data.blocks
        if kept.isEmpty { older = data.older }
        conversationRole = data.role
        conversationTitle = data.title
        opensInMacApp = data.opensInMacApp
    }

    private func turnsLeading(to page: [ConversationBlock]) -> [ConversationBlock] {
        guard let first = page.first?.turnId, let index = blocks.firstIndex(where: { $0.turnId == first }) else { return [] }
        return Array(blocks[..<index])
    }

    /// What was asked for the chat until now no longer counts.
    private func startLoad() {
        openLoad = UUID()
        olderTask?.cancel()
        olderTask = nil
        olderState = .idle
        olderRefusal = nil
        endSeek()
        outline = nil
        outlineState = .idle
    }

    /// Durable runs still generating the latest reply: reattach to each so the responses continue
    /// live. A multi-vendor turn has one run per vendor.
    private func reattachRuns(_ data: GetConversationResult, token: String, in shownBlockId: String? = nil) {
        guard let lastBlock = data.blocks.last else { return }
        let blockId = shownBlockId ?? lastBlock.conversationBlockId
        if !data.pendingRuns.isEmpty {
            for run in data.pendingRuns {
                reattach(blockId: blockId, messageId: run.messageId, runId: run.runId, synthetic: false, token: token, conversationId: data.conversationId)
            }
        } else if let runId = data.pendingRunId {
            // Legacy single-run proxy without placeholders: synthesize a card to
            // receive the stream (no server record, so the usage fetch is skipped).
            let existing = lastBlock.responseMessages.last
            let targetId = existing?.messageId ?? "reattach-\(runId)"
            if existing == nil {
                let prior = data.blocks.reversed().flatMap(\.responseMessages).first
                let placeholder = Message(aiVendor: prior?.aiVendor ?? .openai, text: "", messageId: targetId, isLoading: true, model: prior?.model)
                updateBlock(blockId) { $0.isLoading = true; $0.responseMessages.append(placeholder) }
            }
            reattach(blockId: blockId, messageId: targetId, runId: runId, synthetic: existing == nil, token: token, conversationId: data.conversationId)
        }
    }

    /// How long after it was sent a message without a reply may have one on the way that the server doesn't list yet.
    static let replyStartsWithin: TimeInterval = 30
    /// How long the chat waits before each look for it.
    static let lookAgainDelay: TimeInterval = 2
    private static let awaitedPrefix = "awaited-"

    /// The server lists a reply only once its run has started. A chat opened before that gets a card
    /// that waits for it. Stop waits too: only then is there a run to cancel.
    private func awaitStart(_ data: GetConversationResult, auth: AuthStore) {
        guard data.pendingRuns.isEmpty, data.pendingRunId == nil,
              let last = data.blocks.last, last.responseMessages.isEmpty, let turnId = last.turnId, let sentAt = last.sentAt else { return }
        let left = Self.replyStartsWithin - max(0, Date().timeIntervalSince(sentAt))
        guard left > 0 else { return }
        let blockId = last.conversationBlockId
        let before = data.blocks.reversed().lazy.compactMap(\.responseMessages.last).first
        let vendor = before?.aiVendor ?? ai?.config.first?.aiVendor ?? .openai
        let cardId = Self.awaitedPrefix + turnId
        let key = "\(blockId)-\(vendor.rawValue)"
        let session = streamSession
        let signIn = auth.session
        updateBlock(blockId) {
            $0.isLoading = true
            $0.responseMessages = [Message(aiVendor: vendor, text: "", messageId: cardId, previousMessageId: turnId, isLoading: true, model: before?.model)]
        }
        generationIds[key] = cardId
        stopRequested.remove(key)
        streamTasks[key] = Task<Void, Error> { [weak self] in
            var found: (data: GetConversationResult, turn: ConversationBlock, token: String)?
            for _ in 0..<Int((left / Self.lookAgainDelay).rounded(.up)) {
                guard let self else { return }
                do { try await self.retrySleep(.seconds(Self.lookAgainDelay)) } catch { break }
                let isWanted = { auth.session == signIn && (self.streamSession == session || self.stopRequested.contains(key)) }
                guard isWanted() else { break }
                guard let token = try? await self.token(auth, while: isWanted),
                      let data = try? await self.fetchPage(token, data.conversationId, nil),
                      let turn = data.blocks.first(where: { $0.turnId == turnId }), !turn.responseMessages.isEmpty else { continue }
                found = (data, turn, token)
                break
            }
            guard let self, self.generationIds[key] == cardId else { return }
            let isStopped = self.stopRequested.contains(key)
            self.generationIds.removeValue(forKey: key)
            self.stopRequested.remove(key)
            if isStopped, auth.session == signIn, let found {
                await self.cancelOnServer(found.turn.responseMessages.filter(\.isLoading).map(\.messageId))
            }
            guard self.streamSession == session else { return }
            self.streamTasks.removeValue(forKey: key)
            self.updateBlock(blockId) { block in
                block.responseMessages = found?.turn.responseMessages ?? []
                if isStopped {
                    for index in block.responseMessages.indices where block.responseMessages[index].isLoading {
                        Self.markStopped(&block.responseMessages[index])
                        block.responseMessages[index].isLoading = false
                    }
                }
                block.isLoading = block.responseMessages.contains { $0.isLoading }
            }
            if let found, !isStopped, found.data.blocks.last?.turnId == turnId {
                self.reattachRuns(found.data, token: found.token, in: blockId)
            }
        }
    }

    // MARK: - Older turns

    /// Brings in the page before the oldest loaded turn, and changes nothing else of the chat. One
    /// request at a time: a second caller waits for the first one's answer. After a failure only
    /// `retrying` asks again.
    @discardableResult
    func loadOlderTurns(retrying: Bool = false) async -> Bool {
        guard retrying || olderState != .failed else { return false }
        if retrying { wasCursorRefused = false }
        return await loadOlder { _ in true }
    }

    /// Loads back to the turn the Outline names. The id of its block, or nil when it couldn't be
    /// reached or the person no longer waits for it (`stopSeeking`).
    func loadBack(toTurn turnId: String) async -> String? {
        await loadBack { $0.turnId == turnId }
        return blocks.first { $0.turnId == turnId }?.conversationBlockId
    }

    /// The person no longer waits for the turn being loaded back to: it doesn't move the view when
    /// it comes.
    func stopSeeking() {
        guard isSeeking else { return }
        endSeek()
        revealMessageId = nil
    }

    private func endSeek() {
        seek = nil
        if isSeeking { isSeeking = false }
    }

    /// A cited reply on an older page: its page is loaded, then the view shows it. One that can't be
    /// reached is let go, so it never moves the view later.
    private func loadBackToCitedReply() async {
        guard let messageId = revealMessageId, blockId(holding: messageId) == nil else { return }
        await loadBack { $0.responseMessages.contains { $0.messageId == messageId } }
        guard revealMessageId == messageId, blockId(holding: messageId) == nil else { return }
        revealMessageId = nil
        if olderState == .failed { toasts?.showToast(olderRefusal ?? L("conversation.olderTurns.failed")) }
    }

    private func loadBack(until isWanted: @escaping (ConversationBlock) -> Bool) async {
        let id = UUID()
        let load = openLoad
        seek = id
        isSeeking = true
        defer { if seek == id { endSeek() } }
        // A page already on its way ends just before the next one to ask for.
        _ = await olderTask?.value
        guard seek == id, openLoad == load, !blocks.contains(where: isWanted) else { return }
        await loadOlder { [weak self] page in self?.seek != id || page.contains(where: isWanted) }
    }

    @discardableResult
    private func loadOlder(until isEnough: @escaping ([ConversationBlock]) -> Bool) async -> Bool {
        if let olderTask { return await olderTask.value }
        guard let older, let auth else { return false }
        let load = openLoad
        olderState = .loading
        olderRefusal = nil
        let task = Task { [weak self] in
            await self?.bringOlderTurns(before: older, load: load, auth: auth, until: isEnough) ?? false
        }
        olderTask = task
        return await task.value
    }

    /// The pages before `start`, put in together: the page lays out once however many it takes.
    private func bringOlderTurns(before start: OlderTurns, load: UUID, auth: AuthStore, until isEnough: ([ConversationBlock]) -> Bool) async -> Bool {
        let id = conversationId
        var turns: [ConversationBlock] = []
        var rest: OlderTurns? = start
        var failure: Error?
        while let next = rest, failure == nil {
            do {
                let page = try await olderPage(of: id, cursor: next.cursor, load: load, auth: auth)
                guard openLoad == load else { return false }
                // A page that leads back to itself would be asked for forever.
                if page.older?.cursor == next.cursor { throw APIError(status: -1, message: "Older page doesn't advance") }
                turns = page.blocks + turns
                rest = page.older
                if isEnough(page.blocks) { break }
            } catch {
                failure = error
            }
        }
        guard openLoad == load else { return false }
        olderTask = nil
        let loaded = Set(blocks.compactMap(\.turnId))
        let added = turns.filter { $0.turnId.map { !loaded.contains($0) } ?? true }
        if !added.isEmpty {
            // Here and not as each turn is laid out: a change of the store reaches every loaded turn.
            let shown = Dictionary(added.map { ($0.conversationBlockId, $0.vendors) }, uniquingKeysWith: { first, _ in first })
            vendorSelectionByBlock.merge(shown) { picked, _ in picked }
            blocks.insert(contentsOf: added, at: 0)
        }
        older = rest
        if !turns.isEmpty { wasCursorRefused = false }
        olderState = failure == nil ? .idle : .failed
        if let failure { await olderPageFailed(failure, of: id, load: load) }
        return failure == nil
    }

    private func olderPage(of id: String, cursor: String, load: UUID, auth: AuthStore) async throws -> GetConversationResult {
        var delays = Self.olderRetryDelays[...]
        while true {
            let token = try await token(auth) { openLoad == load }
            do {
                return try await fetchPage(token, id, cursor)
            } catch {
                guard openLoad == load, Self.isPassing(error), let delay = delays.popFirst() else { throw error }
                try await retrySleep(delay)
                guard openLoad == load else { throw CancellationError() }
            }
        }
    }

    /// A failure that asking again soon can get past: a busy server or a lost connection.
    static func isPassing(_ error: Error) -> Bool {
        if let error = error as? APIError { return APIClient.retryOnStatuses.contains(error.status) }
        return error is URLError
    }

    private func olderPageFailed(_ error: Error, of id: String, load: UUID) async {
        switch (error as? APIError)?.status {
        case 403:
            toasts?.showToast(L("toasts.conversation.noAccess"))
            clearChat()
        case 400 where !wasCursorRefused && streamTasks.isEmpty:
            wasCursorRefused = true
            olderState = .loading
            // Its own task: loading the chat cancels the one this runs in.
            await Task { [weak self] in
                await self?.loadConversation(id, revealing: self?.revealMessageId, anew: true)
            }.value
            if openLoad == load { olderState = .failed }
        case 413:
            olderRefusal = Self.reason(error)
        default:
            Self.capture(error, where: "loadOlderTurns")
        }
    }

    /// The list of every turn, for the Outline of a chat that isn't loaded whole.
    func loadOutline() async {
        guard older != nil, outline == nil, outlineState != .loading, let auth else { return }
        let load = openLoad
        outlineState = .loading
        do {
            let token = try await token(auth) { openLoad == load }
            let turns = try await fetchOutline(token, conversationId)
            guard openLoad == load else { return }
            // Made plain once: the sheet is drawn again with every word that streams in under it.
            outline = (turns ?? []).map { turn in
                var turn = turn
                turn.preview = ChatOutline.plainPrompt(turn.preview)
                return turn
            }
            outlineState = .idle
        } catch {
            guard openLoad == load else { return }
            outlineState = .failed
            Self.capture(error, where: "loadOutline")
        }
    }

    /// Reattach one response to its durable run: reset text, stream the replay in, then
    /// fetch usage. A dropped stream picks up where it stopped; a run already over has saved
    /// its reply, which is fetched once. Stop and leaving the chat work as on a live reply.
    private func reattach(blockId: String, messageId: String, runId: String, synthetic: Bool, token: String, conversationId: String) {
        let ids: Set<String> = [messageId]
        let vendor = blocks.first { $0.conversationBlockId == blockId }?
            .responseMessages.first { $0.messageId == messageId }?.aiVendor
        let key = "\(blockId)-\(vendor?.rawValue ?? messageId)"
        let session = streamSession
        let signIn = auth?.session
        let cursor = ReplyCursor(runId: runId)
        updateMessage(blockId: blockId, matching: ids) { $0.isLoading = true; $0.text = "" }
        let replyText = StreamedReplyText { [weak self] text in
            self?.updateMessage(blockId: blockId, matching: ids) { $0.text = text }
        }
        streamingTexts[messageId] = replyText.streaming
        var gotContent = false
        let callbacks = StreamCallbacks(
            onDelta: { chunk in
                replyText.append(chunk)
                gotContent = true
            },
            onContentReset: {
                replyText.text = ""
                replyText.flush(everywhere: true)
            },
            onStopReason: { [weak self] reason in self?.updateMessage(blockId: blockId, matching: ids) { $0.stopReason = reason } },
            onActivity: { [weak self] event in
                gotContent = true
                self?.updateMessage(blockId: blockId, matching: ids) { $0.activity.append(event) }
            },
            onWebSources: { [weak self] sources in self?.updateMessage(blockId: blockId, matching: ids) { $0.webSources = sources } },
            onGeneratedAttachments: { [weak self] refs in
                self?.updateMessage(blockId: blockId, matching: ids) { $0.generatedAttachments = ($0.generatedAttachments ?? []) + refs }
            },
            onAwaitingInput: { [weak self] payload in
                var input = payload
                input.runId = runId
                self?.awaitingInputs[messageId] = input
            },
            onRun: { [weak self] _, elapsedMs in
                guard let elapsedMs else { return }
                self?.updateMessage(blockId: blockId, matching: ids) { $0.runClock = RunClock(at: elapsedMs, receivedAt: Date()) }
            },
            onSeq: { cursor.lastSeq = $0 }
        )
        let task = Task<Void, Error> { [weak self] in
            guard let self else { return }
            let background = BackgroundTime("reply")
            defer {
                background.end()
                // Until the look for its saved copy is over too: Stop and leaving the chat end that as well.
                if self.generationIds[key] == messageId {
                    self.streamTasks.removeValue(forKey: key)
                    self.generationIds.removeValue(forKey: key)
                    self.headersReceived.remove(key)
                }
            }
            var runFailure: String?
            var isNotSaved = false
            var stopped = false
            do {
                try await self.follow(cursor, conversationId: conversationId, callbacks: callbacks)
            } catch is CancellationError {
                stopped = true
            } catch {
                AppObservability.capture(error, context: ["where": "replyRecoveryFailed"])
                runFailure = (error as? StreamGenerationError)?.message ?? L("errors.ai.generateTextStreamFailed")
                isNotSaved = (error as? StreamGenerationError)?.isNotSaved == true
            }
            // The run's stream is over: nothing is waiting on the person any more.
            self.awaitingInputs.removeValue(forKey: messageId)
            // A chat no longer on screen isn't written into. Stop froze the card already;
            // it only has to stop loading.
            let onScreen = self.streamSession == session
            if onScreen { replyText.flush(everywhere: true) }
            self.streamingTexts.removeValue(forKey: messageId)
            guard onScreen else { return }
            if let runFailure {
                self.updateMessage(blockId: blockId, matching: ids) { $0.error = runFailure }
            }
            // What the server has under the id of a reply that isn't saved is the one before.
            if !synthetic, !stopped, !isNotSaved {
                // A run already over saved its reply before it left the pending set. One that
                // ended with nothing streamed saves it just after its stream closes.
                var saved: Message?
                if runFailure == nil, !cursor.active || !gotContent {
                    let look = SavedReplyLook(conversationId: conversationId, messageId: messageId)
                    saved = try? await self.recoverPersistedResponse(token: token, look, maxAttempts: cursor.active ? 3 : 0, startsNow: !cursor.active)
                    guard self.streamSession == session else { return }
                }
                if let saved {
                    self.updateMessage(blockId: blockId, matching: ids) {
                        $0.text = saved.text
                        $0.activity = Self.savedActivity(saved, over: $0.activity)
                        $0.webSources = saved.webSources ?? $0.webSources
                        $0.generatedAttachments = saved.generatedAttachments ?? $0.generatedAttachments
                        $0.stopReason = saved.stopReason ?? $0.stopReason
                        $0.error = saved.error ?? $0.error
                    }
                } else if cursor.isLost {
                    self.updateMessage(blockId: blockId, matching: ids) { $0.error = L("errors.ai.generateTextStreamFailed") }
                }
                let metrics = await AIUsageService.getAIUsageActivity(token: token, conversationId: conversationId, messageId: messageId)
                guard self.streamSession == session else { return }
                if let metrics { self.updateMessage(blockId: blockId, matching: ids) { self.apply(metrics, to: &$0) } }
            }
            self.updateBlock(blockId) { block in
                for index in block.responseMessages.indices where block.responseMessages[index].messageId == messageId {
                    block.responseMessages[index].isLoading = false
                }
                block.isLoading = block.responseMessages.contains { $0.isLoading }
            }
            self.replyEnded(conversationId: conversationId, in: signIn)
        }
        // Stop cancels the run by its reply id; the server answered long ago.
        generationIds[key] = messageId
        stopRequested.remove(key)
        headersReceived.insert(key)
        streamTasks[key] = task
    }

    /// Follows a reply's durable run from the last event this client applied until the run
    /// ends, reconnecting whenever the stream drops. Waits while the app is away or offline,
    /// and gives up after five failed attempts in the foreground. Leaves `cursor.active` false
    /// when the run is already over, so its reply is saved. The end of the session ends it like
    /// a stop: the chat has left the screen by then.
    private func follow(_ cursor: ReplyCursor, conversationId: String, callbacks: StreamCallbacks) async throws {
        guard let runId = cursor.runId, let auth else { return }
        var failures = 0
        while true {
            await ReconnectGate.shared.waitUntilOpen()
            try Task.checkCancellation()
            do {
                let token = try await token(auth) { !Task.isCancelled }
                cursor.active = try await reattachRun(token, runId, conversationId, cursor.lastSeq, callbacks)
                return
            } catch let error as URLError where error.code == .cancelled {
                throw CancellationError()
            } catch is CancellationError {
                throw CancellationError()
            } catch Auth0Service.AuthError.loginRequired {
                throw CancellationError()
            } catch let error as StreamGenerationError {
                guard error.isNotSaved, error.seq == nil else { throw error }
                // It sends nothing of a run that is over, so what streamed isn't all of the reply.
                cursor.active = false
                cursor.isLost = true
                return
            } catch let error as APIError where (400..<500).contains(error.status) {
                throw error
            } catch {
                if ReconnectGate.shared.isOpen { failures += 1 }
                if failures >= 5 { throw ReplyRecoveryFailed(underlying: (error as? TokenUnavailable)?.underlying ?? error) }
                try await Task.sleep(nanoseconds: UInt64(1 << min(failures, 3)) * 1_000_000_000)
            }
        }
    }

    /// A reply ended. One in the chat on screen has been read; any other leaves its chat unread,
    /// which the history lists show on their next refresh.
    private func replyEnded(conversationId replyConversationId: String, in signIn: Int?) {
        guard replyConversationId == conversationId, let auth else { return }
        Task { _ = await auth.ask(in: signIn) { markRead(replyConversationId, token: $0) } }
    }

    /// The owner has read the conversation: its dot goes now, and the server is told.
    private func markRead(_ id: String, token: String) {
        history?.markRead(id: id)
        let tell = markReadOnServer
        Task { await tell(token, id) }
    }

    /// Delivers the person's answer (a decision, or a typed reply) to the durable run generating
    /// [messageId]; the run resumes from its checkpoint and the still-open stream delivers what
    /// follows. False when it wasn't delivered: the request stays open to try again.
    @discardableResult
    func submitRunAnswer(messageId: String, answer: [String: String]) async -> Bool {
        guard let pending = awaitingInputs[messageId], let runId = pending.runId else { return false }
        var failure = L("conversation.approval.notSent")
        var isTaken = false
        let id = conversationId
        guard let sent = await auth?.ask({ try await sendRunAnswer($0, runId, id, answer) }) else { return false }
        do {
            isTaken = try sent.get()
        } catch {
            failure = error.changeFailure(failure)
        }
        guard isTaken else {
            toasts?.showToast(failure)
            return false
        }
        // Clear only the request answered: the stream may already carry the next one.
        if awaitingInputs[messageId]?.requestId == pending.requestId {
            awaitingInputs.removeValue(forKey: messageId)
        }
        return true
    }

    /// A turn answered by more than one model names the model each request is for.
    func turnHasSeveralReplies(_ messageId: String) -> Bool {
        blocks.first { $0.responseMessages.contains { $0.messageId == messageId } }.map { $0.responseMessages.count > 1 } ?? false
    }

    /// Stops the run generating [messageId].
    func stopRun(messageId: String) {
        guard let block = blocks.first(where: { $0.responseMessages.contains { $0.messageId == messageId } }),
              let message = block.responseMessages.first(where: { $0.messageId == messageId }) else { return }
        stopGenerating(blockId: block.conversationBlockId, vendor: message.aiVendor)
        // Stop ends the wait: the composer comes back at once.
        awaitingInputs.removeValue(forKey: messageId)
    }

    /// The requests paused runs wait on, in the order their replies appear: the composer shows
    /// the first.
    var waitingRequests: [(messageId: String, request: AwaitingInput, vendor: AIVendor)] {
        blocks.flatMap { block in
            block.responseMessages.compactMap { message in
                awaitingInputs[message.messageId].map { (message.messageId, $0, message.aiVendor) }
            }
        }
    }

    /// Leaving the conversation stops this client listening, never the replies: they keep
    /// generating on the server, and only Stop cancels them. A request still waiting for its
    /// headers stays open until they arrive, so the server has taken the turn.
    private func detachStreams() {
        streamSession = UUID()
        for (key, task) in streamTasks where headersReceived.contains(key) { task.cancel() }
        streamTasks = [:]
    }

    func resetConversation() {
        if let customerId = auth?.customerId {
            CacheStore.shared.removeAll(withPrefix: StorageSuffix.customerKey(customerId, StorageSuffix.promptEditorContentPrefix))
        }
        clearChat()
    }

    /// Takes the chat off the screen; drafts written in it stay saved.
    private func clearChat() {
        detachStreams()
        openRequest = UUID()
        openedChat = UUID()
        startLoad()
        older = nil
        openFailure = nil
        revealMessageId = nil
        conversationId = ""
        blocks = [Self.defaultBlock()]
        selectedResponseByBlock = [:]
        vendorSelectionByBlock = [:]
        conversationTitle = nil
        conversationRole = .owner
        opensInMacApp = false
        editorPrompt = ""
        awaitingInputs = [:]
        shownReplies = [:]
        pendingProjectId = nil
        resetAskSession()
    }

    /// A fresh conversation that will be created inside [projectId] on its first message.
    func startConversationInProject(_ projectId: String) {
        resetConversation()
        pendingProjectId = projectId
    }

    /// The name of the project a new chat will start in (opened from a project's plus), until its
    /// first message creates the conversation.
    func pendingProjectName(in projects: [Project]) -> String? {
        guard conversationId.isEmpty, let id = pendingProjectId else { return nil }
        return projects.first { $0.projectId == id }?.name
    }

    // MARK: - Generation

    private struct GenerationPrep {
        var aiConfigs: [AIConfig]
        var selectedResponseId: String
        var prompt: String
        var block: ConversationBlock
    }

    private func validateAndPrepare(_ id: String, overridePrompt: String?, selectedMessageId: String?) -> GenerationPrep? {
        guard let auth, let ai, let block = blocks.first(where: { $0.conversationBlockId == id }) else { return nil }
        guard auth.isAuthenticated else {
            toasts?.showToast(L("toasts.auth.loginFirst"))
            return nil
        }
        let aiConfigs = ai.selectedConfigs
        guard !aiConfigs.isEmpty else {
            toasts?.showToast(L("toasts.ai.selectVendorAndModel"))
            return nil
        }

        // Parent response: the selection on this block (follow-up), else the previous
        // block's selection, else its first response.
        var parentResponseId = ""
        if let index = blocks.firstIndex(where: { $0.conversationBlockId == id }), index > 0 {
            let previous = blocks[index - 1]
            if let current = getSelectedResponse(for: id) {
                parentResponseId = current
            } else if let selected = getSelectedResponse(for: previous.conversationBlockId) {
                parentResponseId = selected
            } else if let first = previous.responseMessages.first {
                parentResponseId = first.messageId
            }
        }

        return GenerationPrep(
            aiConfigs: aiConfigs,
            selectedResponseId: selectedMessageId ?? parentResponseId,
            prompt: overridePrompt ?? block.prompt,
            block: block
        )
    }

    func generateResponsesStream(
        blockId id: String,
        overridePrompt: String? = nil,
        selectedMessageId: String? = nil,
        vendorToRegenerate: AIVendor? = nil,
        attachments: [AttachmentRef]? = nil
    ) async {
        guard let auth, let prep0 = validateAndPrepare(id, overridePrompt: overridePrompt, selectedMessageId: selectedMessageId) else { return }
        var prep = prep0

        // Regeneration resends the turn's original attachments as part of the input.
        let attachmentsToUse = attachments ?? prep.block.attachments
        // Regenerate reuses the turn's user message.
        let regenerateMessageId = vendorToRegenerate != nil ? prep.block.turnId : nil
        var replaced: Set<String>?

        if let vendor = vendorToRegenerate {
            prep.aiConfigs = prep.aiConfigs.filter { $0.aiVendor == vendor }
            guard !prep.aiConfigs.isEmpty else {
                toasts?.showToast(L("toasts.ai.selectValidModelForVendor", ["vendor": vendor.rawValue]))
                return
            }
            // A stopped reply's request can stay open until its headers arrive;
            // regenerating it before then would race that stream.
            guard generationIds["\(id)-\(vendor.rawValue)"] == nil else { return }
            let shown = shownReplies["\(id)-\(vendor.rawValue)", default: []]
                .union(prep.block.responseMessages.filter { $0.aiVendor == vendor }.map(\.text))
            shownReplies["\(id)-\(vendor.rawValue)"] = shown
            replaced = shown
        }

        var turnGenerationIds: [String: String] = [:]
        for config in prep.aiConfigs {
            let key = "\(id)-\(config.aiVendor.rawValue)"
            let generationId = UUID().uuidString
            turnGenerationIds[key] = generationId
            generationIds[key] = generationId
            stopRequested.remove(key)
            headersReceived.remove(key)
        }

        let timestamp = Int(Date().timeIntervalSince1970 * 1000)
        var initialMessages: [Message] = []

        updateBlock(id) { block in
            if let vendor = vendorToRegenerate {
                var newMessage = Message(aiVendor: vendor, text: "", messageId: "resp-\(timestamp)-regen", isLoading: true, model: prep.aiConfigs.first?.model)
                // The turn keeps its name when this try fails too.
                newMessage.previousMessageId = regenerateMessageId
                if let existing = block.responseMessages.firstIndex(where: { $0.aiVendor == vendor }) {
                    block.responseMessages[existing] = newMessage
                } else {
                    block.responseMessages.append(newMessage)
                }
                initialMessages = [newMessage]
            } else {
                let newMessages = prep.aiConfigs.enumerated().map { index, config in
                    Message(aiVendor: config.aiVendor, text: "", messageId: "resp-\(timestamp)-\(index)", isLoading: true, model: config.model)
                }
                block.responseMessages = newMessages
                initialMessages = newMessages
                block.sentAt = Date(timeIntervalSince1970: TimeInterval(timestamp) / 1000)
            }
            block.isLoading = true
            block.prompt = prep.prompt
            block.attachments = attachmentsToUse
        }

        // A turn the user left belongs to a conversation no longer on screen, and a new chat's
        // first block reuses this block's id.
        let session = streamSession
        let signIn = auth.session
        func settle(_ transform: (inout ConversationBlock) -> Void) {
            if streamSession == session { updateBlock(id, transform) }
        }

        var repliedId: String?
        // How many models the message went to, and whether one of them said that the server has it.
        var asked = 0, isTaken = false
        do {
            let token = try await auth.getAccessTokenSilently()
            let instruction = latestInstruction()
            let instructionId = ai?.selectedInstructionId ?? ""
            let instructionVersion = instruction.map { String($0.version) } ?? ""

            func run(_ index: Int, explicitId: String?, onIdResolved: ((String) -> Void)?) async throws -> Bool {
                asked += 1
                return try await runStream(
                    session: session, token: token, config: prep.aiConfigs[index], blockId: id,
                    placeholderMessageId: initialMessages[index].messageId,
                    prompt: prep.prompt, selectedResponseId: prep.selectedResponseId,
                    instructionId: instructionId, instructionVersion: instructionVersion,
                    attachments: attachmentsToUse, regenerateMessageId: regenerateMessageId, replaced: replaced,
                    explicitConversationId: explicitId, turnResponseCount: prep.aiConfigs.count,
                    onIdResolved: {
                        isTaken = true
                        onIdResolved?($0)
                    }
                )
            }

            if !conversationId.isEmpty {
                // Existing conversation: all vendors stream in parallel.
                let currentId = conversationId
                repliedId = currentId
                try await withThrowingTaskGroup(of: Void.self) { group in
                    for index in prep.aiConfigs.indices {
                        group.addTask { _ = try await run(index, explicitId: currentId, onIdResolved: nil) }
                    }
                    try await group.waitForAll()
                }
            } else {
                // New conversation: try each vendor as the "starter" until one yields a
                // conversation id. A failed starter marks only its own message as errored
                // and the next vendor takes over, so the rest still run. Not when nobody knows
                // whether the server took its turn: another starter could open a second chat.
                enum Start { case opened(String), refused, unsure }
                var isUnsure = false
                var pending: [Task<Void, Error>] = []
                var starterIndex = 0
                var establishedId: String?

                while starterIndex < prep.aiConfigs.count, establishedId == nil {
                    let index = starterIndex
                    let starts = AsyncStream<Start> { continuation in
                        let task = Task {
                            defer { continuation.finish() }
                            let isLost = try await run(index, explicitId: nil) { continuation.yield(.opened($0)) }
                            continuation.yield(isLost ? .unsure : .refused)
                        }
                        pending.append(task)
                    }
                    for await start in starts {
                        if case .opened(let newId) = start { establishedId = newId }
                        if case .unsure = start { isUnsure = true }
                        break
                    }
                    if establishedId == nil {
                        if isUnsure { break }
                        // Stopped before the server answered: the stopped request may already
                        // have opened the conversation, so another starter would open a second one.
                        if stopRequested.contains("\(id)-\(prep.aiConfigs[index].aiVendor.rawValue)") { break }
                        // Nothing more is sent for a person who has signed out.
                        if auth.session != signIn { break }
                        starterIndex += 1
                    }
                }

                if establishedId == nil, starterIndex + 1 < prep.aiConfigs.count {
                    // Vendors that never launched: the turn was stopped, or may be in a chat already.
                    let unlaunched = Set(prep.aiConfigs[(starterIndex + 1)...].map(\.aiVendor.rawValue))
                    settle { block in
                        for index in block.responseMessages.indices
                        where block.responseMessages[index].isLoading && unlaunched.contains(block.responseMessages[index].aiVendor.rawValue) {
                            if isUnsure {
                                block.responseMessages[index].isLoading = false
                                block.responseMessages[index].error = L("errors.answerLost")
                            } else {
                                Self.markStopped(&block.responseMessages[index])
                            }
                        }
                    }
                }

                if let newId = establishedId {
                    repliedId = newId
                    let titlePrompt = prep.prompt
                    let titleVendors = prep.aiConfigs.map(\.aiVendor)
                    let instructionName = instruction?.name
                    let createTitle = createTitle
                    Task { [weak self] in
                        if case .success(let response)? = await auth.ask(in: signIn, {
                            try await createTitle($0, CreateConversationTitleRequest(conversationId: newId, prompt: titlePrompt, instructionName: instructionName))
                        }), let title = response.title {
                            if self?.streamSession == session { self?.conversationTitle = title }
                            self?.history?.didTitleConversation(id: newId, title: title, vendors: titleVendors, pendingProjectId: self?.pendingProjectId)
                        }
                    }

                    if starterIndex + 1 < prep.aiConfigs.count {
                        // Small delay to let the initial write settle on the backend.
                        try? await Task.sleep(nanoseconds: 200_000_000)
                        for index in (starterIndex + 1)..<prep.aiConfigs.count where auth.session == signIn {
                            pending.append(Task { _ = try await run(index, explicitId: newId, onIdResolved: nil) })
                        }
                    }
                }
                for task in pending { try await task.value }
            }

            settle { block in
                block.isLoading = false
                block.status = .resolved
                block.prompt = prep.prompt
            }
            if streamSession == session { selectedResponseByBlock[id] = "" }
        } catch is CancellationError {
            settle { block in
                block.isLoading = false
                block.status = .resolved
            }
        } catch Auth0Service.AuthError.loginRequired {
            settle { block in
                block.isLoading = false
                block.status = .draft
            }
            // The end of a session wipes the device, what the person wrote included. Somebody who signed out knows it.
            auth.endSession(signIn)
            if auth.hasExpired(signIn) {
                // Another model may take the message still, and one made again without its id may have been sent before.
                let became = regenerateMessageId != nil ? "sessionExpiredNotRegenerated"
                    : isTaken ? "sessionExpiredMessageSent"
                    : asked > 1 || vendorToRegenerate != nil ? "sessionExpiredMessageUnsure"
                    : "sessionExpiredMessageLost"
                toasts?.showToast(L("toasts.auth.\(became)"), duration: 8)
            }
        } catch {
            // Per-vendor failures are handled inside runStream; this only fires for errors
            // outside the streams (e.g. token fetch). Never wipe text that already streamed.
            let reason = error.localizedDescription
            settle { block in
                for index in block.responseMessages.indices where block.responseMessages[index].isLoading {
                    block.responseMessages[index].isLoading = false
                    block.responseMessages[index].error = reason
                }
                block.isLoading = false
                block.status = .resolved
            }
        }

        if let repliedId, auth.isAuthenticated, auth.session == signIn {
            history?.didReply(id: repliedId, vendors: prep.aiConfigs.map(\.aiVendor))
            replyEnded(conversationId: repliedId, in: signIn)
        }
        // A regenerate that already took a key over keeps it.
        for (key, generationId) in turnGenerationIds where generationIds[key] == nil || generationIds[key] == generationId {
            streamTasks.removeValue(forKey: key)
            generationIds.removeValue(forKey: key)
        }
    }

    /// A reply frozen by Stop: no longer loading, marked stopped. The activity panel
    /// reads its open steps as stopped from that alone.
    private static func markStopped(_ message: inout Message) {
        message.isLoading = false
        message.stopReason = StopReasonNote.cancelled
    }

    private func latestInstruction() -> InstructionResponse? {
        guard let id = ai?.selectedInstructionId else { return nil }
        return auth?.customerInstructions.filter { $0.id == id }.max { $0.version < $1.version }
    }

    private func apply(_ metrics: AIUsageMetrics, to message: inout Message) {
        message.inputTokens = metrics.inputTokens
        message.outputTokens = metrics.outputTokens
        message.totalTokens = metrics.totalTokens
        message.tokensReadFromCache = metrics.tokensReadFromCache ?? 0
        message.costUsd = metrics.costUsd
        message.usageByModel = metrics.usageByModel
    }

    /// Streams one vendor's reply into its message. Returns whether nobody knows if the server took the turn.
    private func runStream(
        session: UUID,
        token: String,
        config: AIConfig,
        blockId: String,
        placeholderMessageId: String,
        prompt: String,
        selectedResponseId: String,
        instructionId: String,
        instructionVersion: String,
        attachments: [AttachmentRef],
        regenerateMessageId: String?,
        replaced: Set<String>?,
        explicitConversationId: String?,
        turnResponseCount: Int? = nil,
        onIdResolved: ((String) -> Void)?
    ) async throws -> Bool {
        let key = "\(blockId)-\(config.aiVendor.rawValue)"
        let generationId = generationIds[key]
        let cursor = ReplyCursor()
        let background = BackgroundTime("reply")
        defer { background.end() }
        var currentMessageId = placeholderMessageId
        let idToUse = explicitConversationId ?? conversationId

        let request = GenerateTextStreamRequest(
            aiConfig: config,
            prompt: Prompt(instructionId: instructionId, instructionVersion: instructionVersion, prompt: prompt, attachments: attachments),
            selectedResponseId: selectedResponseId,
            conversationId: idToUse,
            client: ClientID.app,
            agentId: ai?.effectiveAgentId,
            // Starting fresh inside a project: the new conversation is born in it.
            projectId: idToUse.isEmpty ? pendingProjectId : nil,
            regenerateMessageId: regenerateMessageId,
            generationId: generationId,
            turnResponseCount: turnResponseCount
        )

        func update(_ transform: (inout Message) -> Void) {
            updateMessage(blockId: blockId, matching: [currentMessageId, placeholderMessageId], transform)
        }

        let replyText = StreamedReplyText { text in update { $0.text = text } }
        streamingTexts[placeholderMessageId] = replyText.streaming
        defer {
            streamingTexts.removeValue(forKey: placeholderMessageId)
            streamingTexts.removeValue(forKey: currentMessageId)
        }

        /// A new reply can say the same as the one before: when all of that has streamed, the saved copy is this one's.
        func newLook(in conversationId: String) -> SavedReplyLook {
            SavedReplyLook(
                conversationId: conversationId, messageId: currentMessageId,
                turnId: regenerateMessageId, replaced: replaced?.subtracting([replyText.text])
            )
        }

        /// Looks for the saved copy of this reply. Stop, leaving the chat and a sign-out end that as they end its stream.
        func lookForSaved(in conversationId: String, maxAttempts: Int, startsNow: Bool = false) async throws -> Message? {
            guard streamSession == session, !stopRequested.contains(key) else { throw CancellationError() }
            let look = newLook(in: conversationId)
            var saved: Message?
            let task = Task<Void, Error> {
                saved = try await recoverPersistedResponse(token: token, look, maxAttempts: maxAttempts, startsNow: startsNow)
            }
            streamTasks[key] = task
            try await task.value
            return saved
        }

        /// Finish THIS vendor's message only — on failure the streamed text is kept and
        /// the reason attached; other vendors' streams are untouched.
        func finish(error reason: String?, stopReason: String? = nil) {
            awaitingInputs.removeValue(forKey: currentMessageId)
            awaitingInputs.removeValue(forKey: placeholderMessageId)
            replyText.flush(everywhere: true)
            update {
                $0.isLoading = false
                if let reason { $0.error = reason }
                if let stopReason { $0.stopReason = stopReason }
            }
        }

        let callbacks = StreamCallbacks(
            onDelta: { chunk in replyText.append(chunk) },
            onContentReset: {
                // Streamed text was a tool-call preamble — it stays visible in the activity
                // log as the llm step's `reasoning`; clear and restart.
                replyText.text = ""
                replyText.flush(everywhere: true)
            },
            onStopReason: { reason in update { $0.stopReason = reason } },
            onActivity: { event in update { $0.activity.append(event) } },
            onWebSources: { sources in update { $0.webSources = sources } },
            onGeneratedAttachments: { refs in
                update { message in
                    // Multiple "ga" events per turn are possible — merge by id.
                    let existing = message.generatedAttachments ?? []
                    message.generatedAttachments = existing + refs.filter { ref in !existing.contains { $0.attachmentId == ref.attachmentId } }
                }
            },
            onAwaitingInput: { [weak self] payload in self?.awaitingInputs[currentMessageId] = payload },
            onRun: { runId, elapsedMs in
                cursor.runId = runId
                if let elapsedMs { update { $0.runClock = RunClock(at: elapsedMs, receivedAt: Date()) } }
            },
            onSeq: { cursor.lastSeq = $0 }
        )

        let send = streamTurn
        var stream: Task<Void, Error>?
        let task = Task { [weak self] in
            try await send(
                token,
                request,
                { metadata in
                    guard let self else { return }
                    let sanitizedId = metadata.conversationId?.split(separator: ",").first.map { $0.trimmingCharacters(in: .whitespaces) }
                    guard self.streamSession == session else {
                        // Left before the server answered: the turn is taken, so the turn's other
                        // vendors still start in its conversation, and this client is done.
                        if let sanitizedId, !sanitizedId.isEmpty { onIdResolved?(sanitizedId) }
                        stream?.cancel()
                        return
                    }
                    if let sanitizedId, !sanitizedId.isEmpty, sanitizedId != self.conversationId {
                        self.conversationId = sanitizedId
                    }
                    // The server may have applied the customer's default instruction to a
                    // request that sent none — reflect it so the header shows it.
                    if let applied = metadata.instructionId, !applied.isEmpty, applied != self.ai?.selectedInstructionId {
                        self.ai?.selectedInstructionId = applied
                        if let instruction = self.auth?.customerInstructions.first(where: { $0.id == applied }) {
                            self.ai?.systemPrompt = instruction.instruction
                        }
                    }
                    self.updateMessage(blockId: blockId, matching: [currentMessageId]) { message in
                        if let previous = metadata.messageId { message.previousMessageId = previous }
                        if let response = metadata.responseMessageId { message.messageId = response }
                    }
                    if let response = metadata.responseMessageId {
                        currentMessageId = response
                        self.streamingTexts[response] = replyText.streaming
                    }
                    if let sanitizedId, !sanitizedId.isEmpty { onIdResolved?(sanitizedId) }

                    self.headersReceived.insert(key)
                    // Stopped before the headers: the request stayed open only for the ids above.
                    if self.stopRequested.contains(key) { self.streamTasks[key]?.cancel() }
                },
                callbacks
            )
        }
        stream = task
        // The key of a new chat's first turn is every new chat's.
        if streamSession == session { streamTasks[key] = task }
        defer { if generationIds[key] == generationId { generationIds.removeValue(forKey: key) } }

        do {
            try await task.value
        } catch is CancellationError {
            // User stopped this vendor — keep whatever streamed, no error. The stop
            // reason keeps the card on screen even when nothing streamed yet.
            guard streamSession == session else { return false }
            finish(error: nil, stopReason: StopReasonNote.cancelled)
            return false
        } catch let error as URLError where error.code == .cancelled {
            guard streamSession == session else { return false }
            finish(error: nil, stopReason: StopReasonNote.cancelled)
            return false
        } catch Auth0Service.AuthError.loginRequired {
            throw Auth0Service.AuthError.loginRequired
        } catch where cursor.runId != nil && !(error is StreamGenerationError) {
            // The run keeps generating without this client (the app was suspended, the
            // network dropped): pick its stream up after the last event applied.
            guard streamSession == session else { return false }
            replyText.flush(everywhere: true)
            let targetConversation = explicitConversationId ?? conversationId
            let resume = Task<Void, Error> { [weak self] in
                try await self?.follow(cursor, conversationId: targetConversation, callbacks: callbacks)
            }
            streamTasks[key] = resume
            var saved: Message?
            do {
                try await resume.value
                if !cursor.active { saved = try await lookForSaved(in: targetConversation, maxAttempts: 3, startsNow: true) }
            } catch is CancellationError {
                guard streamSession == session else { return false }
                finish(error: nil, stopReason: StopReasonNote.cancelled)
                return false
            } catch {
                AppObservability.capture(error, context: ["where": "replyRecoveryFailed"])
                guard streamSession == session else { return false }
                finish(error: (error as? StreamGenerationError)?.message ?? L("errors.ai.generateTextStreamFailed"))
                return false
            }
            guard streamSession == session else { return false }
            if !cursor.active {
                guard let saved else {
                    // What streamed isn't all of it.
                    finish(error: L("errors.ai.generateTextStreamFailed"))
                    return false
                }
                replyText.text = saved.text
                update { message in
                    message.activity = Self.savedActivity(saved, over: message.activity)
                    message.webSources = saved.webSources ?? message.webSources
                    message.generatedAttachments = saved.generatedAttachments ?? message.generatedAttachments
                    message.stopReason = saved.stopReason ?? message.stopReason
                    message.error = saved.error
                }
            }
        } catch {
            guard streamSession == session else { return error.isAnswerLost }
            if stopRequested.contains(key) {
                finish(error: nil, stopReason: StopReasonNote.cancelled)
                return error.isAnswerLost
            }
            replyText.flush(everywhere: true)
            // No durable run to reattach to (the server fell back to a direct stream): it
            // still saves the reply, so poll for it once its response id is known.
            if currentMessageId != placeholderMessageId {
                let targetConversation = explicitConversationId ?? conversationId
                let attempts = Self.recoveryAttempts(after: error, streamedText: !replyText.text.isEmpty)
                let recovered: Message?
                do {
                    recovered = try await lookForSaved(in: targetConversation, maxAttempts: attempts)
                } catch {
                    guard streamSession == session else { return false }
                    finish(error: nil, stopReason: StopReasonNote.cancelled)
                    return false
                }
                guard streamSession == session else { return false }
                if let recovered {
                    replyText.text = recovered.text
                    update { message in
                        message.activity = Self.savedActivity(recovered, over: message.activity)
                        message.stopReason = recovered.stopReason ?? message.stopReason
                        message.webSources = recovered.webSources ?? message.webSources
                        message.generatedAttachments = recovered.generatedAttachments ?? message.generatedAttachments
                        message.inputTokens = recovered.inputTokens ?? message.inputTokens
                        message.outputTokens = recovered.outputTokens ?? message.outputTokens
                        message.totalTokens = recovered.totalTokens ?? message.totalTokens
                        message.costUsd = recovered.costUsd ?? message.costUsd
                        message.usageByModel = recovered.usageByModel ?? message.usageByModel
                    }
                    // A StreamGenerationError is the server saying generation failed: the
                    // text is whatever was salvaged, so still flag it. Anything else (a
                    // dropped connection while the run kept going) recovered a real answer,
                    // or one that failed later.
                    finish(error: (error as? StreamGenerationError)?.message ?? recovered.error)
                    return false
                }
            }
            let reason = (error as? StreamGenerationError)?.message ?? (error is StreamTruncatedError ? L("errors.ai.generateTextStreamFailed") : error.localizedDescription)
            finish(error: reason)
            return error.isAnswerLost
        }

        replyText.flush(everywhere: true)
        // The run's stream is over: nothing is waiting on the person any more, even when no
        // one answered (the run moved on without a reply).
        awaitingInputs.removeValue(forKey: currentMessageId)
        awaitingInputs.removeValue(forKey: placeholderMessageId)

        // Post-stream: fetch final token usage + cost (not embedded in the stream).
        let finalConversationId = explicitConversationId ?? conversationId
        if !currentMessageId.isEmpty, !finalConversationId.isEmpty,
           let metrics = await AIUsageService.getAIUsageActivity(token: token, conversationId: finalConversationId, messageId: currentMessageId) {
            update { apply(metrics, to: &$0) }
        }
        update { $0.isLoading = false }
        return false
    }

    /// The activity log to show once a reply's saved copy is in: the saved log is the whole
    /// turn, while the streamed one stops where the connection dropped. A reply saved without a
    /// log keeps what streamed.
    nonisolated static func savedActivity(_ saved: Message, over streamed: [ActivityEvent]) -> [ActivityEvent] {
        saved.activity.isEmpty ? streamed : saved.activity
    }

    /// A `StreamGenerationError` is the server's final word, so nothing more is coming: it saves
    /// a response only when text streamed, and one look is enough to pick up that copy's usage
    /// and sources. A reply that couldn't be saved has no such copy: what its id holds is the
    /// reply it was to replace. A cut stream may still be generating.
    nonisolated static func recoveryAttempts(after error: Error, streamedText: Bool) -> Int {
        guard let final = error as? StreamGenerationError else { return 36 }
        if final.isNotSaved { return 0 }
        return streamedText ? 1 : 0
    }

    /// Background recovery: the server keeps generating after a cut stream and persists
    /// the response under its deterministic id. Polls every 5s for up to 3 minutes. The task it
    /// runs in ends it.
    private func recoverPersistedResponse(token: String, _ look: SavedReplyLook, maxAttempts: Int, startsNow: Bool = false) async throws -> Message? {
        guard !look.conversationId.isEmpty else { return nil }
        var look = look
        for attempt in (startsNow ? 0 : 1)..<(maxAttempts + 1) where !look.isTooFarBack {
            if attempt > 0 { try await retrySleep(.seconds(5)) }
            let found = await fetchPersistedResponse(token: token, &look)
            try Task.checkCancellation()
            if let found { return found }
        }
        return nil
    }

    /// The saved copy of a reply, if it has text yet and isn't the one before. The latest turn is among the chat's newest.
    /// Another one's message is looked for part by part, back from where the last look ended.
    func fetchPersistedResponse(token: String, _ look: inout SavedReplyLook) async -> Message? {
        guard !look.conversationId.isEmpty else { return nil }
        for _ in 0..<Self.mostPartsOfALook {
            guard let page = try? await fetchPage(token, look.conversationId, look.cursor) else {
                look.cursor = nil
                return nil
            }
            if let saved = page.blocks.lazy.flatMap(\.responseMessages).first(where: { $0.messageId == look.messageId }) {
                return look.isWanted(saved) ? saved : nil
            }
            guard let turnId = look.turnId, !page.blocks.contains(where: { $0.turnId == turnId }),
                  let older = page.older, older.cursor != look.cursor else { return nil }
            look.cursor = older.cursor
        }
        look.isTooFarBack = true
        return nil
    }

    /// Some chats go back further than is worth waiting for.
    private static let mostPartsOfALook = 10
}
