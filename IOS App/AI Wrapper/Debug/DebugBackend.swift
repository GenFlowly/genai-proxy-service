#if DEBUG
import Foundation
import UIKit

/// `--mock-backend`: the app signed in as a fixture account (Ada Lovelace), with every request
/// answered here from canned responses. Nothing leaves the device: a read without a fixture
/// gets a 404 and every write an empty success, so no account anywhere is touched.
final class DebugBackend: URLProtocol {
    nonisolated static let isEnabled = CommandLine.arguments.contains("--mock-backend")

    /// At launch: answers URLSession.shared too (images, the privacy policy), and when signed in
    /// starts as a returning user, whose account id the device already knows, so every screen
    /// loads its data as it first appears.
    static func startIfEnabled() {
        guard isEnabled else { return }
        URLProtocol.registerClass(DebugBackend.self)
        // `--mock-unknown-account`: signed in while the cache can't say which account, as when iOS
        // starts the app with the cache's files still shut.
        let knowsAccount = signsIn && !opensKeychainLate && !CommandLine.arguments.contains("--mock-unknown-account")
        CacheStore.shared.writeString(knowsAccount ? account.customerId : nil, key: StorageSuffix.customerIdGlobal)
    }

    /// Signed in as the fixture account, unless the launch starts signed out (`--logout`).
    static var signsIn: Bool { isEnabled && !CommandLine.arguments.contains("--logout") }

    /// `--mock-locked-keychain`: started before the device's first unlock, which follows.
    private static let opensKeychainLate = CommandLine.arguments.contains("--mock-locked-keychain")

    /// The fixture account's session, kept in memory so the Keychain never holds it.
    static func signedInAuth0() -> Auth0Service {
        let vault = MemoryVault()
        let service = Auth0Service(vault: vault, send: { _ in throw URLError(.notConnectedToInternet) })
        let token = unsignedJWT(["sub": "auth0|mock-ada", "email": "ada@example.com", "name": "Ada Lovelace"])
        service.installDebugSession(accessToken: token, idToken: token, refreshToken: "mock-refresh",
                                    expiresAt: Date().addingTimeInterval(365 * 86_400))
        if opensKeychainLate {
            vault.isLocked = true
            Task {
                try? await Task.sleep(for: .seconds(2))
                vault.isLocked = false
                NotificationCenter.default.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
            }
        }
        return service
    }

    private final class MemoryVault: TokenVault {
        var isLocked = false
        private var values: [String: String] = [:]
        func isLocked(_ key: String) -> Bool { isLocked }
        func get(_ key: String) -> String? { isLocked ? nil : values[key] }
        func set(_ value: String, for key: String) { values[key] = value }
        func delete(_ key: String) { values[key] = nil }
    }

    private static func unsignedJWT(_ claims: [String: String]) -> String {
        func part(_ object: Any) -> String {
            let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
            return data.base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        return [part(["alg": "none", "typ": "JWT"]), part(claims), "mock"].joined(separator: ".")
    }

    // MARK: URLProtocol

    override class func canInit(with request: URLRequest) -> Bool { isEnabled }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let (status, body) = Self.answer(request)
        let url = request.url ?? AppConfig.backendBaseURL
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static let notFound = (404, Data(#"{"error":"No fixture"}"#.utf8))

    private static func answer(_ request: URLRequest) -> (Int, Data) {
        guard let url = request.url, url.host() == AppConfig.backendBaseURL.host(),
              let range = url.path.range(of: "/api/v1/") else {
            NSLog("DebugBackend: no fixture for %@ %@", request.httpMethod ?? "GET", request.url?.absoluteString ?? "")
            return notFound
        }
        let path = String(url.path[range.upperBound...])
        let method = request.httpMethod ?? "GET"
        if method == "POST", path == "onboard" { return ok(account) }
        if path == "attachments/url" {
            let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "attachmentId" }?.value ?? ""
            return ok(GetAttachmentUrlResponse(attachmentId: id, url: AppConfig.backendBaseURL.absoluteString + "/api/v1/mock-attachments/report.pdf"))
        }
        if path.hasPrefix("mock-attachments/") { return (200, mockAttachment) }
        if let answered = PartFixtures.answer(method: method, path: path, query: url.query(), body: body(of: request)) { return answered }
        guard method == "GET" else { return (200, Data("{}".utf8)) }
        if let body = read(path) { return (200, body) }
        NSLog("DebugBackend: no fixture for GET %@", path)
        return notFound
    }

    /// The file behind every fixture attachment: a one-page PDF.
    private static let mockAttachment: Data = {
        let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792))
        return renderer.pdfData { context in
            context.beginPage()
            ("Mock attachment: report.pdf" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: [.font: UIFont.systemFont(ofSize: 24)])
        }
    }()

