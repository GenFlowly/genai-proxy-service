import Foundation

// MARK: - Usage & Cost (getUsageService.ts)

struct UsageByDim: Codable, Equatable, Identifiable {
    var vendor: String
    var model: String?
    var costUsd: Double
    var totalTokens: Int?
    var inputTokens: Int?
    var outputTokens: Int?
    var cacheReadTokens: Int?
    var cacheWriteTokens: Int?
    var requestCount: Int
    var id: String { vendor + "/" + (model ?? "") }
}

/// One UTC day's totals; days with no usage are left out.
struct UsageByDay: Codable, Equatable {
    var date: String
    var costUsd: Double
    var requestCount: Int
}

/// Totals for the LLM and embedding pages.
struct LlmUsageSummary: Codable, Equatable {
    var totalCostUsd: Double
    var byVendor: [UsageByDim]
    var byModel: [UsageByDim]
    /// Absent from servers older than the per-day series.
    var byDay: [UsageByDay]?
}

/// Web Search totals: priced from an admin rate card, never a real vendor bill.
struct EstimatedUsageSummary: Codable, Equatable {
    struct Row: Codable, Equatable, Identifiable {
        var key: String
        var count: Int
        var costUsd: Double
        var id: String { key }
    }
    var totalCostUsd: Double
    var isEstimate: Bool?
    var breakdown: [Row]
}

/// Vector DB totals: raw operation counts only, no cost field exists.
struct VectorDbUsageSummary: Codable, Equatable {
    struct Row: Codable, Equatable, Identifiable {
        var opType: String
        var count: Int
        var id: String { opType }
    }
    var breakdown: [Row]
}

// MARK: - Tools & credentials (customerToolsService.ts)

enum CustomerToolStatus: String, Codable {
    case draft, active, disabled
}

struct CustomerTool: Codable, Equatable, Identifiable {
    var name: String
    var description: String
    /// JSON strings, exactly as they are stored.
    var parameters: String
    var provider: String?
    var request: String
    var credentialRef: String
    var responseTransform: String
    var status: CustomerToolStatus
    var version: Int?
    var origin: String?
    var originRef: String?
    /// ISO-8601, when the server last recorded a passing dry run of this definition; empty before one.
    var lastDryRunAt: String?
    /// An MCP connector's approved tools (JSON: `[{name, description, inputSchema}]`); empty for others.
    var discoveredTools: String?
    var createdAt: String?
    var updatedAt: String?
    var id: String { name }
}

struct UpsertCustomerToolRequest: Codable, Equatable {
    var name: String
    var description: String
    var parameters: String
    var provider: String
    var request: String
    var credentialRef: String
    var responseTransform: String
    var status: CustomerToolStatus
    var origin: String
    var originRef: String
    var lastDryRunAt: String
    /// An MCP connector's approved tools; a save without them would drop them. Left out of an
    /// HTTP tool's request.
    var discoveredTools: String? = nil
}

struct ListCustomerToolsResponse: Codable { var tools: [CustomerTool] }

/// The request the platform resolved and sent, per the dry run.
struct DryRunResolvedRequest: Equatable {
    var method: String
    var url: String
    var headers: [(key: String, value: String)]
    var query: [(key: String, value: String)]
    var body: JSONValue?

    static func == (lhs: DryRunResolvedRequest, rhs: DryRunResolvedRequest) -> Bool {
        lhs.method == rhs.method && lhs.url == rhs.url
    }
}

/// Field names are the runtime's, so the editor reads the runtime's payload.
struct DryRunResult: Equatable {
    var ok: Bool
    var request: DryRunResolvedRequest?
    var statusCode: Int?
    var responseBody: String?
    var truncated: Bool
    var modelSees: String?
    var error: String?

