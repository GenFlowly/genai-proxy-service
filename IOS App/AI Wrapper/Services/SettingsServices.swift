import Foundation

/// The server's own message when a validation failure came back with one.
private func serverMessage(_ error: Error, fallback: String) -> String {
    guard let apiError = error as? APIError else { return fallback }
    let shown = serverMessageText(apiError.body.flatMap(ServerMessage.init(body:)))
    if !shown.isEmpty { return shown }
    return apiError.message.isEmpty ? fallback : apiError.message
}

/// Thrown with the message the server (or the web's fallback) gives the user.
struct UserFacingError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// Cost & usage summaries over a date range (getUsageService.ts). A 404 means the
/// category's instrumentation hasn't shipped: nil, not an error.
enum UsageService {
    private static func fetch<T: Decodable>(_ url: URL, token: String, as type: T.Type) async throws -> T? {
        do {
            return try await APIClient.requestJSON(url, token: token, as: type)
        } catch let error as APIError where error.status == 404 {
            return nil
        }
    }

    static func getLlmUsage(token: String, from: String, to: String) async throws -> LlmUsageSummary {
        guard let summary = try await fetch(Endpoints.usageLlm(from: from, to: to), token: token, as: LlmUsageSummary.self) else {
            throw UserFacingError(message: "Get LLM usage failed: unexpected 404")
        }
        return summary
    }

    static func getEmbeddingUsage(token: String, from: String, to: String) async throws -> LlmUsageSummary? {
        try await fetch(Endpoints.usageEmbedding(from: from, to: to), token: token, as: LlmUsageSummary.self)
    }

    static func getVectorDbUsage(token: String, from: String, to: String) async throws -> VectorDbUsageSummary? {
        try await fetch(Endpoints.usageVectorDb(from: from, to: to), token: token, as: VectorDbUsageSummary.self)
    }

    static func getWebSearchUsage(token: String, from: String, to: String) async throws -> EstimatedUsageSummary? {
        try await fetch(Endpoints.usageWebSearch(from: from, to: to), token: token, as: EstimatedUsageSummary.self)
    }
}

/// A save or removal of a key. What it throws tells in the app's own words why it failed: `own` when the server doesn't.
func changingKey<Answer>(_ own: (APIError) -> String, typed: [String: String] = [:], _ change: () async throws -> Answer) async throws -> Answer {
    do {
        return try await change()
    } catch let error as APIError {
        ToolsService.forgetSealingKey()
        throw UserFacingError(message: error.keyFailure(own(error), typed: typed))
    } catch is DecodingError {
        ToolsService.forgetSealingKey()
        throw UserFacingError(message: APIClient.answerLost().message)
    }
}

/// Built-in + custom tools and their stored credentials (customerToolsService.ts).
enum ToolsService {
    fileprivate static func storedTools(token: String) async throws -> [CustomerTool] {
        try await APIClient.requestJSON(Endpoints.customerTools, token: token, as: ListCustomerToolsResponse.self).tools
    }

    static func listTools(token: String) async throws -> [CustomerTool] {
        do {
            return try await storedTools(token: token)
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.toolsSettings.loadErrorToast")))
        }
    }

    static func getTool(token: String, name: String) async throws -> CustomerTool {
        try await APIClient.requestJSON(Endpoints.customerTool(name), token: token, as: CustomerTool.self)
    }

    /// Create or replace a tool. The server bumps `version` and refuses `active` until a
    /// dry run has recorded a `lastDryRunAt`.
    static func saveTool(token: String, request: UpsertCustomerToolRequest) async throws -> CustomerTool {
        do {
            return try await APIClient.requestJSON(Endpoints.customerTools, method: .post, token: token, body: request, as: CustomerTool.self)
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.toolsSettings.saveErrorToast")))
        }
    }

    static func deleteTool(token: String, name: String) async throws {
        do {
            _ = try await APIClient.request(Endpoints.customerTool(name), method: .delete, token: token)
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.toolsSettings.deleteErrorToast")))
        }
    }

