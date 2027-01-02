import Foundation
import Testing
@testable import AI_Wrapper

/// The server of these tests, which one test at a time answers for.
final class StubServer: URLProtocol {
    enum Answer {
        case status(Int, String = "", headers: [String: String] = [:])
        case lost(URLError.Code)
    }

    nonisolated(unsafe) static var answer: (URLRequest) -> Answer = { _ in .status(404) }
    /// While set, calls wait for `release`: those of `heldMethod`, or all of them.
    nonisolated(unsafe) static var isHolding = false
    nonisolated(unsafe) static var heldMethod: String?
    nonisolated(unsafe) private static var requests: [String] = []
    nonisolated(unsafe) private static var held: [StubServer] = []
    private static let lock = NSLock()

    /// Every call so far: its method and the end of its path.
    static var asked: [String] { lock.withLock { requests } }
    static func asked(_ call: String) -> Int { asked.filter { $0.hasSuffix(call) }.count }

    static func start(_ answer: @escaping (URLRequest) -> Answer) {
        lock.withLock { requests = []; held = [] }
        isHolding = false
        heldMethod = nil
        Self.answer = answer
    }

    /// Answers only the held calls that `isMeant` picks, by their method and path. The next ones still wait.
    static func release(_ isMeant: (String) -> Bool) {
        let meant = lock.withLock {
            defer { held.removeAll { isMeant($0.call) } }
            return held.filter { isMeant($0.call) }
        }
        meant.forEach { $0.respond() }
    }

    private var call: String { "\(request.httpMethod ?? "GET") \(request.url?.path ?? "")" }

    static func release() {
        isHolding = false
        let waiting = lock.withLock { defer { held = [] }; return held }
        waiting.forEach { $0.respond() }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        Self.lock.withLock { Self.requests.append(call) }
        if Self.isHolding, Self.heldMethod.map({ $0 == request.httpMethod }) ?? true { Self.lock.withLock { Self.held.append(self) } } else { respond() }
    }

    private func respond() {
        switch Self.answer(request) {
        case .lost(let code):
            client?.urlProtocol(self, didFailWithError: URLError(code))
        case .status(let status, let body, let headers):
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
}

let lostText = "Something went wrong. This may have been done, so check before you try again."
private let busyBody = #"{"code":"SERVER_BUSY","error":"The server is busy. Try again shortly."}"#
private let tries = APIClient.defaultRetries + 1

/// Runs `body` with every request answered by `answer`, and the network there or not, one entry for each time it is asked.
@MainActor
func onServer<T>(
    _ answer: @escaping (URLRequest) -> StubServer.Answer, online: [Bool] = [true], calls: ChangeCalls? = nil,
    wait: @escaping @MainActor (TimeInterval) async -> Void = { _ in }, _ body: () async throws -> T
) async rethrows -> T {
    StubServer.start(answer)
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StubServer.self]
    var online = online
    let transport = APIClient.Transport(session: URLSession(configuration: configuration), wait: wait, isOnline: {
        online.count > 1 ? online.removeFirst() : online[0]
    }, changes: ChangeOrder(calls: calls, author: APIClient.transport.changes.author))
    return try await APIClient.$transport.withValue(transport) { try await body() }
}

/// Until so many changes of the server that is asked wait for an older one.
@MainActor
func changesWait(_ count: Int = 1, sourceLocation: SourceLocation = #_sourceLocation) async {
    await settle(sourceLocation: sourceLocation) { APIClient.transport.changes.calls.waiting.count == count }
}

/// A server that knows nothing. Unlike `StubServer`, any number of tests can use it at a time.
private final class EmptyServer: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocolDidFinishLoading(self)
    }
}

@MainActor
func onEmptyServer<T>(_ body: () async throws -> T) async rethrows -> T {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [EmptyServer.self]
    let transport = APIClient.Transport(
        session: URLSession(configuration: configuration), wait: { _ in }, isOnline: { true }, changes: ChangeOrder(author: APIClient.transport.changes.author)
    )
    return try await APIClient.$transport.withValue(transport) { try await body() }
}

@MainActor
func failure(_ call: () async throws -> Void) async -> Error? {
    do { try await call(); return nil } catch { return error }
}

@Suite("A call that failed", .serialized)
@MainActor
struct RepeatedChangesTests {
    private static let url = AppConfig.backendBaseURL.appendingPathComponent("api/v1/things")