    init(json: JSONValue) {
        ok = json["ok"]?.boolean ?? false
        if let request = json["request"], request.pairs != nil {
            self.request = DryRunResolvedRequest(
                method: request["method"]?.string ?? "",
                url: request["url"]?.string ?? "",
                headers: Self.pairs(request["headers"]),
                query: Self.pairs(request["query"]),
                body: request["body"]
            )
        }
        statusCode = json["response"]?["status_code"]?.int
        responseBody = json["response"]?["body"]?.string
        truncated = json["response"]?["truncated"]?.boolean ?? false
        modelSees = json["model_sees"]?.string
        error = json["error"]?.string.map { _ in serverMessageText(ServerMessage(json: json)) }
    }

    private static func pairs(_ value: JSONValue?) -> [(key: String, value: String)] {
        (value?.pairs ?? []).map { (key: $0.0, value: $0.1.string ?? $0.1.jsonString) }
    }
}

struct ToolCredentialStatus: Codable, Equatable, Identifiable {
    var toolType: String
    var authType: String?
    var connected: Bool
    var connectedAt: String?
    /// Non-secret per-tool config, e.g. WEB_SEARCH's `max_searches_per_turn`.
    var settings: [String: String]?
    /// Where a connector's key may be sent; nil for a key without a list, or a built-in tool's.
    var addresses: [String]?
    var savedAt: String?
    var id: String { toolType }
}

extension ToolCredentialStatus: KeyStatus {
    static let kind = ChangeOrder.Key.Kind.tool
    var key: ChangeOrder.Key { .tool(toolType) }
    var isKeyStored: Bool { connected }
}

/// What is saved under a name for the address of a call: a key that goes there, one that goes only to
/// other addresses and has to be typed again, or none.
enum KeyState: Equatable {
    case saved, elsewhere, none

    /// A key's addresses say so where it has them; `connected` is about the connectors that use it already.
    static func of(_ ref: String, for url: String, in statuses: [ToolCredentialStatus]) -> KeyState {
        guard !ref.isEmpty, let status = statuses.first(where: { $0.toolType == ref }) else { return .none }
        guard let addresses = status.addresses else { return status.connected ? .saved : .none }
        if let address = KeyAddress.of(url.trimmingCharacters(in: .whitespacesAndNewlines)), addresses.contains(address) { return .saved }
        return addresses.isEmpty ? .none : .elsewhere
    }
}

struct GetToolCredentialStatusListResponse: Codable { var toolCredentialStatuses: [ToolCredentialStatus] }

/// What to store. `ToolsService.storeCredentials` seals `credentials` on the device, so the
/// values are never sent as they are.
struct StoreToolCredentialsRequest {
    var toolType: String
    var authType: String
    /// Omit to update settings only; stored credentials are left untouched.
    var credentials: [String: String]?
    /// Omit to update credentials only; stored settings are left untouched.
    var settings: [String: String]?
    /// Where a connector's key was typed for: it is sent to no other address.
    var addresses: [String]?

    var sets: [ChangeOrder.Key] {
        (credentials == nil ? [] : [.tool(toolType)]) + (settings == nil ? [] : [.toolSettings(toolType)])
    }
}

/// A key as it is sent to be stored.
protocol SealedKeyBody: Encodable {
    /// The `savedAt` of the stored key that this one may replace. Without it, it replaces any.
    var knownSavedAt: String? { get set }
}

/// `POST /api/v1/tool-credentials`, as sent.
struct StoreToolCredentialsBody: SealedKeyBody {
    var toolType: String
    var authType: String
    var sealed: SealedCredential?
    var settings: [String: String]?
    var addresses: [String]?
    var knownSavedAt: String?
}

extension StoreToolCredentialsBody {
    init(_ request: StoreToolCredentialsRequest, sealed: SealedCredential?, takesAddresses: Bool) {
        self.init(toolType: request.toolType, authType: request.authType, sealed: sealed, settings: request.settings)
        guard takesAddresses, sealed != nil, let typed = request.addresses else { return }
        // One that isn't an address goes as it is, so that the refusal names it.
        addresses = typed.map { KeyAddress.of($0) ?? $0 }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }
}

struct StoreToolCredentialsResponse: Codable { var toolCredentialStatus: ToolCredentialStatus }

// MARK: - Connectors (connectorsService.ts)

