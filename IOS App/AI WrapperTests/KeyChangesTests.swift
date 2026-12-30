import Combine
import SwiftUI
import Testing
@testable import AI_Wrapper

/// Takes every change of a key, lists the stored ones, and has the names a connector reads its key by.
private nonisolated final class KeyServer: @unchecked Sendable {
    private let lock = NSLock()
    private var bodies: [Data] = []
    private let publicKey: String
    /// Its answers to some of the changes, the first one being 1.
    private let answers: [Int: StubServer.Answer]
    private let takesKnownSavedAt: Bool
    /// The list of them as it signs somebody in. Nil when it couldn't read it.
    private let vectorDbs: String?

    init(publicKey: String, answers: [Int: StubServer.Answer] = [:], takesKnownSavedAt: Bool = false, vectorDbs: String? = KeyServer.vectorDbs) {
        self.publicKey = publicKey
        self.answers = answers
        self.vectorDbs = vectorDbs
        self.takesKnownSavedAt = takesKnownSavedAt
    }

    /// What the changes sent, one entry each.
    var sent: [Data] { lock.withLock { bodies } }

    func answer(_ request: URLRequest) -> StubServer.Answer {
        let path = request.url?.lastPathComponent
        if path == "onboard" { return .status(200, #"{"aiVendorAPIKeyStatusList":\#(Self.providers),"vectorDBConfigStatusList":\#(vectorDbs ?? "null")}"#) }
        guard request.httpMethod == "GET" else {
            let number = lock.withLock { bodies.append(request.sentBody); return bodies.count }
            return answers[number] ?? .status(200, Self.isSaved)
        }
        switch path {
        case "sealing-key":
            let takes = takesKnownSavedAt ? #","takesKnownSavedAt":true"# : ""
            return .status(200, #"{"keyId":"k","algorithm":"RSAES_OAEP_SHA_256","publicKey":"\#(publicKey)"\#(takes)}"#)
        case "tools": return .status(200, Self.tools)
        case "tool-credentials": return .status(200, #"{"toolCredentialStatuses":[{"toolType":"TOOL","connected":true,"savedAt":"of TOOL"}]}"#)
        case "embedding-keys":
            return .status(200, #"{"statuses":[{"vendor":"HUGGINGFACE","isAPIKeyValid":true,"status":"API key is valid","savedAt":"of HUGGINGFACE"}]}"#)
        default: return .status(404)
        }
    }

    /// The less common ones are in it only with a key.
    private static let providers = #"[{"aiVendor":"CLAUDE","status":"API key is valid","savedAt":"of CLAUDE"},{"aiVendor":"OPENAI","status":"API Key is not set"}]"#
    static let vectorDbs = #"[{"vendor":"Zilliz","status":"PRESENT","savedAt":"of Zilliz"}]"#

    private static let isSaved = #"{"apiKeyStatus":{"aiVendor":"CLAUDE","updateSuccessful":true,"savedAt":"new"},"#
        + #""keyStatus":{"vendor":"HUGGINGFACE","isAPIKeyValid":true,"status":"","updateSuccessful":true,"savedAt":"new"},"#
        + #""configStatus":{"vendor":"Zilliz","updateSuccessful":true,"savedAt":"new"},"#
        + #""toolCredentialStatus":{"toolType":"TOOL","connected":true,"savedAt":"new"},"deleted":1}"#

    static let spec = "https://api.example.com/spec"
    /// Two calls of the connector read its key by names of their own, and one of another connector by a third.
    private static let tools: String = {
        func tool(_ name: String, _ ref: String, _ request: String) -> String {
            #"{"name":"\#(name)","description":"","parameters":"","request":"\#(request)","credentialRef":"TOOL","responseTransform":"","status":"active","originRef":"\#(ref)"}"#
        }
        return "{\"tools\":[\(tool("a", spec, "{{credential.one}}")),\(tool("b", spec, "{{credential.two}} {{credential.one}}")),\(tool("c", "other", "{{credential.three}}"))]}"
    }()
}

/// A change of a key, or of what is set beside it, by the call that makes it.
enum KeyChange: String, CaseIterable, CustomTestStringConvertible {
    case saveProvider, saveOtherProvider, saveRareProvider, saveModel
    case saveEmbedding, removeEmbedding
    case saveVectorDb
    case saveTool, saveOtherTool, removeTool, saveToolSettings, saveConnector
    case removeAll

    var testDescription: String { rawValue }
    var isRemoval: Bool { rawValue.hasPrefix("remove") }
    /// Also what is only kept beside a key.
    var isSave: Bool { !isRemoval }
    var savesKey: Bool { isSave && self != .saveModel && self != .saveToolSettings }

    @MainActor static let connector = Connector(id: "tool", kind: "openapi", label: "Tool", ref: KeyServer.spec, toolCount: 1, credentialRef: "TOOL")

    /// Gives how a key was removed, nil for a save.
    @MainActor @discardableResult func make(as customerId: String = "first") async throws -> KeyRemoval? {
        let t = "t", typed = "typed"
        var removal: KeyRemoval?
        switch self {
        case .saveProvider: _ = try await StoreConfigService.storeVendorApiKey(token: t, customerId: customerId, aiVendor: "CLAUDE", apiKey: typed)
        case .saveOtherProvider: _ = try await StoreConfigService.storeVendorApiKey(token: t, customerId: customerId, aiVendor: "OPENAI", apiKey: typed)
        case .saveRareProvider: _ = try await StoreConfigService.storeVendorApiKey(token: t, customerId: customerId, aiVendor: "MISTRAL", apiKey: typed)
        case .saveModel: try await StoreConfigService.storeVendorConfig(token: t, request: .init(aiVendor: "CLAUDE", model: "m", priority: 1))
        case .saveEmbedding: _ = try await EmbeddingService.storeKey(token: t, customerId: customerId, vendor: "HUGGINGFACE", apiKey: typed)
        case .removeEmbedding: removal = try await EmbeddingService.deleteKey(token: t, vendor: "HUGGINGFACE")
        case .saveVectorDb: _ = try await StoreConfigService.storeVectorDBConfig(token: t, customerId: customerId, request: .init(vendor: "Zilliz", endpoint: "e", token: typed))
        case .saveTool: try await save(.init(toolType: "TOOL", authType: "api_key", credentials: ["api_key": typed]), customerId)
        case .saveOtherTool: try await save(.init(toolType: "OTHER", authType: "api_key", credentials: ["api_key": typed]), customerId)
        case .saveToolSettings: try await save(.init(toolType: "TOOL", authType: "api_key", settings: ["max": "5"]), customerId)
        case .removeTool: removal = try await ToolsService.deleteCredentials(token: t, toolType: "TOOL")
        case .saveConnector: try await ConnectorsService.storeKey(typed, for: Self.connector, token: t, customerId: customerId)
        case .removeAll: removal = try await AccountService.deleteAllCredentials(token: t, customerId: nil).removal
        }
        return removal
    }

    @MainActor private func save(_ request: StoreToolCredentialsRequest, _ customerId: String) async throws {
        try await ToolsService.storeCredentials(token: "t", customerId: customerId, request: request, name: Self.connector.label)
    }
}

extension RepeatedChangesTests {
    /// A key is saved for the person who typed it, and the last word on it stays (UA-894).
    @Suite("Keys")
    @MainActor
    struct Keys {
        private let chat = PagedChat([:])
        private static let pair = try? CredentialSealingTests().keyPair()

        init() {
            chat.auth.wipeDevice = {}
            ToolsService.forgetSealingKey()
        }

        /// The calls that change something.
        private var changes: [String] { StubServer.asked.filter { !$0.hasPrefix("GET") } }

        private func server(_ answers: [Int: StubServer.Answer] = [:], takesKnownSavedAt: Bool = false) -> KeyServer {
            KeyServer(publicKey: Self.pair?.spki ?? "", answers: answers, takesKnownSavedAt: takesKnownSavedAt)
        }

        /// A gateway's answer: its server may still be at work.
        private nonisolated static let nobodyKnows = StubServer.Answer.status(502)
        private static let refused = StubServer.Answer.status(403, #"{"code":"FORBIDDEN","error":"No"}"#)
        private static let tooMany = StubServer.Answer.status(429, #"{"code":"RATE_LIMITED","error":"Too many"}"#)

        /// Makes `older`, whose first try fails, and while the second one is due `meanwhile`.
        private func waiting(
            _ older: KeyChange, answers: [Int: StubServer.Answer] = [1: nobodyKnows], calls: ChangeCalls? = nil, meanwhile: @escaping () async -> Void
        ) async -> (changes: [String], older: Error?) {
            let pause = Pause()
            return await onServer(server(answers).answer, calls: calls, wait: { _ in await pause.wait() }) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                let first = Task { await failure { try await older.make() } }
                await settle { pause.isOn }
                #expect(pause.isOn)
                await meanwhile()
                pause.end()
                let error = await first.value
                return (changes, error)
            }
        }

        // MARK: Only the app's own words

        /// As long as the shortest real one.
        private nonisolated static let key = "made-up-0123456789-0123456789-01234"
        private nonisolated static func refusal(_ code: String, params: [String]) -> String {
            let params = params.map { "\"\($0)\":\"\(key)\"" }.joined(separator: ",")
            return #"{"code":"\#(code)","error":"\#(key)","detail":"\#(key)","params":{\#(params)}}"#
        }

        /// Everything the app asks the server about keys.
        private static let calls: [(name: String, make: () async throws -> Void)] =
            KeyChange.allCases.map { change in (change.rawValue, { try await change.make() }) } + [
                ("listTools", { _ = try await ToolsService.getCredentialStatuses(token: "t") }),
                ("listEmbedding", { _ = try await EmbeddingService.getKeys(token: "t") }),
                ("listDeveloper", { _ = try await DeveloperApiKeysService.listKeys(token: "t") }),
                ("createDeveloper", { _ = try await DeveloperApiKeysService.createKey(token: "t", name: "n") }),
                ("revokeDeveloper", { try await DeveloperApiKeysService.revokeKey(token: "t", keyId: "k") }),
            ]

        @Test(arguments: [
            (400, refusal("KEY_STORE_UNAVAILABLE", params: ["vendor", "field"]), "Keys can't be read right now. Try again shortly."),
            (404, refusal("KEY_VENDOR_KEY_MISSING", params: ["vendor"]), nil),
            (400, refusal("KEY_SEALED_INVALID", params: ["field", "name"]), nil),
            (409, refusal("NEW_ONE", params: ["name"]), nil),
            (400, refusal(key, params: []), nil),
            (400, key, nil),
            (500, refusal("KEY_DELETE_ALL_FAILED", params: ["model"]), nil),
        ]) func noKeyActionShowsAnythingOfTheAnswer(status: Int, body: String, words: String?) async {
            for call in Self.calls {
                // A change can be refused itself, or what is read for it.
                for refusesReads in call.name.hasPrefix("list") ? [true] : [true, false] {
                    ToolsService.forgetSealingKey()
                    let server = server()
                    await onServer({ $0.httpMethod == "GET" && !refusesReads ? server.answer($0) : .status(status, body) }) {
                        chat.signIn(as: "first")
                        defer { chat.auth.logout() }
                        guard let error = await failure(call.make) else {
                            Issue.record("\(call.name) didn't fail")
                            return
                        }
                        let shown = error.keyFailure("own")
                        #expect(!shown.isEmpty && !shown.contains(Self.key) && !shown.contains("{{"), "\(call.name): \(shown)")
                        #expect(!error.localizedDescription.contains(Self.key), "\(call.name)")
                        let kept = (error as? APIError)?.body.map { String(decoding: $0, as: UTF8.self) } ?? ""
                        #expect(!kept.contains(Self.key), "\(call.name): \(kept)")
                        if let words { #expect(shown == words, "\(call.name)") }
                    }
                }
            }
        }

        @Test func aNameIsSaidOnlyWhenItCanBeOne() {
            func text(_ code: String, _ params: [String: String]) -> String? { ServerMessage(code: code, params: params).textAboutKeys }
            #expect(text("KEY_VENDOR_KEY_MISSING", ["vendor": "OpenAI"]) == "No API key stored for vendor OpenAI")
            #expect(text("KEY_VENDOR_KEY_MISSING", ["vendor": Self.key]) == nil)
            #expect(text("KEY_VENDOR_KEY_MISSING", [:]) == nil)
            #expect(text("KEY_ADDRESS_INVALID", ["address": "a"]) == nil)
            #expect(text("PROJECT_NAME_TOO_LONG", [:]) == nil && text("KEY_NEW_ONE", [:]) == nil)
        }

        /// A save that was accepted, or refused, in an answer of its own.
        @Test func whatIsSaidBesideASavedKeyIsTheAppsToo() {
            func message(_ code: String?, _ params: [String: String]) -> String? { VendorKeySaveResult(success: false, code: code, params: params).message }
            #expect(message("KEY_REJECTED", ["vendor": Self.key]) == L("serverMessages.KEY_REJECTED"))
            #expect(message(Self.key, [:]) == nil && message(nil, [:]) == nil)
        }

        @Test func theDeveloperPageSaysItInItsOwnWords() async throws {
            let window = try window()
            defer { window.isHidden = true }
            await onServer({ _ in .status(409, Self.refusal("NEW_ONE", params: [])) }) {
                signIn()
                defer { chat.auth.logout() }
                show(DeveloperSettingsView(), in: window)
                await settle { !chat.toasts.toasts.isEmpty }
                #expect(chat.toasts.toasts.map(\.message) == [L("settingsPage.developerSettings.loadErrorToast")])
            }
        }

        /// Without a provider's key a database or a tool's key can still be stored.
        @Test func allKeysCanBeRemovedAlsoWithoutAProvidersKey() {
            func height(_ keys: [AIVendorAPIKeyStatus]) -> CGFloat {
                chat.auth.aiVendorAPIKeyStatusList = keys
                let page = DeleteDataSettingsView().environmentObject(chat.auth).environmentObject(SettingsDialogCenter())
                return UIHostingController(rootView: page.frame(width: 390)).sizeThatFits(in: CGSize(width: 390, height: CGFloat.greatestFiniteMagnitude)).height
            }
            let without = height([])
            let with = height([AIVendorAPIKeyStatus(aiVendor: "CLAUDE", isAPIKeyValid: true)])
            // The two lines about keys of what deleting the account removes, but not a card.
            #expect(with - without < 100)
        }

        private func window() throws -> UIWindow {
            UIWindow(windowScene: try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first))
        }

        private func show(_ page: some View, in window: UIWindow) {
            window.rootViewController = UIHostingController(
                rootView: page.environmentObject(chat.auth).environmentObject(chat.ai).environmentObject(chat.toasts)
            )
            window.makeKeyAndVisible()
        }

        @Test(arguments: ["", "{}", "<html>"]) func anUnreadableAnswerToTheRemovalOfAllKeysIsUnknown(body: String) async {
            await onServer({ _ in .status(200, body) }) {
                let error = await failure { try await KeyChange.removeAll.make() }
                #expect(error?.isAnswerLost == true)
                #expect(error?.keyFailure("own") == lostText)
            }
        }

        @Test(arguments: [KeyChange.saveProvider, .saveEmbedding, .saveVectorDb, .saveTool]) func anUnreadableAnswerToASaveIsUnknown(save: KeyChange) async {
            let server = server([1: .status(200, "<html>")])
            await onServer(server.answer) { #expect(await failure { try await save.make() }?.keyFailure("own") == lostText) }
        }

        // MARK: The last word

        private static let ofOneKey: [(KeyChange, KeyChange)] = [
            (.saveProvider, .saveProvider), (.saveModel, .saveModel), (.saveVectorDb, .saveVectorDb),
            (.saveEmbedding, .saveEmbedding), (.saveEmbedding, .removeEmbedding), (.removeEmbedding, .saveEmbedding),
            (.saveTool, .saveTool), (.saveTool, .saveConnector), (.saveConnector, .saveTool), (.saveTool, .removeTool), (.removeTool, .saveTool),
            (.saveToolSettings, .saveToolSettings), (.saveToolSettings, .removeTool),
        ]
        private static let byAllGoing = KeyChange.allCases.filter(\.isSave).map { ($0, KeyChange.removeAll) }

        @Test(arguments: ofOneKey + byAllGoing) func anOlderChangeOfAKeyDoesNotUndoANewerOne(older: KeyChange, newer: KeyChange) async {
            let end = await waiting(older, calls: ChangeCalls(timeAtWork: .zero)) { #expect(await failure { try await newer.make() } == nil) }
            #expect(end.changes.count == 2, "one each")
            #expect(end.older?.isReplaced == true)
            #expect(end.older?.localizedDescription == L("common.changeReplaced"))
        }

        private static let ofTwoKeys: [(KeyChange, KeyChange)] = [
            (.saveProvider, .saveOtherProvider), (.saveProvider, .saveModel), (.saveProvider, .saveEmbedding), (.saveTool, .saveOtherTool),
            (.saveTool, .saveToolSettings), (.saveToolSettings, .saveTool), (.saveVectorDb, .saveProvider),
        ]

        @Test(arguments: ofTwoKeys) func aChangeOfAnotherKeyLeavesTheWaitingOneBe(older: KeyChange, other: KeyChange) async {
            let end = await waiting(older) { #expect(await failure { try await other.make() } == nil) }
            #expect(end.changes.count == 3)
            #expect(end.older == nil)
        }

        /// It asks the server for the names of the key first.
        @Test func aConnectorsKeyThatStillWaitsForItsNamesIsNoNewerOne() async {
            await onServer(server().answer) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                StubServer.isHolding = true
                let older = Task { await failure { try await KeyChange.saveConnector.make() } }
                await settle { StubServer.asked("/tools") == 1 }
                StubServer.isHolding = false
                #expect(await failure { try await KeyChange.saveConnector.make() } == nil)
                StubServer.release()
                #expect(await older.value?.isReplaced == true)
                #expect(changes.count == 1)
            }
        }

        // MARK: A call that is out

        /// Starts `older` and gives `body` the task of it while its call is out.
        private func out<T>(_ older: KeyChange, _ body: (Task<Error?, Never>) async -> T) async -> T {
            chat.signIn(as: "first")
            defer { chat.auth.logout() }
            StubServer.heldMethod = older.isRemoval ? "DELETE" : "POST"
            StubServer.isHolding = true
            let task = Task { await failure { try await older.make() } }
            await settle { changes.count == 1 }
            #expect(changes.count == 1)
            StubServer.isHolding = false
            return await body(task)
        }

        /// The server asks the provider before it stores a key: a newer change that overtakes that is undone by it.
        @Test(arguments: ofOneKey + byAllGoing) func aNewerChangeOfAKeyWaitsForTheAnswerToTheOlderOne(older: KeyChange, newer: KeyChange) async {
            await onServer(server().answer) {
                await out(older) { first in
                    let last = Task { await failure { try await newer.make() } }
                    await changesWait()
                    #expect(changes.count == 1)
                    StubServer.release()
                    #expect(await last.value == nil)
                    #expect(await first.value?.isReplaced == true)
                    #expect(changes.count == 2)
                    #expect(changes.last?.hasPrefix(newer.isRemoval ? "DELETE" : "POST") == true)
                }
            }
        }

        @Test(arguments: ofTwoKeys) func aChangeOfAnotherKeyWaitsForNothing(older: KeyChange, other: KeyChange) async {
            await onServer(server().answer) {
                await out(older) { first in
                    #expect(await failure { try await other.make() } == nil)
                    #expect(changes.count == 2)
                    StubServer.release()
                    #expect(await first.value == nil)
                }
            }
        }

        /// The next person may have a key of the same provider.
        @Test func aCallOfTheLastPersonHoldsNobodyUp() async {
            await onServer(server().answer) {
                await out(.saveProvider) { first in
                    chat.auth.logout()
                    chat.signIn(as: "second")
                    #expect(await failure { try await KeyChange.saveProvider.make(as: "second") } == nil)
                    #expect(await failure { try await KeyChange.removeAll.make(as: "second") } == nil)
                    #expect(changes.count == 3)
                    StubServer.release()
                    _ = await first.value
                }
            }
        }

        /// Nobody looks for a key that they have removed.
        @Test(arguments: ofOneKey + byAllGoing) func aRemovalDoesNotWaitForeverAndSaysWhenAKeyMayStillComeBack(older: KeyChange, newer: KeyChange) async {
            await onServer(server().answer, calls: ChangeCalls(longestWait: .milliseconds(150))) {
                await out(older) { first in
                    var removal: KeyRemoval?
                    #expect(await failure { removal = try await newer.make() } == nil)
                    #expect(changes.count == 2)
                    #expect(removal == (newer.isRemoval ? older.savesKey ? .mayComeBack : .gone : nil))
                    StubServer.release()
                    _ = await first.value
                }
            }
        }

        @Test(arguments: [(KeyChange.saveTool, KeyChange.removeTool), (.saveEmbedding, .removeEmbedding), (.saveProvider, .removeAll)])
        func aRemovalSaysWhenAnUnansweredSaveMayStillCome(older: KeyChange, newer: KeyChange) async {
            var removal: KeyRemoval?
            let end = await waiting(older) { #expect(await failure { removal = try await newer.make() } == nil) }
            #expect(end.changes.count == 2)
            #expect(removal == .mayComeBack)
        }

        @Test func aKeyThatMayComeBackIsARemovedOne() {
            #expect(KeyRemoval.mayComeBack.notice == "The key was removed. A save from just before may still bring it back, so look again in two minutes.")
            #expect(KeyRemoval.mayComeBack.noticeOfAll == "The keys were removed. A save from just before may still bring one back, so look again in two minutes.")
            #expect(KeyRemoval.gone.notice == nil && KeyRemoval.gone.noticeOfAll == nil)
        }

        // MARK: All of them

        @Test(arguments: [KeyChange.saveProvider, .saveOtherProvider]) func aKeyThatIsSavedAfterAllWereRemovedStays(newer: KeyChange) async {
            await onServer(server().answer) {
                await out(.saveProvider) { first in
                    let removal = Task { await failure { try await KeyChange.removeAll.make() } }
                    await changesWait()
                    let last = Task { await failure { try await newer.make() } }
                    await changesWait(2)
                    #expect(changes.count == 1)
                    StubServer.release()
                    #expect(await last.value == nil)
                    #expect(await removal.value == nil)
                    _ = await first.value
                    #expect(changes.map { $0.hasPrefix("DELETE") } == [false, true, false])
                }
            }
        }

        @Test func aNewerKeyWaitsForEveryTryOfTheRemoval() async {
            let pause = Pause()
            await onServer(server([1: Self.tooMany]).answer, wait: { _ in await pause.wait() }) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                let removal = Task { await failure { try await KeyChange.removeAll.make() } }
                await settle { pause.isOn }
                let last = Task { await failure { try await KeyChange.saveProvider.make() } }
                await changesWait()
                #expect(changes.count == 1)
                pause.end()
                #expect(await removal.value == nil)
                #expect(await last.value == nil)
                #expect(changes.map { $0.hasPrefix("DELETE") } == [true, true, false])
            }
        }

        /// It has replaced nothing then.
        @Test func aSaveThatWaitsGoesOnWhenTheRemovalOfAllKeysFails() async {
            let end = await waiting(.saveProvider, answers: [1: Self.nobodyKnows, 2: Self.refused]) {
                #expect(await failure { try await KeyChange.removeAll.make() } != nil)
            }
            #expect(end.changes.count == 3)
            #expect(end.older == nil)
        }

        @Test func aSaveThatWaitsIsLeftOutWhenNobodyKnowsWhetherAllKeysWereRemoved() async {
            let end = await waiting(.saveProvider, answers: [1: Self.nobodyKnows, 2: Self.nobodyKnows]) {
                #expect(await failure { try await KeyChange.removeAll.make() }?.isAnswerLost == true)
            }
            #expect(end.changes.count == 2)
            #expect(end.older?.isReplaced == true)
        }

        @Test(arguments: [true, false]) func aSavedKeyWaitsToHearWhetherAllWereRemoved(isRemoved: Bool) async {
            await onServer(server(isRemoved ? [:] : [2: Self.refused]).answer) {
                await out(.saveProvider) { first in
                    let removal = Task { await failure { try await KeyChange.removeAll.make() } }
                    await changesWait()
                    StubServer.release()
                    #expect(await first.value?.isReplaced ?? false == isRemoved)
                    #expect((await removal.value == nil) == isRemoved)
                    #expect(changes.count == 2)
                }
            }
        }

        // MARK: A key that was saved elsewhere

        private struct Sent: Decodable {
            let knownSavedAt: String?
            let sealed: SealedCredential?
        }

        /// Has the server list the keys, makes `changes`, and gives what each call sent.
        private func sent(
            _ answers: [Int: StubServer.Answer] = [:], takes: Bool = true, vectorDbs: String? = KeyServer.vectorDbs, calls: ChangeCalls? = nil,
            by changes: () async -> Void
        ) async throws -> [Sent] {
            let server = KeyServer(publicKey: Self.pair?.spki ?? "", answers: answers, takesKnownSavedAt: takes, vectorDbs: vectorDbs)
            await onServer(server.answer, calls: calls) {
                signIn()
                defer { chat.auth.logout() }
                await chat.auth.onboard()
                _ = try? await EmbeddingService.getKeys(token: "t")
                _ = try? await ToolsService.getCredentialStatuses(token: "t")
                await changes()
            }
            return try server.sent.filter { !$0.isEmpty }.map { try JSONDecoder().decode(Sent.self, from: $0) }
        }

        /// Somebody whose account the server can be asked for.
        private func signIn() {
            chat.signIn(as: "first")
            chat.session.set("e30.\(Data(#"{"sub":"s","email":"e"}"#.utf8).base64EncodedString()).x", for: "id_token")
        }

        private static let stored: [(KeyChange, String)] = [
            (.saveProvider, "of CLAUDE"), (.saveOtherProvider, "none"), (.saveRareProvider, "none"), (.saveEmbedding, "of HUGGINGFACE"), (.saveVectorDb, "of Zilliz"),
            (.saveTool, "of TOOL"), (.saveOtherTool, "none"), (.saveConnector, "of TOOL"),
        ]

        /// The first try is the person's word of this moment. The server knows its own key again by the sealed value.
        @Test(arguments: stored) func aRepeatedSaveNamesTheKeyThatItMayReplace(save: KeyChange, known: String) async throws {
            for takes in [true, false] {
                let tries = try await sent([1: Self.nobodyKnows, 2: Self.tooMany], takes: takes) { #expect(await failure { try await save.make() } == nil) }
                #expect(tries.map(\.knownSavedAt) == [nil] + (takes ? [known, known] : [nil, nil]))
                #expect(tries[0].sealed != nil && tries.allSatisfy { $0.sealed == tries[0].sealed })
                ToolsService.forgetSealingKey()
            }
        }

        /// A list that couldn't be read says nothing of what is stored. An account has one connection, however its vendor is spelled.
        @Test(arguments: [("[]", "none"), (nil, nil), (#"[{"vendor":"ZILLIZ","status":"PRESENT","savedAt":"of ZILLIZ"}]"#, "of ZILLIZ")] as [(String?, String?)])
        func aConnectionNamesTheOneThatItMayReplace(vectorDbs: String?, known: String?) async throws {
            let tries = try await sent([1: Self.nobodyKnows], vectorDbs: vectorDbs) { #expect(await failure { try await KeyChange.saveVectorDb.make() } == nil) }
            #expect(tries.map(\.knownSavedAt) == [nil, known])
        }

        enum KeyPage: CaseIterable {
            case providers, embeddings, vectorDb

            @MainActor @ViewBuilder var view: some View {
                switch self {
                case .providers: AISettingsView()
                case .embeddings: EmbeddingKeysSettingsView()
                case .vectorDb: VectorDBSettingsView()
                }
            }
        }

        /// The app can have been open for days: a key that was saved elsewhere since isn't one from these seconds.
        @Test(arguments: KeyPage.allCases) func aPageOfKeysAsksWhatIsStoredAsItOpens(page: KeyPage) async throws {
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            var syncs = 0
            chat.auth.sync = { syncs += 1 }
            // Nothing else that the page asks for goes out.
            chat.session.isHolding = true
            chat.signIn(as: "first")
            defer {
                chat.auth.logout()
                chat.session.release()
            }
            let shown = Shown()
            window.rootViewController = UIHostingController(
                rootView: Page(shown: shown, page: page).environmentObject(chat.auth).environmentObject(chat.ai).environmentObject(chat.toasts)
            )
            window.makeKeyAndVisible()
            await settle { syncs > 0 }
            // Closed again, it has begun everything that it does as it opens.
            shown.isOn = false
            await settle { shown.isGone }
            #expect(syncs == 1)
        }

        private final class Shown: ObservableObject {
            @Published var isOn = true
            var isGone = false
            var header: [String?] = []
        }

        private struct Page: View {
            @ObservedObject var shown: Shown
            let page: KeyPage
            var body: some View {
                if shown.isOn {
                    page.view.onPreferenceChange(SettingsHeaderKey.self) { shown.header.append($0.statusText) }.onDisappear { shown.isGone = true }
                }
            }
        }

        /// Without another list: that can be one from before the change.
        @Test func theWebSearchPageShowsWhatWasJustStoredOrRemoved() async {
            let publicKey = Self.pair?.spki ?? ""
            let stored = #"{"toolType":"WEB_SEARCH","connected":true,"settings":{"max_searches_per_turn":"7"}}"#
            func lists() -> Int { StubServer.asked.filter { $0.hasPrefix("GET") && $0.hasSuffix("/tool-credentials") }.count }
            let page = WebSearchKeyModel()
            chat.signIn(as: "first")
            defer { chat.auth.logout() }
            await onServer({ request in
                if request.url?.lastPathComponent == "sealing-key" { return .status(200, #"{"keyId":"k","algorithm":"RSAES_OAEP_SHA_256","publicKey":"\#(publicKey)"}"#) }
                switch request.httpMethod {
                case "GET": return .status(200, #"{"toolCredentialStatuses":[]}"#)
                case "POST": return .status(200, #"{"toolCredentialStatus":\#(stored)}"#)
                default: return .status(200, "{}")
                }
            }) {
                await page.load(auth: chat.auth, toasts: chat.toasts)
                #expect(page.loaded && !page.connected && lists() == 1)
                page.keyInput = "typed"
                await page.saveKey(auth: chat.auth, toasts: chat.toasts)
                #expect(page.connected && page.storedLimit == 7 && page.limitInput == "7" && page.keyInput.isEmpty)
                page.confirmRemove = true
                await page.remove(auth: chat.auth, toasts: chat.toasts)
                #expect(!page.connected && page.storedLimit == 5 && page.limitInput == "5" && !page.confirmRemove)
                #expect(lists() == 1)
            }
        }

        /// Not as no keys.
        @Test func keysThatCouldNotBeLoadedAreShownAsUnknown() async throws {
            let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            defer { window.isHidden = true }
            chat.auth.sync = {}
            // No token, so no list.
            chat.session.failures = Array(repeating: TestSession.offline, count: 50)
            chat.signIn(as: "first")
            defer { chat.auth.logout() }
            let shown = Shown()
            window.rootViewController = UIHostingController(
                rootView: Page(shown: shown, page: .embeddings).environmentObject(chat.auth).environmentObject(chat.ai).environmentObject(chat.toasts)
            )
            window.makeKeyAndVisible()
            await settle { chat.session.refreshes > 0 }
            shown.isOn = false
            await settle { shown.isGone }
            #expect(!shown.header.isEmpty && shown.header.allSatisfy { $0 == nil })
        }

        /// A model or an agent that was picked meanwhile stays, whether its save has ended or is still out.
        @Test(arguments: [true, false]) func aSyncFromBeforeAPreferenceWasChangedDoesNotPutTheOldOneBack(isSaved: Bool) async {
            let old = #"{"aiConfigPreferences":{"preferredAgentId":"old"}}"#
            await onServer({ $0.url?.lastPathComponent == "onboard" ? .status(200, old) : .status(200, "{}") }) {
                signIn()
                defer { chat.auth.logout() }
                var syncs = 0
                chat.auth.sync = { syncs += 1 }
                await chat.auth.onboard()
                #expect(chat.auth.aiConfigPreferences?.preferredAgentId == "old")
                StubServer.heldMethod = "POST"
                StubServer.isHolding = true
                let first = Task { await chat.auth.onboard() }
                await settle { StubServer.asked("/onboard") == 2 }
                if isSaved { StubServer.isHolding = false }
                let save = Task { await failure { try await SaveAIConfigService.savePreferences(token: "t", preferredAgentId: "new") } }
                await settle { APIClient.transport.changes.preferenceSaves.out + APIClient.transport.changes.preferenceSaves.ended == 1 }
                if isSaved { #expect(await save.value == nil) }
                chat.auth.mergePreferences(preferredAgentId: "new")
                if !isSaved {
                    // Began after the pick, and its answer comes before the save has ended.
                    let late = Task { await chat.auth.onboard() }
                    await settle { StubServer.asked("/onboard") == 3 }
                    StubServer.release { $0.hasSuffix("/onboard") }
                    await late.value
                }
                StubServer.release { $0.hasSuffix("/onboard") }
                await first.value
                #expect(chat.auth.aiConfigPreferences?.preferredAgentId == "new")
                #expect(syncs == (isSaved ? 1 : 0), "asked for again once no save is out")
                StubServer.release()
                #expect(await save.value == nil)
            }
        }

        /// It can show the key as it was before.
        @Test(arguments: [KeyChange.saveProvider, .removeAll]) func aListFromBeforeAChangeOfAKeyIsAskedForAgain(change: KeyChange) async {
            await onServer(server().answer) {
                signIn()
                defer { chat.auth.logout() }
                StubServer.heldMethod = "POST"
                StubServer.isHolding = true
                let sync = Task { await chat.auth.onboard() }
                await settle { StubServer.asked("/onboard") == 1 }
                StubServer.isHolding = false
                #expect(await failure { try await change.make() } == nil)
                StubServer.release()
                StubServer.isHolding = true
                await sync.value
                #expect(chat.auth.aiVendorAPIKeyStatusList.isEmpty && chat.auth.vectorDBConfigStatusList == nil)
                await settle { StubServer.asked("/onboard") == 2 }
                #expect(StubServer.asked("/onboard") == 2)
                StubServer.release()
                await settle { chat.auth.vectorDBConfigStatusList != nil }
                #expect(chat.auth.aiVendorAPIKeyStatusList.count == 2)
                #expect(StubServer.asked("/onboard") == 2)
            }
        }

        /// The list as the server gave it, last. The app says nothing of a database that nobody knows of.
        @Test(arguments: [(["null"], nil), (["[]"], false), ([KeyServer.vectorDbs], true), ([KeyServer.vectorDbs, "null"], true), (["null", "[]"], false)] as [([String], Bool?)])
        func aDatabaseThatTheServerCantTellOfIsNotCalledNotConnected(lists: [String], isConnected: Bool?) async {
            #expect(chat.auth.hasVectorDB == nil, "before the first answer")
            for list in lists {
                await onServer(KeyServer(publicKey: "", vectorDbs: list).answer) {
                    signIn()
                    await chat.auth.onboard()
                }
            }
            #expect(chat.auth.aiVendorAPIKeyStatusList.count == 2)
            #expect(chat.auth.hasVectorDB == isConnected)
            let text = isConnected.map { $0 ? "Connected" : "Not connected" }
            #expect(VectorDBSettingsView.statusText(connected: chat.auth.hasVectorDB) == text)
            #expect(SearchIndexSettingsView.setUpPage(databaseReady: chat.auth.hasVectorDB, searchKeyReady: true) == (isConnected == false ? .vectorDb : nil))
            #expect(SearchIndexSettingsView.setUpPage(databaseReady: chat.auth.hasVectorDB, searchKeyReady: false) == (isConnected == false ? .vectorDb : .embeddingKeys))
            chat.auth.logout()
            #expect(chat.auth.hasVectorDB == nil, "the next person's isn't known")
        }

        /// The server may not know of the database right after, and the app mustn't go on calling it connected.
        @Test(arguments: [KeyRemoval.gone, .mayComeBack, nil]) func removedKeysAreNoLongerShown(removal: KeyRemoval?) async {
            await onServer(server().answer) {
                signIn()
                await chat.auth.onboard()
                #expect(chat.auth.hasVectorDB == true && chat.auth.hasOwnKeys)
            }
            await onServer(KeyServer(publicKey: "", vectorDbs: nil).answer) {
                StubServer.isHolding = true
                chat.auth.keysWereRemoved(removal)
                #expect(chat.auth.hasVectorDB == nil)
                #expect(chat.auth.hasOwnKeys == (removal != .gone))
                await settle { StubServer.asked("/onboard") == 1 }
                StubServer.release()
                await settle { !chat.auth.isOnboarding }
                #expect(chat.auth.hasVectorDB == nil)
            }
            chat.auth.logout()
        }

        /// The answer to the first question can show the key as it was before.
        @Test(arguments: [KeyChange.saveTool, .saveEmbedding]) func aListOfOneKindFromBeforeAChangeIsAskedForAgain(change: KeyChange) async {
            await onServer(server().answer) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                let path = change == .saveTool ? "/tool-credentials" : "/embedding-keys"
                @MainActor func asked() -> Int { StubServer.asked.filter { $0.hasPrefix("GET") && $0.hasSuffix(path) }.count }
                _ = try? await ToolsService.getSealingKey(token: "t")
                StubServer.heldMethod = "GET"
                StubServer.isHolding = true
                let list = Task {
                    await failure {
                        if change == .saveTool { _ = try await ToolsService.getCredentialStatuses(token: "t") } else { _ = try await EmbeddingService.getKeys(token: "t") }
                    }
                }
                await settle { asked() == 1 }
                #expect(await failure { try await change.make() } == nil)
                StubServer.release()
                #expect(await list.value == nil)
                #expect(asked() == 2)
            }
        }

        private static let notStored: [StubServer.Answer] = [
            .status(200, #"{"apiKeyStatus":{"aiVendor":"CLAUDE","updateSuccessful":false},"keyStatus":{"vendor":"HUGGINGFACE","isAPIKeyValid":false,"status":"","updateSuccessful":false},"configStatus":{"vendor":"Zilliz","updateSuccessful":false}}"#),
            .status(409, #"{"code":"KEY_CHANGED_MEANWHILE","params":{"name":"it"},"error":"Another"}"#),
        ]

        /// Refused, or without an answer: the next save names the key that is there now.
        @Test(arguments: [KeyChange.saveProvider, .saveEmbedding, .saveVectorDb, .saveTool], 0..<3)
        func afterASaveThatFailedTheListIsAskedForAgain(save: KeyChange, end: Int) async throws {
            // A tool's key is never answered as refused with a 200.
            if save == .saveTool, end == 0 { return }
            let known = try #require(Self.stored.first { $0.0 == save }).1
            let lost = Dictionary(uniqueKeysWithValues: (1...4).map { ($0, Self.nobodyKnows) })
            let answers = end < 2 ? [1: Self.notStored[end], 2: Self.nobodyKnows] : lost.merging([5: Self.nobodyKnows]) { first, _ in first }
            // The lost save isn't one that may still be made: that would leave the next one without a name.
            let tries = try await sent(answers, calls: ChangeCalls(timeAtWork: .zero)) {
                let versions = APIClient.transport.changes.keyVersions
                let key = Self.keys[save]
                _ = await chat.auth.ask { _ in try await save.make() }
                await settle { key.flatMap { versions.savedAt($0, of: "first") } == known }
                #expect(await failure { try await save.make() } == nil)
            }
            #expect(tries.last?.knownSavedAt == known)
        }

        private static let keys: [KeyChange: ChangeOrder.Key] = [
            .saveProvider: .provider("CLAUDE"), .saveEmbedding: .embedding("HUGGINGFACE"), .saveVectorDb: .vectorDb, .saveTool: .tool("TOOL"),
        ]

        @Test func whatIsKeptBesideAKeyNamesNone() async throws {
            let tries = try await sent([1: Self.nobodyKnows]) { #expect(await failure { try await KeyChange.saveToolSettings.make() } == nil) }
            #expect(tries.count == 2 && tries.allSatisfy { $0.knownSavedAt == nil && $0.sealed == nil })
        }

        @Test(arguments: stored.map(\.0)) func aSaveIsRefusedOnceAnotherKeyWasSavedElsewhere(save: KeyChange) async throws {
            // The server names it by its id.
            let provider = [KeyChange.saveProvider: "CLAUDE", .saveOtherProvider: "OPENAI", .saveRareProvider: "MISTRAL"][save].map(ProviderCatalog.shared.displayName)
            let name = provider ?? [KeyChange.saveEmbedding: "Hugging Face token", .saveVectorDb: "Milvus Cloud"][save] ?? "Tool"
            let text = "The key for \(name) was changed on another device in the meantime, so nothing was replaced. To change it anyway, try again."
            let refusal = StubServer.Answer.status(409, #"{"code":"KEY_CHANGED_MEANWHILE","params":{"name":"RAW_ID"},"error":"Another key for RAW_ID"}"#)
            let tries = try await sent([1: Self.tooMany, 2: refusal, 3: Self.tooMany]) {
                #expect(await failure { try await save.make() }?.localizedDescription == text)
                #expect(await failure { try await save.make() } == nil)
            }
            #expect(tries.count == 4)
            #expect(tries[3].knownSavedAt == nil, "nobody knows which one is stored now")
        }

        @Test(arguments: [("TOOL", "typed", "Tool"), ("NEW", " typed ", "typed"), ("NEW", "", "api.example.com")])
        func aConnectorsKeyIsCalledByWhatThePageShows(ref: String, typed: String, name: String) {
            #expect(ConnectorsService.keyName(of: ref, typed: typed, address: "https://api.example.com/v1", in: [KeyChange.connector]) == name)
        }

        @Test func aSavedKeyIsTheOneThatTheNextSaveMayReplace() async throws {
            let tries = try await sent([2: Self.nobodyKnows]) {
                for _ in 1...2 { #expect(await failure { try await KeyChange.saveProvider.make() } == nil) }
            }
            #expect(tries.map(\.knownSavedAt) == [nil, nil, "new"])
        }

        /// An older key of the person's own isn't one from elsewhere.
        @Test func aSaveThatBeganWhileAnOlderOneWasOutNamesNone() async throws {
            let tries = try await sent([2: Self.nobodyKnows]) {
                StubServer.heldMethod = "POST"
                StubServer.isHolding = true
                let older = Task { await failure { try await KeyChange.saveProvider.make() } }
                await settle { StubServer.asked("/store-api-key") == 1 }
                StubServer.isHolding = false
                let newer = Task { await failure { try await KeyChange.saveProvider.make() } }
                await changesWait()
                StubServer.release()
                #expect(await newer.value == nil)
                #expect(await older.value?.isReplaced == true)
            }
            #expect(tries.map(\.knownSavedAt) == [nil, nil, nil])
        }

        @Test(arguments: [KeyChange.removeAll, .removeTool]) func nobodyKnowsAKeyThatWasRemoved(removal: KeyChange) async throws {
            let tries = try await sent([2: Self.nobodyKnows]) {
                #expect(await failure { try await removal.make() } == nil)
                #expect(await failure { try await KeyChange.saveTool.make() } == nil)
            }
            #expect(tries.map(\.knownSavedAt) == [nil, nil])
        }

        // MARK: Whose it is

        @Test func aConnectorsKeyIsSealedForWhoeverTypedItUnderTheNamesItIsReadBy() async throws {
            struct Body: Decodable { let toolType: String; let sealed: SealedCredential }
            let server = server()
            let saved: Result<Void, Error>? = await onServer(server.answer) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                return await chat.auth.ask { try await ConnectorsService.storeKey("typed", for: KeyChange.connector, token: $0, customerId: chat.auth.customerId) }
            }
            try #require(saved).get()
            let body = try JSONDecoder().decode(Body.self, from: try #require(server.sent.last))
            #expect(body.toolType == "TOOL")
            let opened = try CredentialSealingTests().open(body.sealed, with: try #require(Self.pair).privateKey, aad: CredentialSealing.aad(customerId: "first", toolType: "TOOL"))
            #expect(try JSONDecoder().decode([String: String].self, from: opened) == ["one": "typed", "two": "typed"])
        }

        @Test func aConnectorsKeyIsNotSavedOnceSomebodyElseHasSignedIn() async {
            await onServer(server().answer) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                StubServer.isHolding = true
                let late = Task {
                    await chat.auth.ask { try await ConnectorsService.storeKey("typed", for: KeyChange.connector, token: $0, customerId: chat.auth.customerId) } == nil
                }
                await settle { StubServer.asked("/tools") == 1 }
                #expect(StubServer.asked("/tools") == 1)
                chat.auth.logout()
                chat.signIn(as: "second")
                StubServer.release()
                #expect(await late.value, "nor does the next person hear of it")
                #expect(changes.isEmpty)
            }
        }

        /// The next person's key of the same provider is another one: neither ends the other.
        @Test(arguments: [KeyChange.saveEmbedding, .removeEmbedding]) func afterASignOutNoKeyIsSavedAndARemovalStillGoesOn(older: KeyChange) async {
            let end = await waiting(older) {
                chat.auth.logout()
                chat.signIn(as: "second")
                #expect(await failure { try await KeyChange.saveEmbedding.make(as: "second") } == nil)
            }
            let removals = end.changes.filter { $0.hasPrefix("DELETE") }.count
            #expect(removals == (older == .removeEmbedding ? 2 : 0))
            #expect(end.changes.count - removals == (older == .removeEmbedding ? 1 : 2))
            #expect((end.older == nil) == (older == .removeEmbedding))
        }

        /// The person signs out at each moment between the token's arrival and the question.
        @Test(arguments: 0..<12) func aTokenThatComesAsItsPersonLeavesIsNotUsedForTheNextOne(steps: Int) async {
            await onServer(server().answer) {
                chat.signIn(as: "first")
                defer { chat.auth.logout() }
                chat.session.isHolding = true
                var asked: [String?] = []
                let late = Task { await chat.auth.ask { _ in asked.append(chat.auth.customerId) } }
                await settle { chat.session.refreshes == 1 }
                chat.session.release()
                for _ in 0..<steps { await Task.yield() }
                chat.auth.logout()
                chat.signIn(as: "second")
                _ = await late.value
                #expect(!asked.contains("second"))
            }
        }
    }
}
