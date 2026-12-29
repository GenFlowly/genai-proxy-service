import Foundation
import Testing
@testable import AI_Wrapper

/// Takes every change of a key, and has the names a connector reads its key by.
private nonisolated final class KeyServer: @unchecked Sendable {
    private let lock = NSLock()
    private var bodies: [Data] = []
    private let publicKey: String
    /// Nobody knows whether the first change was made.
    private let firstFails: Bool

    init(publicKey: String, firstFails: Bool = false) {
        self.publicKey = publicKey
        self.firstFails = firstFails
    }

    /// What the changes sent, one entry each.
    var sent: [Data] { lock.withLock { bodies } }

    func answer(_ request: URLRequest) -> StubServer.Answer {
        guard request.httpMethod == "GET" else {
            let isFirst = lock.withLock { bodies.append(request.sentBody); return bodies.count == 1 }
            return isFirst && firstFails ? .status(502) : .status(200, Self.isSaved)
        }
        switch request.url?.lastPathComponent {
        case "sealing-key": return .status(200, #"{"keyId":"k","algorithm":"RSAES_OAEP_SHA_256","publicKey":"\#(publicKey)"}"#)
        case "tools": return .status(200, Self.tools)
        default: return .status(404)
        }
    }

    private static let isSaved = #"{"apiKeyStatus":{"aiVendor":"CLAUDE"},"keyStatus":{"vendor":"HUGGINGFACE","isAPIKeyValid":true,"status":""},"#
        + #""configStatus":{"vendor":"Zilliz"},"toolCredentialStatus":{"toolType":"TOOL","connected":true}}"#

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
    case saveProvider, saveOtherProvider, saveModel
    case saveEmbedding, removeEmbedding
    case saveVectorDb
    case saveTool, saveOtherTool, removeTool, saveToolSettings, saveConnector
    case removeAll

    var testDescription: String { rawValue }

    @MainActor static let connector = Connector(id: "tool", kind: "openapi", label: "Tool", ref: KeyServer.spec, toolCount: 1, credentialRef: "TOOL")

    @MainActor func make(as customerId: String = "first") async throws {
        let t = "t", typed = "typed"
        switch self {
        case .saveProvider: _ = try await StoreConfigService.storeVendorApiKey(token: t, customerId: customerId, aiVendor: "CLAUDE", apiKey: typed)
        case .saveOtherProvider: _ = try await StoreConfigService.storeVendorApiKey(token: t, customerId: customerId, aiVendor: "OPENAI", apiKey: typed)
        case .saveModel: try await StoreConfigService.storeVendorConfig(token: t, request: .init(aiVendor: "CLAUDE", model: "m", priority: 1))
        case .saveEmbedding: _ = try await EmbeddingService.storeKey(token: t, customerId: customerId, vendor: "HUGGINGFACE", apiKey: typed)
        case .removeEmbedding: try await EmbeddingService.deleteKey(token: t, vendor: "HUGGINGFACE")
        case .saveVectorDb: _ = try await StoreConfigService.storeVectorDBConfig(token: t, customerId: customerId, request: .init(vendor: "Zilliz", endpoint: "e", token: typed))
        case .saveTool: try await save(.init(toolType: "TOOL", authType: "api_key", credentials: ["api_key": typed]), customerId)
        case .saveOtherTool: try await save(.init(toolType: "OTHER", authType: "api_key", credentials: ["api_key": typed]), customerId)
        case .saveToolSettings: try await save(.init(toolType: "TOOL", authType: "api_key", settings: ["max": "5"]), customerId)
        case .removeTool: try await ToolsService.deleteCredentials(token: t, toolType: "TOOL")
        case .saveConnector: try await ConnectorsService.storeKey(typed, for: Self.connector, token: t, customerId: customerId)
        case .removeAll: _ = try await AccountService.deleteAllCredentials(token: t, customerId: nil)
        }
    }

    @MainActor private func save(_ request: StoreToolCredentialsRequest, _ customerId: String) async throws {
        try await ToolsService.storeCredentials(token: "t", customerId: customerId, request: request)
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

        private func server(firstFails: Bool = false) -> KeyServer { KeyServer(publicKey: Self.pair?.spki ?? "", firstFails: firstFails) }

        /// Makes `older`, whose first try fails, and while the second one is due `meanwhile`.
        private func waiting(_ older: KeyChange, meanwhile: @escaping () async -> Void) async -> (changes: [String], older: Error?) {
            let pause = Pause()
            return await onServer(server(firstFails: true).answer, wait: { _ in await pause.wait() }) {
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

        // MARK: The last word

        private static let ofOneKey: [(KeyChange, KeyChange)] = [
            (.saveProvider, .saveProvider), (.saveModel, .saveModel), (.saveVectorDb, .saveVectorDb),
            (.saveEmbedding, .saveEmbedding), (.saveEmbedding, .removeEmbedding), (.removeEmbedding, .saveEmbedding),
            (.saveTool, .saveTool), (.saveTool, .saveConnector), (.saveConnector, .saveTool), (.saveTool, .removeTool), (.removeTool, .saveTool),
            (.saveToolSettings, .saveToolSettings), (.saveToolSettings, .removeTool),
        ]
        private static let byAllGoing = KeyChange.allCases.filter { $0.rawValue.hasPrefix("save") }.map { ($0, KeyChange.removeAll) }

        @Test(arguments: ofOneKey + byAllGoing) func anOlderChangeOfAKeyDoesNotUndoANewerOne(older: KeyChange, newer: KeyChange) async {
            let end = await waiting(older) { #expect(await failure { try await newer.make() } == nil) }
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