struct Connector: Codable, Equatable, Identifiable {
    var id: String
    var kind: String            // openapi | mcp | local
    var label: String
    /// The spec or server address, or a Mac-run server's command line.
    var ref: String
    var toolCount: Int
    var credentialRef: String?
    var connectedAt: String?
    /// Works in the cloud: its key is stored there, or it needs none. Never for a Mac-run server.
    /// Nil from a server that doesn't say, so the page works it out from the stored keys.
    var cloud: Bool?
    /// The Macs it works on: for a Mac-run server, those holding all its secrets.
    var macs: [ConnectorMac] = []
    /// For kind "local": the server on the Mac.
    var local: LocalMcpServer?
    /// The addresses its requests go to, as the cloud reads them (KeyAddress).
    var addresses: [String] = []

    var runsOnMac: Bool { kind == "local" }

    /// `cloud`, or from a server that doesn't say: its key is stored, or it needs none.
    func isInCloud(_ statuses: [ToolCredentialStatus]) -> Bool {
        if let cloud { return cloud }
        if runsOnMac { return false }
        let ref = credentialRef ?? ""
        return ref.isEmpty || statuses.contains { $0.toolType == ref && $0.connected }
    }

    /// Works neither in the cloud nor on any Mac.
    func isConnectedNowhere(_ statuses: [ToolCredentialStatus]) -> Bool {
        !isInCloud(statuses) && macs.isEmpty
    }

    /// A remote connector connected nowhere: its key can be added from here.
    func needsKey(_ statuses: [ToolCredentialStatus]) -> Bool {
        !runsOnMac && isConnectedNowhere(statuses)
    }

    /// The connectors at other addresses that use the same key: a new one is sent there only if the person says so.
    func keySharers(in connectors: [Connector]) -> [Connector] {
        connectors.filter { other in
            other.credentialRef == credentialRef && other.addresses.contains { !addresses.contains($0) }
        }
    }

    /// The name for a new connector's key: the suggested one, or its first free variant where a
    /// connector at another address has that one, whose key would be replaced.
    static func freeCredentialRef(_ suggested: String, for url: String, in connectors: [Connector]) -> String {
        let goesTo = KeyAddress.of(url)
        func taken(_ ref: String) -> Bool {
            connectors.contains { $0.credentialRef == ref && $0.addresses.contains { $0 != goesTo } }
        }
        var ref = suggested
        var next = 2
        while !ref.isEmpty, taken(ref) {
            ref = "\(suggested)_\(next)"
            next += 1
        }
        return ref
    }
}

extension Connector {
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        kind = try container.decode(String.self, forKey: .kind)
        label = try container.decode(String.self, forKey: .label)
        ref = try container.decode(String.self, forKey: .ref)
        toolCount = try container.decode(Int.self, forKey: .toolCount)
        credentialRef = try container.decodeIfPresent(String.self, forKey: .credentialRef)
        connectedAt = try container.decodeIfPresent(String.self, forKey: .connectedAt)
        cloud = try container.decodeIfPresent(Bool.self, forKey: .cloud)
        macs = try container.decodeIfPresent([ConnectorMac].self, forKey: .macs) ?? []
        local = try container.decodeIfPresent(LocalMcpServer.self, forKey: .local)
        addresses = try container.decodeIfPresent([String].self, forKey: .addresses) ?? []
    }
}

struct ConnectorMac: Codable, Equatable, Identifiable {
    var id: String
    var name: String
}

/// An MCP server that runs on a Mac, started there with `command` and `args`. Its secrets'
/// values stay on that Mac; only their names come here.
struct LocalMcpServer: Codable, Equatable {
    var id: String
    var name: String
    var command: String
    var args: [String]
    var secretNames: [String]
    var toolsReportedAt: String?

    init(id: String, name: String, command: String, args: [String] = [], secretNames: [String] = [], toolsReportedAt: String? = nil) {
        self.id = id
        self.name = name
        self.command = command
        self.args = args
        self.secretNames = secretNames
        self.toolsReportedAt = toolsReportedAt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        command = try container.decode(String.self, forKey: .command)
        args = try container.decodeIfPresent([String].self, forKey: .args) ?? []
        secretNames = try container.decodeIfPresent([String].self, forKey: .secretNames) ?? []
        toolsReportedAt = try container.decodeIfPresent(String.self, forKey: .toolsReportedAt)
    }
}