    /// The dry run's body. With no `tool`, the server tests the stored row of that name.
    struct DryRunBody: Encodable {
        let tool: UpsertCustomerToolRequest?
        let args: [String: JSONEncodableValue]
    }

    /// One real call with sample arguments, so a retry would repeat it. A nil `tool` tests the
    /// stored row: how an MCP connector is tested, as the server it was connected as.
    static func dryRun(token: String, name: String, tool: UpsertCustomerToolRequest?, args: [String: JSONEncodableValue]) async throws -> DryRunResult {
        do {
            let (data, _) = try await APIClient.request(Endpoints.customerToolDryRun(name), method: .post, token: token, body: DryRunBody(tool: tool, args: args), retries: 0)
            guard let json = JSONValue.parse(data) else { throw UserFacingError(message: L("settingsPage.toolsSettings.dryRunErrorToast")) }
            return DryRunResult(json: json)
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.toolsSettings.dryRunErrorToast")))
        }
    }

    static func getCredentialStatuses(token: String) async throws -> [ToolCredentialStatus] {
        let changes = APIClient.transport.changes
        let account = changes.author.account
        return try await changes.keyVersions.list(of: account) {
            try await APIClient.requestJSON(Endpoints.toolCredentials, token: token, as: GetToolCredentialStatusListResponse.self).toolCredentialStatuses
        }
    }

    /// Asked for once a session: it changes only when the cloud's key is rotated.
    private static var sealingKey: SealingKey?

    static func getSealingKey(token: String) async throws -> SealingKey {
        if let sealingKey { return sealingKey }
        let key = try await APIClient.requestJSON(Endpoints.toolCredentialsSealingKey, token: token, as: SealingKey.self)
        sealingKey = key
        return key
    }

    /// A refused save may mean a rotated key: the next save asks for the current one.
    static func forgetSealingKey() {
        sealingKey = nil
    }

    /// Sends a key that was sealed here. The first try replaces whatever is stored, as it was typed just now. By the time of
    /// a later one another key may have been saved elsewhere: it replaces only the key that was stored before, where the
    /// cloud takes that, or the very same sealed key. `name` is what the page calls the key, for the person to read.
    static func storeSealed<Answer: Decodable>(
        _ body: some SealedKeyBody, to url: URL, token: String, safeToRepeat: RepeatRule.SafeChange, change: Change, name: String, as type: Answer.Type
    ) async throws -> Answer {
        var repeated = body
        let takesKnownSavedAt = sealingKey?.takesKnownSavedAt == true
        if takesKnownSavedAt { repeated.knownSavedAt = change.knownSavedAt }
        // Until `Change.isStored`, for an answer that says which one it is.
        func leavesKeyUnknown() { if takesKnownSavedAt { change.leavesKeyUnknown() } }
        do {
            let answer = try await APIClient.requestJSON(url, method: .post, token: token, body: body, repeatBody: repeated, safeToRepeat: safeToRepeat, change: change, as: type)
            leavesKeyUnknown()
            return answer
        } catch {
            if !error.isReplaced { leavesKeyUnknown() }
            if error.isKeyChangedMeanwhile { throw UserFacingError(message: L("common.keyChangedElsewhere", ["name": name])) }
            throw error
        }
    }

    /// `text` sealed for the account under `aad(customerId)` (UA-635: an LLM key, an embedding key or
    /// the vector database document). Without a signed-in account nothing can be sealed.
    static func sealForAccount(text: String, customerId: String?, token: String, aad: (String) -> Data) async throws -> SealedCredential {
        guard let customerId, !customerId.isEmpty else { throw UserFacingError(message: L("settingsPage.connectorsSettings.loginFirstToast")) }
        return try CredentialSealing.seal(text: text, aad: aad(customerId), with: try await getSealingKey(token: token))
    }