    /// A request's body: URLSession hands a protocol the stream, not `httpBody`.
    private static func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }

    private static func ok(_ value: some Encodable) -> (Int, Data) {
        (200, (try? JSONEncoder().encode(value)) ?? Data("{}".utf8))
    }

    private static func encode(_ value: some Encodable) -> Data? { try? JSONEncoder().encode(value) }

    private static func read(_ path: String) -> Data? {
        switch path {
        case "providers": return encode(providers)
        case "models": return encode(GetTextGenerationModelsResponse(aiVendorModelList: [
            AIVendorModelList(aiVendor: .openai, modelsList: ["gpt-5.6-sol", "gpt-5.4-nano", "gpt-5.4-mini"]),
            AIVendorModelList(aiVendor: .claude, modelsList: ["claude-fable-5", "claude-haiku-5-5"]),
        ]))
        case "agents": return encode(GetCustomerAgentsResponse(agents: AgentFixtures.all))
        case "request-agents": return encode(requestAgents)
        case "conversations", "projects/conversations": return encode(GetCustomerConversationsResponse(conversations: conversations))
        case "conversations/pinned": return encode(GetPinnedConversationsResponse(conversations: conversations.filter(\.isPinned)))
        case "projects": return encode(GetProjectsResponse(projects: [startup]))
        case "instructions", "instructions/recent": return encode(GetCustomerInstructionListResponse(instructions: instructions + [PartFixtures.vc]))
        case "memories": return encode(GetMemoriesResponse(memories: memories))
        case "profile": return encode(CustomerProfileResponse(customerId: "mock-customer", name: "Ada Lovelace", email: "ada@example.com",
                                                             username: "ada", picture: nil, isDiscoverable: true))
        case "blocks": return Data(#"[{"customerId":"mock-blocked","username":"grace","name":"Grace Hopper","blockedAt":"2026-11-20T09:30:00Z"}]"#.utf8)
        case "shared-item/owner": return Data(#"{"ownerCustomerId":"mock-owner","ownerUsername":"ada","ownerName":"Ada Lovelace","canBlock":true,"canRemove":true,"alreadyReported":false}"#.utf8)
        case "conversation/shared": return encode([
            SearchUserResponse(customerId: "mock-grace", name: "Grace Hopper", username: "grace", picture: nil, role: "VIEW"),
            SearchUserResponse(customerId: "mock-alan", name: "Alan Turing", username: "alan", picture: nil, role: "EDIT"),
        ])
        case "embedding-keys": return encode(GetEmbeddingKeysResponse(statuses: [
            EmbeddingKeyStatus(vendor: EmbeddingVendor.openAI, isAPIKeyValid: true, status: APIKeyStatus.valid),
            EmbeddingKeyStatus(vendor: EmbeddingVendor.voyage, isAPIKeyValid: true, status: APIKeyStatus.valid),
            EmbeddingKeyStatus(vendor: EmbeddingVendor.huggingFace, isAPIKeyValid: false, status: APIKeyStatus.notSet),
        ]))
        case "embedding-models": return encode(GetEmbeddingModelsResponse(vendorModels: [
            EmbeddingVendorModels(vendor: EmbeddingVendor.openAI, models: ["text-embedding-3-small", "text-embedding-3-large"]),
            EmbeddingVendorModels(vendor: EmbeddingVendor.voyage, models: ["voyage-3.5", "voyage-3.5-lite"]),
        ]))
        case "usage/llm": return encode(llmUsage)
        case "usage/embedding": return encode(LlmUsageSummary(
            totalCostUsd: 0.0123,
            byVendor: [UsageByDim(vendor: "VOYAGE", model: nil, costUsd: 0.0123, totalTokens: 61_500, requestCount: 48)],
            byModel: [UsageByDim(vendor: "VOYAGE", model: "voyage-3.5", costUsd: 0.0123, totalTokens: 61_500, requestCount: 48)],
            byDay: [UsageByDay(date: "2026-12-10", costUsd: 0.0123, requestCount: 48)]
        ))
        case "usage/vector-db": return encode(VectorDbUsageSummary(breakdown: [
            VectorDbUsageSummary.Row(opType: "SEARCH", count: 212), VectorDbUsageSummary.Row(opType: "UPSERT", count: 48),
        ]))
        case "usage/web-search": return encode(EstimatedUsageSummary(totalCostUsd: 0.18, isEstimate: true, breakdown: [
            EstimatedUsageSummary.Row(key: "TAVILY", count: 36, costUsd: 0.18),
        ]))
        case "tools": return encode(ListCustomerToolsResponse(tools: [weatherTool]))
        case "tool-credentials": return encode(GetToolCredentialStatusListResponse(toolCredentialStatuses: [
            ToolCredentialStatus(toolType: "WEB_SEARCH", authType: "API_KEY", connected: true, connectedAt: "2026-11-02T10:00:00Z",
                                 settings: ["max_searches_per_turn": "5"]),
        ]))
        case "connectors": return encode(ListConnectorsResponse(connectors: [
            Connector(id: "mock-connector", kind: "mcp", label: "Linear", ref: "https://mcp.linear.app/mcp", toolCount: 22,
                      credentialRef: "LINEAR", connectedAt: "2026-11-21T15:00:00Z", cloud: true),
            Connector(id: "mock-connector-spec", kind: "openapi", label: "Stripe", ref: "https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json",
                      toolCount: 8, credentialRef: "STRIPE", connectedAt: "2026-12-02T09:00:00Z", cloud: false),
            Connector(id: "mock-local", kind: "local", label: "Playwright", ref: "npx -y @playwright/mcp@latest", toolCount: 21,
                      credentialRef: "", connectedAt: "2026-12-20T18:00:00Z", cloud: false, macs: [ConnectorMac(id: "mock-mac", name: "mbp-pro")],
                      local: LocalMcpServer(id: "mock-local", name: "Playwright", command: "npx", args: ["-y", "@playwright/mcp@latest"],
                                            toolsReportedAt: "2026-12-20T18:05:00Z")),
        ]))
        case "developer/api-keys": return encode(ListDeveloperApiKeysResponse(
            keys: [DeveloperApiKeySummary(keyId: "mock-key", name: "Build script", prefix: "ua_live_3f9c", createdAt: "2026-11-12T08:00:00Z",
                                          lastUsedAt: "2026-12-12T18:20:00Z", requests30d: 142, costUsd30d: 1.27, requestsAllTime: 388, costUsdAllTime: 3.91)],
            totals: DeveloperApiKeyUsage(requests30d: 142, costUsd30d: 1.27, requestsAllTime: 388, costUsdAllTime: 3.91)
        ))
        case "message/usage": return encode(AIUsageMetrics(inputTokens: 4819, outputTokens: 326, totalTokens: 5145, tokensReadFromCache: 2099, costUsd: 0.0205))
        case "conversation/learned-facts": return Data(#"{"status":"done","facts":[]}"#.utf8)
        default:
            if path.hasPrefix("memories/") { return memoryRead(String(path.dropFirst("memories/".count))) }
            return nil
        }
    }

    // MARK: The account

    private static let instructions = [
        InstructionResponse(id: "mock-instruction", version: 2, name: "General Purpose Assistant",
                            instruction: "Answer plainly and briefly. Cite sources for anything current.", icon: "🔍📋",
                            role: "OWNER", createdAt: "2026-11-18T09:00:00Z"),
        InstructionResponse(id: "mock-instruction-code", version: 1, name: "Code reviewer",
                            instruction: "Review the code for bugs first, then style. Quote the lines you mean.", icon: "🧑‍💻",
                            role: "OWNER", createdAt: "2026-11-25T14:30:00Z"),
        InstructionResponse(id: "mock-instruction-shared", version: 1, name: "Travel planner",
                            instruction: "Plan trips day by day, with travel times between stops.", icon: "🧳",
                            role: "VIEW", createdAt: "2026-12-01T11:00:00Z"),
    ]

    static let account = OnboardCustomerResponse(
        customerId: "mock-customer",
        aiConfigPreferences: AIConfigPreferences(
            preferredModels: [AIConfig(aiVendor: .openai, model: "gpt-5.6-sol"), AIConfig(aiVendor: .claude, model: "claude-fable-5")],
            embeddingModel: "voyage-3.5",
            embeddingModelConversations: "voyage-3.5",
            embeddingModelNotes: "voyage-3.5",
            memoryLearnFromChats: true,
            memoryLearnFromNotes: true,
            memoryUseInReplies: true,
            indexChats: true,
            embeddingModelChosenAt: "2026-11-02T10:00:00Z"
        ),
        aiVendorAPIKeyStatusList: [
            AIVendorAPIKeyStatus(aiVendor: "OPENAI", isAPIKeyValid: true, status: APIKeyStatus.valid, selectedModel: "gpt-5.4-nano", priority: 1),
            AIVendorAPIKeyStatus(aiVendor: "CLAUDE", isAPIKeyValid: true, status: APIKeyStatus.valid, selectedModel: "claude-haiku-5-5", priority: 2),
            AIVendorAPIKeyStatus(aiVendor: "GEMINI", isAPIKeyValid: false, status: APIKeyStatus.notSet),
        ],
        customerInstructions: instructions,
        customerName: "Ada Lovelace",
        vectorDBConfigStatusList: [VectorDBConfigStatus(vendor: "ZILLIZ", isConfigValid: true, status: "PRESENT")],
        cacheVersions: [:],
        onboardingCompleted: true,
        aiDataConsentRequired: false,
        aiDataConsentAt: "2026-11-02T10:00:00Z"
    )

    private static let providers = ProviderCatalogResponse(providers: [
        ProviderInfo(id: "openai", displayName: "OpenAI", native: true,
                     models: [ProviderModelInfo(name: "gpt-5.6-sol", supportsTools: true), ProviderModelInfo(name: "gpt-5.4-nano", supportsTools: true)]),
        ProviderInfo(id: "anthropic", displayName: "Anthropic", native: true,
                     models: [ProviderModelInfo(name: "claude-fable-5", supportsTools: true), ProviderModelInfo(name: "claude-haiku-5-5", supportsTools: true)]),
        ProviderInfo(id: "gemini", displayName: "Google Gemini", native: true,
                     models: [ProviderModelInfo(name: "gemini-3-pro", supportsTools: true)]),
        ProviderInfo(id: "xai", displayName: "xAI", native: false,
                     models: [ProviderModelInfo(name: "grok-4.3", supportsTools: true)]),
    ])

    private static let requestAgents = GetCustomerRequestAgentsResponse(entries: [
        CustomerRequestAgentStatus(requestType: "CONVERSATION_TITLE", displayName: "Conversation titles", platformAgentName: nil),
        CustomerRequestAgentStatus(requestType: "MEMORY_EXTRACTION", displayName: "Learning memories", platformAgentName: "Memory"),
    ])

    // MARK: History

    private static let startup = Project(projectId: "mock-project", name: "Startup", createdAt: "2026-11-10T09:00:00Z", updatedAt: "2026-12-12T09:00:00Z")

    private static let conversations = [
        ConversationSummary(conversationId: "mock-pinned", title: "Lisbon trip, day by day", createdAt: "2026-12-02T08:00:00Z",
                            updatedAt: "2026-12-14T19:00:00Z", pinnedAt: "2026-12-03T08:00:00Z", vendors: ["OPENAI"]),
        ConversationSummary(conversationId: "mock", title: "Sorting algorithms compared", createdAt: "2026-12-14T10:00:00Z",
                            updatedAt: "2026-12-15T09:30:00Z", vendors: ["OPENAI", "CLAUDE"]),
        ConversationSummary(conversationId: "mock-unread", title: "Fence-painting quote email", createdAt: "2026-12-13T16:00:00Z",
                            updatedAt: "2026-12-15T08:10:00Z", vendors: ["OPENAI"], unread: true),
        ConversationSummary(conversationId: "mock-fork", title: "Sorting algorithms, in Swift", createdAt: "2026-12-14T11:00:00Z",
                            updatedAt: "2026-12-14T11:20:00Z", vendors: ["CLAUDE"], parentConversationId: "mock"),
        ConversationSummary(conversationId: "mock-project-chat", title: "Pitch deck outline", createdAt: "2026-12-11T09:00:00Z",
                            updatedAt: "2026-12-12T09:00:00Z", vendors: ["OPENAI", "CLAUDE"], projectId: "mock-project", projectName: "Startup"),
        ConversationSummary(conversationId: "mock-untitled", createdAt: "2026-12-09T07:00:00Z", updatedAt: "2026-12-09T07:05:00Z", vendors: ["OPENAI"]),
    ]

    // MARK: Memory

    private static let memories = [
        CustomerMemory(memoryId: "MEM#mock-short", text: "Prefers short answers, with the conclusion first.", kind: .core,
                       category: "Preferences", sourceType: "CONVERSATION", sourceId: "mock",
                       createdAt: "2026-11-20T10:00:00Z", updatedAt: "2026-12-14T10:05:00Z",
                       version: 2, hitCount: 14, lastUsedAt: "2026-12-15T09:30:00Z"),
        CustomerMemory(memoryId: "MEM#mock-languages", text: "Writes Swift and TypeScript at work.", kind: .core,
                       category: "Work", createdAt: "2026-11-21T10:00:00Z", updatedAt: "2026-11-21T10:00:00Z",
                       hitCount: 6, lastUsedAt: "2026-12-12T18:00:00Z"),
        CustomerMemory(memoryId: "MEM#mock-sorting", text: "Compared quicksort and merge sort for a Python interview.", kind: .episodic,
                       sourceType: "CONVERSATION", sourceId: "mock",
                       createdAt: "2026-12-14T10:05:00Z", updatedAt: "2026-12-14T10:05:00Z"),
        CustomerMemory(memoryId: "MEM#mock-pitch", text: "The seed pitch is due on Friday.", kind: .episodic,
                       createdAt: "2026-12-11T09:10:00Z", updatedAt: "2026-12-11T09:10:00Z",
                       placements: [MemoryPlacement(projectId: "mock-project", kind: .core)], hitCount: 2, lastUsedAt: "2026-12-12T09:00:00Z"),
    ]

    private static func memoryRead(_ rest: String) -> Data? {
        let parts = rest.split(separator: "/", maxSplits: 1).map(String.init)
        guard let memory = memories.first(where: { $0.memoryId == parts.first }) else { return nil }
        if parts.count == 1 {
            let created = MemoryChange(changeId: "mock-change-1", type: "CREATED", createdAt: "2026-11-20T10:00:00Z", version: 1,
                                       text: "Prefers short answers.", sourceType: "CONVERSATION", conversationId: "mock",
                                       conversationTitle: "Sorting algorithms compared", conversationAvailable: true,
                                       youSaid: "Keep it short, please.")
            let updated = MemoryChange(changeId: "mock-change-2", type: "UPDATED", createdAt: "2026-12-14T10:05:00Z", version: 2,
                                       text: memory.text, previousText: "Prefers short answers.", sourceType: "CONVERSATION",
                                       conversationId: "mock", reason: "Asked for the conclusion first, twice.",
                                       conversationTitle: "Sorting algorithms compared", conversationAvailable: true)
            return encode(MemoryDetail(memory: memory, versions: [updated, created], changes: [updated, created]))
        }
        if parts[1] == "usage" {
            return encode(MemoryUsagePage(items: [
                MemoryUsage(conversationId: "mock", messageId: "m1", usedAt: "2026-12-15T09:30:00Z", how: "CORE",
                            conversationTitle: "Sorting algorithms compared", conversationAvailable: true),
            ], nextCursor: nil, total: 1))
        }
        return nil
    }

    // MARK: Settings

    private static let llmUsage = LlmUsageSummary(
        totalCostUsd: 4.82,
        byVendor: [
            UsageByDim(vendor: "OPENAI", model: nil, costUsd: 3.10, totalTokens: 1_204_000, inputTokens: 1_020_000, outputTokens: 184_000, requestCount: 212),
            UsageByDim(vendor: "CLAUDE", model: nil, costUsd: 1.72, totalTokens: 402_000, inputTokens: 350_000, outputTokens: 52_000, requestCount: 88),
        ],
        byModel: [
            UsageByDim(vendor: "OPENAI", model: "gpt-5.6-sol", costUsd: 2.95, totalTokens: 980_000, requestCount: 140),
            UsageByDim(vendor: "OPENAI", model: "gpt-5.4-nano", costUsd: 0.15, totalTokens: 224_000, requestCount: 72),
            UsageByDim(vendor: "CLAUDE", model: "claude-fable-5", costUsd: 1.72, totalTokens: 402_000, requestCount: 88),
        ],
        byDay: [
            UsageByDay(date: "2026-12-12", costUsd: 1.20, requestCount: 80),
            UsageByDay(date: "2026-12-13", costUsd: 2.02, requestCount: 131),
            UsageByDay(date: "2026-12-14", costUsd: 1.60, requestCount: 89),
        ]
    )

    private static let weatherTool = CustomerTool(
        name: "get_weather",
        description: "Today's forecast for a city.",
        parameters: #"{"type":"object","properties":{"city":{"type":"string","description":"The city"}},"required":["city"]}"#,
        provider: "http",
        request: #"{"method":"GET","url":"https://api.example.com/weather","query":{"q":"{{city}}"}}"#,
        credentialRef: "",
        responseTransform: "",
        status: .active,
        version: 3,
        origin: "manual",
        lastDryRunAt: "2026-12-01T10:00:00Z",
        createdAt: "2026-11-28T10:00:00Z",
        updatedAt: "2026-12-01T10:00:00Z"
    )
}
#endif