struct ListConnectorsResponse: Codable { var connectors: [Connector] }

// MARK: - Embedding keys / models (embeddingKeysService.ts)

enum EmbeddingVendor {
    static let openAI = "OPENAI"
    static let voyage = "VOYAGE"
    static let huggingFace = "HUGGINGFACE"

    /// What the pages call its key.
    @MainActor static func keyLabel(_ vendor: String) -> String {
        switch vendor {
        case voyage: L("settingsPage.embeddingKeysSettings.voyageLabel")
        case huggingFace: L("settingsPage.embeddingKeysSettings.huggingFaceLabel")
        default: ProviderCatalog.shared.displayName(for: vendor)
        }
    }
}

struct EmbeddingKeyStatus: Codable, Equatable, Identifiable {
    var vendor: String
    var isAPIKeyValid: Bool
    var status: String
    var updateSuccessful: Bool?
    /// Why the key was refused or can't be used, as a server message code, and its params.
    var code: String?
    var params: [String: String]?
    var savedAt: String?
    var id: String { vendor }
    var isSet: Bool { status == APIKeyStatus.valid || isAPIKeyValid }
}

extension EmbeddingKeyStatus: KeyStatus {
    static let kind = ChangeOrder.Key.Kind.embedding
    var key: ChangeOrder.Key { .embedding(vendor) }
    var isKeyStored: Bool { status != APIKeyStatus.notSet }
}

struct GetEmbeddingKeysResponse: Codable { var statuses: [EmbeddingKeyStatus] }

struct StoreEmbeddingKeyRequest: Codable { var vendor: String; var apiKey: String }
/// `POST /store-embedding-key` as sent: the key sealed on this device in place of `apiKey` (UA-635).
struct StoreEmbeddingKeyBody: SealedKeyBody { var vendor: String; var sealed: SealedCredential; var knownSavedAt: String? }
struct StoreEmbeddingKeyResponse: Codable { var keyStatus: EmbeddingKeyStatus }

struct EmbeddingVendorModels: Codable, Equatable { var vendor: String; var models: [String] }
struct GetEmbeddingModelsResponse: Codable { var vendorModels: [EmbeddingVendorModels] }

// MARK: - Request-agent mapping (requestAgentsService.ts)

struct CustomerRequestAgentEntry: Codable, Equatable {
    var scope: String?
    var requestType: String
    var mapKey: String?
    var graphId: String
    var enabled: Bool
    var updatedAt: String?
    /// The model that the account's own agent names and its vendor no longer has, and the one that runs instead.
    var missingModel: MissingModel?
}

struct MissingModel: Codable, Equatable {
    var aiVendor: String
    var model: String
    var runsOn: String
}

struct CustomerRequestAgentStatus: Codable, Equatable, Identifiable {
    var requestType: String
    /// Human-readable action name from the backend RequestType registry.
    var displayName: String?
    var templateVariables: [String]?
    /// This account's own override, when one is set.
    var entry: CustomerRequestAgentEntry?
    /// Name of the agent serving this action absent an override (nil = built-in prompts).
    var platformAgentName: String?
    var id: String { requestType }
}

struct GetCustomerRequestAgentsResponse: Codable, Equatable { var entries: [CustomerRequestAgentStatus] }

// MARK: - Devices (devices.models.ts, UA-636)

/// A Mac signed in to the account, as `GET /api/v1/devices` lists it. `current` marks the Mac the
/// web page runs in; from a phone it is never true.
nonisolated struct CustomerDevice: Codable, Equatable, Identifiable {
    var id: String
    var name: String
    var appVersion: String
    /// UTC instants, ISO-8601.
    var registeredAt: String
    var lastSeenAt: String?
    var revokedAt: String?
    var current: Bool?

    var isRevoked: Bool { revokedAt?.isEmpty == false }
}

nonisolated struct ListDevicesResponse: Codable {
    var devices: [CustomerDevice]
}