    /// The credentials are sealed here for this account and tool, and only the sealed value is
    /// sent. A settings-only request sends no credentials at all. `change` is the save when it began earlier.
    @discardableResult
    static func storeCredentials(token: String, customerId: String?, request: StoreToolCredentialsRequest, name: String, change: Change? = nil) async throws -> ToolCredentialStatus {
        let change = change ?? .ofKeys(request.sets)
        let typed = request.addresses.map { ["address": $0.joined(separator: ", ")] } ?? [:]
        return try await changingKey({ _ in L("settingsPage.toolsSettings.credentialErrorToast") }, typed: typed) {
            var sealed: SealedCredential?
            var takesAddresses = false
            if let credentials = request.credentials {
                guard let customerId, !customerId.isEmpty else { throw UserFacingError(message: L("settingsPage.connectorsSettings.loginFirstToast")) }
                let key = try await getSealingKey(token: token)
                sealed = try CredentialSealing.seal(credentials, customerId: customerId, toolType: request.toolType, with: key)
                takesAddresses = key.takesAddresses == true
            }
            let body = StoreToolCredentialsBody(request, sealed: sealed, takesAddresses: takesAddresses)
            let status = try await storeSealed(body, to: Endpoints.toolCredentials, token: token, safeToRepeat: .providerKey, change: change, name: name, as: StoreToolCredentialsResponse.self).toolCredentialStatus
            change.isStored(status)
            return status
        }
    }

    static func deleteCredentials(token: String, toolType: String) async throws -> KeyRemoval {
        try await changingKey { _ in L("settingsPage.toolsSettings.builtInGenericError") } _: {
            try await .of {
                _ = try await APIClient.request(
                    Endpoints.toolCredential(toolType), method: .delete, token: token, safeToRepeat: .providerKey,
                    change: .ofKeys([.tool(toolType), .toolSettings(toolType)], isRemoved: true)
                )
            }
        }
    }
}

/// A value of a type the model would supply for a tool argument (string, number, bool).
enum JSONEncodableValue: Encodable {
    case string(String)
    case number(Double)
    case bool(Bool)

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        }
    }
}

/// OpenAPI / MCP connectors (connectorsService.ts). Previews and discovery reach someone
/// else's server, so they never retry. Operations and tools are kept as the server's own
/// JSON and sent back untouched.
enum ConnectorsService {
    static let mcpCredentialKey = "token"
    static let defaultSpecCredentialKey = "api_key"

    /// The key is filed under the names the connector's calls read it by, so a changed key replaces the old one everywhere
    /// it was used. The save begins before those names are asked for: a newer one mustn't be undone by it.
    static func storeKey(_ key: String, for connector: Connector, alsoFor others: [Connector] = [], token: String, customerId: String?) async throws {
        guard let ref = connector.credentialRef, !ref.isEmpty else { return }
        let change = Change.ofKeys([.tool(ref)])
        let isMcp = connector.kind == "mcp"
        let tools = try await changingKey { _ in L("settingsPage.toolsSettings.credentialErrorToast") } _: { try await ToolsService.storedTools(token: token) }
        let rows = tools.filter { isMcp ? $0.name == connector.id : $0.originRef == connector.ref }
        let found = ToolRules.credentialKeys(rows.map(\.request))
        let names = found.isEmpty ? [isMcp ? mcpCredentialKey : defaultSpecCredentialKey] : found
        try await ToolsService.storeCredentials(token: token, customerId: customerId, request: StoreToolCredentialsRequest(
            toolType: ref,
            authType: "api_key",
            credentials: Dictionary(uniqueKeysWithValues: names.map { ($0, key) }),
            addresses: connector.addresses.isEmpty ? nil : connector.addresses + others.flatMap(\.addresses)
        ), name: connector.label, change: change)
    }

    /// What a page calls the key that is filed under `ref`: the connector that has it, the name typed for it, or where it goes.
    static func keyName(of ref: String, typed: String, address: String, in connectors: [Connector]) -> String {
        if let label = connectors.first(where: { $0.credentialRef == ref })?.label, !label.isEmpty { return label }
        let typed = typed.trimmingCharacters(in: .whitespaces)
        return typed.isEmpty ? Spoken.host(address) : typed
    }