    private func call(_ method: HttpMethod, retries: Int = APIClient.defaultRetries) async -> Error? {
        await failure { _ = try await APIClient.request(Self.url, method: method, token: "t", retries: retries) }
    }

    // MARK: The rule

    struct Failed: CustomTestStringConvertible {
        let status: Int
        var body = ""
        /// What the person reads when it was a change.
        let says: String
        var isRepeated = false
        var testDescription: String { "\(status) \(body)" }
    }

    /// A 500 can come from any point of the work, whatever its code. A gateway's 502, 503 or 504 has no code, and its
    /// server may still be at work.
    static let answers = [
        Failed(status: 500, says: lostText),
        Failed(status: 500, body: #"{"code":"MEMORY_ADD_FAILED","error":"Failed to add the memory"}"#, says: lostText),
        Failed(status: 502, says: lostText),
        Failed(status: 503, says: lostText),
        Failed(status: 504, body: "<html>504 Gateway Time-out</html>", says: lostText),
        Failed(status: 503, body: busyBody, says: "The server is busy. Try again shortly.", isRepeated: true),
        Failed(status: 429, body: #"{"code":"RATE_LIMITED","error":"Too many requests"}"#, says: "Too many requests. Try again shortly.", isRepeated: true),
        Failed(status: 429, body: #"{"error":"Slow down"}"#, says: "Slow down"),
        Failed(status: 503, body: #"{"code":"OUT_OF_THE_ORDINARY","error":"Keys can't be sealed now"}"#, says: "Keys can't be sealed now"),
        Failed(status: 409, body: #"{"error":"Taken"}"#, says: "Taken"),
        Failed(status: 404, says: "Request failed: 404"),
    ]

    @Test(arguments: answers, [HttpMethod.post, .put, .patch, .delete])
    func aChangeIsSentAgainOnlyWhenTheServerDidNothingOfIt(answer: Failed, method: HttpMethod) async {
        await onServer({ _ in .status(answer.status, answer.body) }) {
            let error = await call(method)
            #expect(StubServer.asked.count == (answer.isRepeated ? tries : 1))
            #expect((error as? APIError)?.message == answer.says)
            #expect((error as? APIError)?.status == answer.status)
        }
    }

    /// An index that isn't there, or a search that failed at its vendor: seconds later it is the same.
    @Test func aSearchThatIsntAvailableIsAskedForOnceAndSignsNobodyOut() async {
        await onServer({ _ in .status(502, #"{"code":"SEARCH_UNAVAILABLE","error":"Search is unavailable"}"#) }) {
            let error = await failure { _ = try await SearchService.search(token: "t", query: "plants", types: ["conversation"]) } as? APIError
            #expect(StubServer.asked.count == 1)
            #expect(error?.message == "Search didn't work this time. Try again.")
            #expect(error?.isAuthError == false)
        }
    }

    /// The picker says so beside what it filters by itself, and the next query starts afresh.
    @Test func aPartSearchThatFailedIsNotNoMatch() async {
        let unavailable = StubServer.Answer.status(502, #"{"code":"SEARCH_UNAVAILABLE","error":"Search is unavailable"}"#)
        let search = PartPickerSearch()
        // One group's search is enough to not know.
        await onServer({ $0.url?.query?.contains("library") == true ? unavailable : .status(200, #"{"parts":[]}"#) }) {
            search.ask("plants") { "t" }
            await search.task?.value
            #expect(search.hasFailed && search.found == nil)
        }
        await onServer({ _ in .status(200, #"{"parts":[]}"#) }) {
            search.ask("trees") { "t" }
            #expect(!search.hasFailed)
            await search.task?.value
            #expect(!search.hasFailed && search.found == [.mine: [], .shared: [], .library: []])
            search.ask("trees again") { throw TestSession.offline }
            await search.task?.value
            #expect(search.hasFailed)
            search.ask("") { "t" }
            #expect(!search.hasFailed && search.found == nil)
        }
    }

    @Test(arguments: [429, 500, 502, 503, 504]) func aReadIsSentAgain(status: Int) async {
        await onServer({ _ in .status(status) }) {
            let error = await call(.get)
            #expect(StubServer.asked.count == tries)
            #expect((error as? APIError)?.message == "Request failed: \(status)")
        }
    }

    @Test(arguments: [URLError.Code.networkConnectionLost, .timedOut, .notConnectedToInternet])
    func aChangeWithNoAnswerIsNotSentAgain(code: URLError.Code) async {
        await onServer({ _ in .lost(code) }) {
            #expect((await call(.post) as? APIError)?.message == lostText)
            #expect(StubServer.asked.count == 1)
            #expect((await call(.delete, retries: 0) as? APIError)?.message == lostText, "nor told as a failure by a caller that wants no repeat")
        }
    }

    @Test func aReadWithNoAnswerIsSentAgain() async {
        await onServer({ _ in .lost(.networkConnectionLost) }) {
            #expect((await call(.get) as? URLError)?.code == .networkConnectionLost)
            #expect(StubServer.asked.count == tries)
        }
    }

    /// With no network before and after the call it never left.
    @Test func aChangeThatNeverLeftIsSentAgain() async {
        await onServer({ _ in StubServer.asked.count < 3 ? .lost(.notConnectedToInternet) : .status(200) }, online: [false, false, false, false, true]) {
            #expect(await call(.post) == nil)
            #expect(StubServer.asked.count == 3)
        }
        await onServer({ _ in .lost(.notConnectedToInternet) }, online: [false]) {
            #expect((await call(.post) as? URLError)?.code == .notConnectedToInternet, "and is no change that may have been done")
            #expect(StubServer.asked.count == tries)
        }
    }

    @Test(arguments: [[true, false], [false, true]]) func aNetworkThatWasThereMayHaveCarriedIt(online: [Bool]) async {
        await onServer({ _ in .lost(.networkConnectionLost) }, online: online) {
            #expect((await call(.post) as? APIError)?.message == lostText)
            #expect(StubServer.asked.count == 1)
        }
    }

    @Test func aChangeThatWasCancelledIsNoLostOne() async {
        await onServer({ _ in .lost(.cancelled) }) {
            #expect(await call(.post) is CancellationError)
            #expect(StubServer.asked.count == 1)
        }
    }

    // MARK: The list

    /// Every call that names an entry of the list. A new one belongs here only if a second run on the server leaves
    /// what the first did.
    private static let named = [
        "OnboardUserService.onboardCustomer": "signIn",
        "ConversationService.shareConversation": "share",
        "ConversationHistoryService.pinConversation": "pin",
        "ConversationHistoryService.unpinConversation": "pin",
        "ConversationHistoryService.markConversationRead": "readMark",
        "ConversationHistoryService.renameProject": "projectName",
        "ConversationHistoryService.assignProject": "chatProject",
        "ConversationHistoryService.unassignProject": "chatProject",
        "AgentsService.checkDraft": "check",
        "InstructionService.shareInstruction": "share",
        "PartService.share": "share",
        "VersioningService.saveDraft": "draftSave",
        "AttachmentService.upload": "fileUpload",
        "SaveAIConfigService.savePreferences": "setting",
        "StoreConfigService.storeVendorApiKey": "providerKey",
        "StoreConfigService.storeVectorDBConfig": "providerKey",
        "StoreConfigService.storeVendorConfig": "providerKey",
        "UserService.updateDiscoverability": "setting",
        "StreamRecoveryService.cancelGeneration": "stopReply",
        "ModerationService.block": "block",
        "ModerationService.unblock": "block",
        "ToolsService.storeCredentials": "providerKey",
        "ToolsService.deleteCredentials": "providerKey",
        "ConnectorsService.previewSpec": "check",
        "ConnectorsService.discoverMcp": "check",
        "EmbeddingService.storeKey": "providerKey",
        "EmbeddingService.deleteKey": "providerKey",
        "RequestAgentsService.putMapping": "setting",
        "RequestAgentsService.deleteMapping": "setting",
        "OnboardingService.completeOnboarding": "setting",
        "OnboardingService.acceptAiDataConsent": "setting",
        "DevicesClient.live": "macRevoked",
    ]

    /// Those that a newer change of the same thing takes the place of, and the ones that undo them.
    private static let namingWhatTheyChange: Set = [
        "ConversationService.shareConversation", "ConversationService.unshareConversation",
        "InstructionService.shareInstruction", "InstructionService.unshareInstruction",
        "PartService.share", "PartService.unshare",
        "ModerationService.block", "ModerationService.blockOwner", "ModerationService.unblock",
        "StoreConfigService.storeVendorApiKey", "StoreConfigService.storeVectorDBConfig", "StoreConfigService.storeVendorConfig",
        "ToolsService.storeCredentials", "ToolsService.deleteCredentials", "ConnectorsService.storeKey",
        "EmbeddingService.storeKey", "EmbeddingService.deleteKey",
    ]

    @Test func theCallsThatMayBeSentAgainAreThese() throws {
        let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("AI Wrapper")
        let type = try Regex(#"(?:enum|struct|class) (\w+)[^\n]*\{$"#)
        let member = try Regex(#"static (?:func|let) (\w+)"#)
        let entry = try Regex(#"safeToRepeat: \.(\w+)"#), change = try Regex(#"(?:change: |Change|\?\? )\.of[A-Z]"#)
        var found: [String: String] = [:], naming: Set<String> = []
        for case let file as URL in try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil)) where file.pathExtension == "swift" {
            var owner = "", name = ""
            for line in try String(contentsOf: file, encoding: .utf8).split(separator: "\n") {
                if !line.hasPrefix(" "), let match = try type.firstMatch(in: String(line)) { owner = String(match.output[1].substring ?? "") }
                if line.hasPrefix("    static"), let match = try member.firstMatch(in: String(line)) { name = String(match.output[1].substring ?? "") }
                if let match = try entry.firstMatch(in: String(line)) { found["\(owner).\(name)"] = String(match.output[1].substring ?? "") }
                if try change.firstMatch(in: String(line)) != nil { naming.insert("\(owner).\(name)") }
            }
        }
        #expect(found == Self.named)
        #expect(naming == Self.namingWhatTheyChange)
        #expect(Set(found.filter { ["share", "block", "providerKey"].contains($0.value) }.keys).isSubset(of: naming), "an older one would undo a newer one")
    }

    /// Only the last try's answer is a refusal, and an earlier one may have been done.
    @Test func aRefusalAfterATryWithoutAnAnswerIsNoWordOnTheChange() async {
        let refused = StubServer.Answer.status(403, #"{"code":"BLOCKED","error":"No"}"#)
        for (first, isUnknown) in [(StubServer.Answer.status(502), true), (.lost(.networkConnectionLost), true), (.status(503, busyBody), false)] {
            await onServer({ _ in StubServer.asked.count == 1 ? first : refused }) {
                let error = await failure { try await ConversationHistoryService.pinConversation(token: "t", conversationId: "c") }
                #expect(StubServer.asked.count == 2)
                #expect(error?.mayBeDone == isUnknown)
                #expect(error?.isRefusal == !isUnknown)
            }
        }
    }

    @Test func aChangeOnTheListIsSentAgainAndFailsInPlainWords() async {
        await onServer({ _ in .status(500) }) {
            let error = await failure { try await ConversationHistoryService.pinConversation(token: "t", conversationId: "c") }
            #expect(StubServer.asked.count == tries)
            #expect((error as? APIError)?.message == "Request failed: 500")
        }
    }

    /// Blocking by an item: once it is done the item is out of reach, and a second try would be refused.
    @Test func blockingTheOwnerOfAnItemIsNotSentAgain() async {
        await onServer({ _ in .status(500) }) {
            _ = await failure { try await ModerationService.blockOwner(token: "t", item: .conversation("c")) }
            #expect(StubServer.asked.count == 1)
        }
    }

    // MARK: What the person sees

    private func signedIn() -> (PagedChat, HistoryStore) {
        let chat = PagedChat(["a": 60])
        chat.signIn()
        let history = HistoryStore()
        history.configure(auth: chat.auth, toasts: chat.toasts)
        return (chat, history)
    }

    @Test func aProjectIsMadeOnceAndThePersonHearsThatItMayExist() async {
        let (chat, history) = signedIn()
        await onServer({ _ in .status(502) }) {
            #expect(await history.createProject(name: "Mine") == false)
            #expect(StubServer.asked.count == 1)
            #expect(chat.toasts.toasts.map(\.message) == [lostText])
        }
    }

    @Test func aProjectThatWasRefusedStillSaysSo() async {
        let (chat, history) = signedIn()
        await onServer({ _ in .status(400, #"{"error":"No"}"#) }) {
            #expect(await history.createProject(name: "Mine") == false)
            #expect(chat.toasts.toasts.map(\.message) == [L("conversation.conversationHistory.createProjectFailed")])
        }
    }

    private static let limit = (body: #"{"code":"CONVERSATION_FORK_LIMIT","params":{"minutes":"12"},"error":"Later"}"#, text: "You've copied a lot of long chats in a short time. Try again in 12 minutes.")

    @Test func aRefusedForkSaysWhy() async {
        let (chat, _) = signedIn()
        await chat.store.loadConversation("a")
        await onServer({ _ in .status(409, Self.limit.body) }) {
            await chat.store.forkFromMessage("a-r60")
            #expect(chat.toasts.toasts.map(\.message) == [Self.limit.text])
        }
    }

    @Test func aRefusedChangeOfTheListOfChatsSaysWhy() async {
        let (chat, history) = signedIn()
        let item = ConversationSummary(conversationId: "c"), project = Project(projectId: "p", name: "Mine")
        await onServer({ _ in .status(409, Self.limit.body) }) {
            await history.pin(item)
            await history.unpin(item)
            await history.move(item, to: project)
            await history.removeFromProject(item)
            #expect(await history.renameProject(project, to: "Other") == false)
            #expect(await history.createProject(name: "Mine") == false)
        }
        #expect(chat.toasts.toasts.map(\.message) == Array(repeating: Self.limit.text, count: 6))
    }

    /// The reason is the app's own wording: what the answer says beside its code may hold the key.
    @Test func aRefusedKeySaysWhyButNothingElseOfTheAnswer() async {
        let body = #"{"code":"KEY_STORE_UNAVAILABLE","error":"sk-1","detail":"sk-1"}"#
        await onServer({ _ in .status(503, body) }) {
            let errors = [
                await failure { try await StoreConfigService.storeVendorConfig(token: "t", request: .init(aiVendor: "CLAUDE", model: "m", priority: 1)) },
                await failure { _ = try await EmbeddingService.deleteKey(token: "t", vendor: "HUGGINGFACE") },
            ]
            #expect(errors.map { $0?.localizedDescription } == Array(repeating: "Keys can't be read right now. Try again shortly.", count: 2))
        }
    }

    @Test(arguments: [
        (400, #"{"error":"No"}"#, "own", "own"),
        (400, "", "own", "own"),
        (409, #"{"code":"NEW_ONE","error":"Too many of them."}"#, "Too many of them.", "own"),
        (404, #"{"code":"NEW_ONE"}"#, "own", "own"),
        (400, #"{"code":"INVALID_REQUEST_BODY","error":"Invalid request body"}"#, "own", "own"),
        (403, #"{"code":"CONVERSATION_PIN_FORBIDDEN","params":{"customerId":"1","conversationId":"2"},"error":"Customer 1 cannot"}"#, "own", "own"),
        (403, #"{"code":"NEW_ONE","params":{"id":"1"},"error":"1 cannot"}"#, "own", "own"),
        (403, #"{"code":"NEW_ONE","params":{"ids":"1, 2"},"error":"1, 2 cannot"}"#, "own", "own"),
        (403, #"{"code":"NEW_ONE","params":{"factIds":"1, 2"},"error":"1, 2 cannot"}"#, "own", "own"),
        (400, #"{"code":"NEW_ONE","params":{"valid":"no","kids":"2"},"error":"Not valid."}"#, "Not valid.", "own"),
        (401, #"{"code":"RATE_LIMITED","error":"Later"}"#, "own", "own"),
        (500, #"{"code":"MEMORY_DELETE_FAILED","error":"Failed"}"#, "own", "own"),
        (429, #"{"code":"RATE_LIMITED","error":"Later"}"#, "Too many requests. Try again shortly.", "Too many requests. Try again shortly."),
        (400, #"{"code":"PROJECT_NAME_TOO_LONG","params":{"max":"80"},"error":"Long","detail":"x"}"#, "Project name must be at most 80 characters: x", "own"),
        (400, #"{"code":"KEY_MODEL_BLANK","error":"Blank","detail":"x"}"#, "Model must not be blank: x", "Model must not be blank"),
    ]) func aRefusalIsToldInTheServersWordsOnlyWhenTheyAreForAPerson(status: Int, body: String, change: String, key: String) {
        let error = APIClient.failure(status: status, body: Data(body.utf8))
        #expect(error.changeFailure("own") == change)
        #expect(error.keyFailure("own") == key)
    }

    @Test func aChatIsForkedOnceAndThePersonHearsThatItMayExist() async {
        let (chat, _) = signedIn()
        await chat.store.loadConversation("a")
        await onServer({ _ in .lost(.networkConnectionLost) }) {
            await chat.store.forkFromMessage("a-r60")
            #expect(StubServer.asked.count == 1)
            #expect(chat.toasts.toasts.map(\.message) == [lostText])
        }
    }

    @Test func aDeveloperKeyIsMadeOnce() async {
        await onServer({ _ in .status(503) }) {
            let error = await failure { _ = try await DeveloperApiKeysService.createKey(token: "t", name: "Mine") }
            #expect(StubServer.asked.count == 1)
            #expect(error?.localizedDescription == lostText)
        }
    }

    @Test func anAnswerToARunWithNoAnswerMayHaveArrived() async {
        let (chat, _) = signedIn()
        await chat.store.loadConversation("a")
        chat.store.awaitingInputs["a-r60"] = AwaitingInput(frame: ["type": "approval", "request_id": "q", "run_id": "run"])
        await onServer({ _ in .status(504) }) {
            #expect(await chat.store.submitRunAnswer(messageId: "a-r60", answer: ["decision": "approve"]) == false)
            #expect(StubServer.asked.count == 1)
        }
        #expect(chat.toasts.toasts.map(\.message) == [lostText])
        #expect(chat.store.awaitingInputs["a-r60"] != nil)
    }

    /// The lists ask again, so that the person can check.
    @Test func whatTheAppShowsIsAskedForAgain() async {
        var told = 0
        let observer = NotificationCenter.default.addObserver(forName: .changeUnconfirmed, object: nil, queue: nil) { _ in told += 1 }
        defer { NotificationCenter.default.removeObserver(observer) }
        await onServer({ _ in .status(409) }) { _ = await call(.post) }
        await onServer({ _ in .status(500) }) { _ = await call(.get) }
        #expect(told == 0)
        await onServer({ _ in .status(500) }) { _ = await call(.post) }
        await settle { told == 1 }
        #expect(told == 1)
    }

    @Test func theOpenedProjectsAreAskedForAgainToo() async {
        let (chat, history) = signedIn()
        await onServer({ _ in .status(404) }) {
            await history.load()
            history.ensureProjectLoaded("opened-project")
            await settle { StubServer.asked("/projects/conversations") == 1 }
            await history.reload()
            #expect(StubServer.asked("/projects/conversations") == 2)
            #expect(chat.auth.isAuthenticated)
        }
    }

    /// A dropped connection is nobody's fault; a server's failure is.
    @Test func onlyAServersFailureIsReported() {
        #expect(NetworkLoss.matches(APIClient.answerLost()))
        #expect(!NetworkLoss.matches(APIClient.answerLost(status: 500)))
    }

    // MARK: A message

    private func turn(in conversationId: String, generationId: String? = nil, testRun: Bool? = nil) -> GenerateTextStreamRequest {
        GenerateTextStreamRequest(
            aiConfig: AIConfig(aiVendor: .openai, model: "m"), prompt: Prompt(instructionId: "", instructionVersion: "", prompt: "Hi", attachments: []),
            selectedResponseId: "", conversationId: conversationId, client: "test", generationId: generationId, testRun: testRun
        )
    }

    private func send(_ request: GenerateTextStreamRequest) async -> Error? {
        await failure { try await GenerateTextStreamService.generateTextStream(token: "t", request: request, callbacks: StreamCallbacks(onDelta: { _ in })) }
    }

    @Test(arguments: [StubServer.Answer.lost(.networkConnectionLost), .lost(.timedOut), .status(500), .status(504)])
    fileprivate func aMessageWithNoAnswerMayHaveArrived(answer: StubServer.Answer) async {
        await onServer({ _ in answer }) {
            #expect(await send(turn(in: "a"))?.localizedDescription == lostText)
            #expect(StubServer.asked.count == 1)
        }
    }

    /// The server answers a repeat under the same id with the reply of the first.
    @Test(arguments: [StubServer.Answer.lost(.networkConnectionLost), .status(500), .status(503, busyBody)])
    fileprivate func aMessageWithAnIdIsSentAgain(answer: StubServer.Answer) async {
        await onServer({ _ in
            StubServer.asked("/generate-text-stream") < 3 ? answer : .status(200, "{\"t\":\"done\",\"status\":\"ok\"}\n")
        }) {
            #expect(await send(turn(in: "", generationId: "g")) == nil)
            #expect(StubServer.asked.count == 3)
        }
        await onServer({ _ in answer }) {
            #expect(await send(turn(in: "", generationId: "g"))?.localizedDescription == lostText)
            #expect(StubServer.asked.count == 4)
        }
    }

    @Test func aMessageThatNeverLeftDidNotArrive() async {
        await onServer({ _ in .lost(.notConnectedToInternet) }, online: [false]) {
            #expect((await send(turn(in: "a")) as? URLError)?.code == .notConnectedToInternet)
        }
    }

    /// Also a code that only a later server knows.
    @Test func aRefusedMessageSaysWhatTheServerSays() async {
        await onServer({ _ in .status(409, #"{"code":"A_CODE_OF_A_LATER_SERVER","error":"This message can't take another reply."}"#) }) {
            #expect(await send(turn(in: "a"))?.localizedDescription == "This message can't take another reply.")
        }
        await onServer({ _ in .status(400) }) {
            #expect(await send(turn(in: "a"))?.localizedDescription == L("errors.ai.generateTextStreamFailed"))
        }
    }

    /// The server opens a chat before it finds that it has no room for the reply.
    @Test func aBusyServerMayHaveOpenedTheChat() async {
        await onServer({ _ in .status(503, busyBody) }) {
            #expect(await send(turn(in: ""))?.localizedDescription == lostText)
            #expect(await send(turn(in: "a"))?.localizedDescription == "The server is busy. Try again shortly.")
            #expect(await send(turn(in: "", testRun: true))?.localizedDescription == "The server is busy. Try again shortly.")
        }
    }

    // MARK: A new chat with several models

    /// Two models, on a store that sends for real.
    private func newChat() -> PagedChat {
        let chat = PagedChat([:])
        chat.signIn()
        chat.ai.config.append(AIConfig(aiVendor: .claude, model: "m"))
        chat.store.streamTurn = ConversationStore().streamTurn
        chat.store.createTitle = { _, _ in throw CancellationError() }
        return chat
    }

    private func start(_ chat: PagedChat) async {
        chat.store.ensureTrailingDraft()
        await chat.store.generateResponsesStream(blockId: chat.store.blocks[0].conversationBlockId, overridePrompt: "Hi")
    }

    @Test(arguments: [StubServer.Answer.lost(.networkConnectionLost), .status(500), .status(502), .status(503, busyBody)])
    fileprivate func noOtherModelOpensASecondChat(answer: StubServer.Answer) async {
        let chat = newChat()
        await onServer({ _ in answer }) {
            await start(chat)
            // All of them the first model's, under one id.
            #expect(StubServer.asked("/generate-text-stream") == 4)
            let replies = chat.store.blocks[0].responseMessages
            #expect(replies.map(\.error) == [lostText, lostText])
            #expect(replies.allSatisfy { !$0.isLoading && $0.stopReason == nil })
            #expect(!chat.store.blocks[0].isLoading)
        }
    }

    @Test(arguments: [StubServer.Answer.status(400, #"{"error":"No such model"}"#), .status(429, #"{"code":"RATE_LIMITED","error":"Too many"}"#)])
    fileprivate func theNextModelOpensTheChatThatTheFirstWasRefused(answer: StubServer.Answer) async {
        let chat = newChat()
        await onServer({ request in
            guard request.url!.path.hasSuffix("/generate-text-stream") else { return .status(404) }
            guard StubServer.asked("/generate-text-stream") > 1 else { return answer }
            return .status(200, "{\"t\":\"c\",\"v\":\"Hello\"}\n{\"t\":\"done\",\"status\":\"ok\"}\n",
                           headers: ["X-Conversation-Id": "new", "X-Message-Id": "p", "X-Response-Message-Id": "r"])
        }) {
            await start(chat)
            #expect(StubServer.asked("/generate-text-stream") == 2)
            let replies = chat.store.blocks[0].responseMessages
            #expect(replies.map { $0.error == nil } == [false, true])
            #expect(replies.last?.text == "Hello")
            #expect(chat.store.conversationId == "new")
        }
    }

    // MARK: A reply still being written

    /// Opens a chat whose last reply is still being written; `before` runs once the chat has loaded.
    private func follow(_ chat: PagedChat, before: @escaping () -> Void = {}) async -> [String] {
        var tokens: [String] = []
        chat.store.fetchPage = { [server = chat.server] token, id, cursor in
            var page = try await server.page(id, cursor, token: token)
            page.pendingRuns = [PendingRunRef(messageId: "a-r60", runId: "run")]
            before()
            return page
        }
        chat.store.reattachRun = { token, _, _, _, callbacks in
            tokens.append(token)
            callbacks.onDelta("The rest")
            return true
        }
        await onServer({ _ in .status(404) }) {
            await chat.store.loadConversation("a")
            await settle { chat.store.streamTasks.isEmpty }
        }
        return tokens
    }

    @Test func aReplyIsFollowedWithATokenOrNotAtAll() async {
        let (chat, _) = signedIn()
        let tokens = await follow(chat) { chat.session.failures = [TestSession.offline, APIError(status: 503, message: "busy")] }
        #expect(tokens == ["token"])
        #expect(chat.waits == Array(ConversationStore.olderRetryDelays.prefix(2)))
        #expect(chat.store.blocks.last?.responseMessages.last?.text == "The rest")
        #expect(chat.store.blocks.last?.responseMessages.last?.error == nil)
    }

    @Test func aReplyIsNotFollowedOnceTheSessionHasEnded() async {
        let (chat, _) = signedIn()
        chat.auth.wipeDevice = {}
        let tokens = await follow(chat) { chat.session.failures = [APIError(status: 403, message: "revoked")] }
        #expect(tokens.isEmpty)
        #expect(!chat.auth.isAuth0Authenticated)
        #expect(chat.store.conversationId.isEmpty)
    }

    @Test func aGuestFollowsAReplyWithoutASession() async {
        let chat = PagedChat(["a": 60])
        chat.auth.customerId = nil
        var wipes = 0
        chat.auth.wipeDevice = { wipes += 1 }
        chat.auth.onLogout = { [store = chat.store] in store.resetConversation() }
        #expect(await follow(chat) == [""])
        #expect(wipes == 0)
        #expect(chat.store.conversationId == "a")
    }

    // MARK: Two sessions

    /// The sign-in of an account that the server names late.
    @Test func whatTheServerSaysOfTheLastAccountIsNotTheNextOnes() async {
        let chat = PagedChat([:])
        chat.auth.wipeDevice = {}
        chat.signIn(as: "first")
        chat.session.set("e30.\(Data(#"{"sub":"s","email":"e"}"#.utf8).base64EncodedString()).x", for: "id_token")
        await onServer({ request in
            request.url!.path.hasSuffix("/onboard") ? .status(200, #"{"customerId":"first","customerName":"First"}"#) : .status(404)
        }) {
            StubServer.isHolding = true
            let late = Task { await chat.auth.onboard() }
            await settle { StubServer.asked("/onboard") == 1 }
            #expect(StubServer.asked("/onboard") == 1)
            chat.auth.logout()
            #expect(!chat.auth.isOnboarding)
            chat.signIn(as: "second")
            chat.auth.isOnboarding = true
            StubServer.release()
            await late.value
            #expect(chat.auth.customerId == "second")
            #expect(chat.auth.customerName == nil)
            #expect(chat.auth.isOnboarding, "the next one's is still going")
        }
    }

    @Test func whatOnePersonAgreedToIsNotTheNextOnesAgreement() async {
        let chat = PagedChat([:])
        chat.auth.wipeDevice = {}
        chat.signIn(as: "first")
        await onServer({ _ in .status(200, #"{"aiDataConsentAt":"2099-01-01T00:00:00Z"}"#) }) {
            StubServer.isHolding = true
            let late = Task { try await chat.auth.acceptAiDataConsent() }
            await settle { !StubServer.asked.isEmpty }
            chat.auth.logout()
            chat.signIn(as: "second")
            chat.auth.aiDataConsentRequired = true
            StubServer.release()
            _ = await late.result
            #expect(chat.auth.aiDataConsentRequired)
            #expect(chat.auth.aiDataConsentAt == nil)
        }
    }
}