    static func listConnectors(token: String) async throws -> [Connector] {
        do {
            return try await APIClient.requestJSON(Endpoints.connectors, token: token, as: ListConnectorsResponse.self).connectors
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.connectorsSettings.loadErrorToast")))
        }
    }

    static func disconnect(token: String, id: String) async throws {
        do {
            _ = try await APIClient.request(Endpoints.connector(id), method: .delete, token: token)
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.connectorsSettings.disconnectErrorToast")))
        }
    }

    static func previewSpec(token: String, specUrl: String, credentialRef: String) async throws -> JSONValue {
        struct Body: Encodable { let specUrl: String; let credentialRef: String }
        do {
            let (data, _) = try await APIClient.request(Endpoints.connectorOpenApiPreview, method: .post, token: token, body: Body(specUrl: specUrl, credentialRef: credentialRef), retries: 0, safeToRepeat: .check)
            guard let json = JSONValue.parse(data) else { throw UserFacingError(message: L("settingsPage.connectorsSettings.previewErrorToast")) }
            return json
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.connectorsSettings.previewErrorToast")))
        }
    }

    static func importSpec(token: String, specUrl: String, credentialRef: String, operations: [JSONValue]) async throws -> Int {
        struct Body: Encodable { let specUrl: String; let credentialRef: String; let operations: [JSONValue] }
        do {
            let (data, _) = try await APIClient.request(Endpoints.connectorOpenApiImport, method: .post, token: token, body: Body(specUrl: specUrl, credentialRef: credentialRef, operations: operations))
            return JSONValue.parse(data)?["tools"]?.array?.count ?? 0
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.connectorsSettings.importErrorToast")))
        }
    }

    static func discoverMcp(token: String, serverUrl: String, credentialRef: String, headers: [String: String]) async throws -> JSONValue {
        struct Body: Encodable { let serverUrl: String; let credentialRef: String; let headers: [String: String] }
        do {
            let (data, _) = try await APIClient.request(Endpoints.connectorMcpDiscover, method: .post, token: token, body: Body(serverUrl: serverUrl, credentialRef: credentialRef, headers: headers), retries: 0, safeToRepeat: .check)
            guard let json = JSONValue.parse(data) else { throw UserFacingError(message: L("settingsPage.connectorsSettings.discoverErrorToast")) }
            return json
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.connectorsSettings.discoverErrorToast")))
        }
    }

    static func connectMcp(token: String, serverUrl: String, credentialRef: String, label: String, headers: [String: String], tools: [JSONValue]) async throws {
        struct Body: Encodable { let serverUrl: String; let credentialRef: String; let label: String; let headers: [String: String]; let tools: [JSONValue] }
        do {
            _ = try await APIClient.request(Endpoints.connectorMcpConnect, method: .post, token: token, body: Body(serverUrl: serverUrl, credentialRef: credentialRef, label: label, headers: headers, tools: tools))
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.connectorsSettings.connectErrorToast")))
        }
    }
}

/// Embedding keys + models (embeddingKeysService.ts).
enum EmbeddingService {
    static func getKeys(token: String) async throws -> [EmbeddingKeyStatus] {
        let changes = APIClient.transport.changes
        let account = changes.author.account
        return try await changes.keyVersions.list(of: account) {
            try await APIClient.requestJSON(Endpoints.getEmbeddingKeys, token: token, as: GetEmbeddingKeysResponse.self).statuses
        }
    }

    /// The key is sealed on this device for the account and vendor (UA-635): only the sealed value is sent.
    static func storeKey(token: String, customerId: String?, vendor: String, apiKey: String) async throws -> EmbeddingKeyStatus {
        let change = Change.ofKeys([.embedding(vendor)])
        return try await changingKey { L("settingsPage.embeddingKeysSettings.storeKeyFailed", ["status": $0.status, "reason": $0.statusText]) } _: {
            let sealed = try await ToolsService.sealForAccount(text: apiKey, customerId: customerId, token: token) { CredentialSealing.vendorKeyAad(customerId: $0, vendor: vendor) }
            let status = try await ToolsService.storeSealed(
                StoreEmbeddingKeyBody(vendor: vendor, sealed: sealed), to: Endpoints.storeEmbeddingKey, token: token, safeToRepeat: .providerKey, change: change,
                name: EmbeddingVendor.keyLabel(vendor), as: StoreEmbeddingKeyResponse.self
            ).keyStatus
            if status.updateSuccessful == true { change.isStored(status) }
            return status
        }
    }

    /// The backend only allows HUGGINGFACE; the OpenAI and Voyage keys aren't deletable.
    static func deleteKey(token: String, vendor: String) async throws -> KeyRemoval {
        try await changingKey { L("settingsPage.embeddingKeysSettings.deleteKeyFailed", ["status": $0.status, "reason": $0.statusText]) } _: {
            try await .of {
                _ = try await APIClient.request(
                    Endpoints.deleteEmbeddingKey(vendor), method: .delete, token: token, safeToRepeat: .providerKey, change: .ofKeys([.embedding(vendor)], isRemoved: true)
                )
            }
        }
    }

    static func getModels(token: String) async throws -> [EmbeddingVendorModels] {
        try await APIClient.requestJSON(Endpoints.getEmbeddingModels, token: token, as: GetEmbeddingModelsResponse.self).vendorModels
    }
}

/// Which agent powers each built-in action (requestAgentsService.ts).
enum RequestAgentsService {
    static func getRequestAgents(token: String) async throws -> GetCustomerRequestAgentsResponse {
        try await APIClient.requestJSON(Endpoints.getRequestAgents, token: token, as: GetCustomerRequestAgentsResponse.self)
    }

    static func putMapping(token: String, requestType: String, graphId: String) async throws {
        struct Body: Encodable { let graphId: String }
        do {
            _ = try await APIClient.request(Endpoints.requestAgentMapping(requestType), method: .put, token: token, body: Body(graphId: graphId), safeToRepeat: .setting)
        } catch {
            throw UserFacingError(message: serverMessage(error, fallback: L("settingsPage.defaultAgents.saveErrorToast")))
        }
    }

    static func deleteMapping(token: String, requestType: String) async throws {
        do {
            _ = try await APIClient.request(Endpoints.requestAgentMapping(requestType), method: .delete, token: token, safeToRepeat: .setting)
        } catch let error as APIError where error.status == 404 {
            return
        }
    }
}

/// First-run onboarding completion flag.
enum OnboardingService {
    static func completeOnboarding(token: String) async throws {
        _ = try await APIClient.request(Endpoints.completeOnboarding, method: .post, token: token, safeToRepeat: .setting)
    }

    /// Records agreement to the AI data consent screen and returns when, ISO-8601 UTC.
    static func acceptAiDataConsent(token: String) async throws -> String {
        try await APIClient.requestJSON(Endpoints.aiDataConsent, method: .post, token: token, safeToRepeat: .setting, as: AiDataConsentResponse.self).aiDataConsentAt
    }
}

/// The Macs signed in to the account (UA-636): the list, and Revoke, which stops new keys reaching
/// a Mac and removes its keys the next time it connects. Calls in a value, so a screen can be
/// tested against a fake.
struct DevicesClient {
    var list: (_ token: String) async throws -> [CustomerDevice]
    /// The device as the server shows it once revoked.
    var revoke: (_ token: String, _ deviceId: String) async throws -> CustomerDevice

    static let live = DevicesClient(
        list: { token in try await APIClient.requestJSON(Endpoints.devices, token: token, as: ListDevicesResponse.self).devices },
        revoke: { token, id in try await APIClient.requestJSON(Endpoints.revokeDevice(id), method: .post, token: token, safeToRepeat: .macRevoked, as: CustomerDevice.self) }
    )
}
