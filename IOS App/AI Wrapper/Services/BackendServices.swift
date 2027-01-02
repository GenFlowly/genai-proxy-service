import Foundation

enum ClientID {
    /// The same as the web's. iOS shares the web account, and the backend also keys server-side
    /// titles and its math formatting instruction on this value.
    static let app = "REACT_APP"
}

// MARK: - Onboarding (src/services/onboardUserService.ts)

enum OnboardUserService {
    static func onboardCustomer(user: Auth0Service.AuthUser, token: String) async throws -> OnboardCustomerResponse {
        let body = request(for: user)
        let (data, _) = try await APIClient.request(Endpoints.onboardCustomer, method: .post, token: token, body: body, retries: 1, safeToRepeat: .signIn)
        return try JSONDecoder().decode(OnboardCustomerResponse.self, from: data)
    }

    static func request(for user: Auth0Service.AuthUser) -> OnboardCustomerRequest {
        OnboardCustomerRequest(sub: user.sub, email: user.email, name: user.name, picture: user.picture, client: ClientID.app)
    }
}

// MARK: - Generate text (src/services/generateTextService.ts)

enum GenerateTextService {
    static func generateText(token: String, request: GenerateTextRequest) async throws -> GenerateTextResponse {
        try await APIClient.requestJSON(Endpoints.generateText, method: .post, token: token, body: request, as: GenerateTextResponse.self)
    }
}

// MARK: - Conversations (src/services/conversationService.ts)

enum ConversationService {
    /// Messages asked for at a time. A page holds whole turns, so it can come back with fewer.
    static let pageSize = 50

    /// The turns one page of an outline holds: the server's most.
    static let outlinePageTurns = 200

    /// GET /api/v1/chat?conversationId={id} — one page of the conversation (query param, not a path
    /// segment): its newest turns, or with a cursor the turns before it. A server that doesn't know
    /// pages answers with the whole conversation.
    static func getConversation(token: String, conversationId: String, cursor: String? = nil, retries: Int = APIClient.defaultRetries) async throws -> GetConversationResult {
        let (data, _) = try await APIClient.request(pageURL(conversationId, cursor: cursor), token: token.isEmpty ? nil : token, retries: retries)
        guard let json = JSONValue.parse(data), let backend = BackendGetConversationResponse(json: json) else {
            throw APIError(status: -1, message: "Invalid conversation response")
        }
        return result(conversationId: conversationId, backend: backend)
    }

    /// Every turn of the conversation, by its ids and the start of its prompt, asked for page by
    /// page. Nil from a server that doesn't know the view and answers with the conversation itself.
    static func getOutline(token: String, conversationId: String) async throws -> [OutlineTurn]? {
        try await wholeOutline { cursor in
            let (data, _) = try await APIClient.request(outlineURL(conversationId, cursor: cursor), token: token.isEmpty ? nil : token)
            return try JSONDecoder().decode(OutlinePage.self, from: data)
        }
    }

    struct OutlinePage: Decodable {
        struct Older: Decodable { let cursor: String, turns: Int }
        let turns: [OutlineTurn]?
        let older: Older?
    }

    /// The pages `page` answers, from the newest back, as one list from the oldest turn on.
    static func wholeOutline(page: (_ cursor: String?) async throws -> OutlinePage) async throws -> [OutlineTurn]? {
        var pages: [[OutlineTurn]] = []
        var older: OutlinePage.Older?
        repeat {
            try Task.checkCancellation()
            let answer = try await page(older?.cursor)
            guard let turns = answer.turns else { return nil }
            pages.append(turns)
            // A page that leads no further back would be asked for forever.
            if let next = answer.older, let older, next.turns >= older.turns { throw APIError(status: -1, message: "Outline page doesn't advance") }
            older = answer.older
        } while older != nil
        return pages.reversed().flatMap { $0 }
    }

    static func pageURL(_ conversationId: String, cursor: String?) -> URL {
        var query = [URLQueryItem(name: "limit", value: String(pageSize))]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return chatURL(conversationId, query)
    }

    static func outlineURL(_ conversationId: String, cursor: String? = nil) -> URL {
        var query = [URLQueryItem(name: "view", value: "outline"), URLQueryItem(name: "limit", value: String(outlinePageTurns))]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return chatURL(conversationId, query)
    }

    private static func chatURL(_ conversationId: String, _ query: [URLQueryItem]) -> URL {
        var components = URLComponents(url: AppConfig.backendBaseURL.appendingPathComponent("api/v1/chat"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "conversationId", value: conversationId)] + query
        // A form decoder on the server reads a bare "+" as a space, and a cursor can hold one.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.url!
    }

    /// The conversation as the app shows it, from what the server returned.
    static func result(conversationId: String, backend: BackendGetConversationResponse) -> GetConversationResult {
        if backend.contentWithheld || backend.space == .build {
            return GetConversationResult(
                conversationId: conversationId, blocks: [], title: backend.title, instructionId: nil,
                role: backend.role ?? .owner, pendingRunId: nil, pendingRuns: [], opensInMacApp: true
            )
        }
        var pendingRuns: [PendingRunRef] = []
        let blocks: [ConversationBlock] = backend.items.map { item in
            // Ids stay the same whichever page a turn comes on, and never repeat across pages.
            let turnId = item.promptMessageId ?? UUID().uuidString
            var responses: [Message] = []
            for (respIndex, resp) in item.responses.enumerated() {
                // Responses with text, plus an in-flight placeholder (empty text) for a
                // durable run still generating, so the client can reattach to it. A reply
                // with only a stop reason (stopped before any text, or a refusal) or an
                // error (a step that failed) is kept: its note or error is all that
                // explains the empty card.
                guard !(resp.text ?? "").isEmpty || resp.inFlight || !(resp.stopReason ?? "").isEmpty || resp.error != nil else { continue }
                let vendorRaw = resp.aiVendor ?? ""
                responses.append(Message(
                    aiVendor: vendorRaw.isEmpty ? AIVendor.openai : AIVendor(rawValue: vendorRaw),
                    text: resp.text ?? "",
                    messageId: resp.messageId ?? "msg-\(turnId)-\(respIndex)",
                    previousMessageId: item.promptMessageId,
                    isLoading: resp.inFlight,
                    // An in-flight placeholder's log continues over the reattach stream,
                    // which replays it from the start.
                    activity: resp.inFlight ? [] : resp.activity,
                    stopReason: resp.stopReason,
                    webSources: resp.webSources,
                    generatedAttachments: resp.generatedAttachments,
                    error: resp.error.map { serverMessageText($0, fallback: L("errors.ai.generateTextStreamFailed")) },
                    inputTokens: resp.inputTokens,
                    outputTokens: resp.outputTokens,
                    totalTokens: resp.totalTokens,
                    tokensReadFromCache: resp.tokensReadFromCache,
                    costUsd: resp.costUsd,
                    usageByModel: resp.usageByModel,
                    model: resp.model,
                    learnedFacts: resp.learnedFacts.map { .known($0) } ?? .unknown
                ))
                if resp.inFlight, let runId = resp.runId, let messageId = resp.messageId {
                    pendingRuns.append(PendingRunRef(messageId: messageId, runId: runId))
                }
            }
            let blockId = item.responses.first?.messageId.map { "block-\($0)" } ?? "block-\(turnId)"
            return ConversationBlock(
                conversationBlockId: blockId,
                prompt: item.promptText,
                attachments: item.attachments,
                responseMessages: responses,
                isLoading: responses.contains { $0.isLoading },
                status: .resolved,
                sentAt: ServerDate.parse(item.promptCreatedAt),
                sender: item.sender,
                promptMessageId: item.promptMessageId
            )
        }

        // The instruction can change mid-conversation (a default applied after some
        // messages existed), so surface the most recent prompt that carries one.
        let instructionId = backend.items.reversed().first { !($0.instructionId ?? "").isEmpty }?.instructionId
            ?? backend.older?.instructionId

        return GetConversationResult(
            conversationId: conversationId,
            blocks: blocks,
            title: backend.title,
            instructionId: instructionId,
            role: backend.role ?? .owner,
            pendingRunId: backend.pendingRunId,
            pendingRuns: pendingRuns,
            older: backend.older
        )
    }

    static func shareConversation(token: String, conversationId: String, targetCustomerId: String, role: String = "VIEW") async throws {
        let body = ShareRequest(conversationId: conversationId, instructionId: nil, targetCustomerId: targetCustomerId, role: role)
        _ = try await APIClient.request(Endpoints.conversationShare, method: .post, token: token, body: body, safeToRepeat: .share, change: .ofAccess(.conversation(conversationId), targetCustomerId, role: role))
    }

    static func unshareConversation(token: String, conversationId: String, targetCustomerId: String) async throws {
        var components = URLComponents(url: Endpoints.conversationShare, resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "conversationId", value: conversationId),
            URLQueryItem(name: "targetCustomerId", value: targetCustomerId),
        ]
        _ = try await APIClient.request(components.url!, method: .delete, token: token, change: .ofAccess(.conversation(conversationId), targetCustomerId, role: nil))
    }

    static func getSharedUsers(token: String, conversationId: String) async throws -> [SearchUserResponse] {
        try await APIClient.requestJSON(Endpoints.conversationSharedUsers(conversationId), token: token, as: [SearchUserResponse].self)
    }
}

// MARK: - Conversation history (src/services/conversationHistoryService.ts)

enum ConversationHistoryService {
    static func getCustomerConversations(token: String, pageSize: Int = 10, lastEvaluatedKey: String? = nil) async throws -> GetCustomerConversationsResponse {
        var components = URLComponents(url: Endpoints.getCustomerConversations, resolvingAgainstBaseURL: false)!
        var items = [URLQueryItem(name: "pageSize", value: String(pageSize))]
        if let lastEvaluatedKey {
            items.append(URLQueryItem(name: "lastEvaluatedKey", value: lastEvaluatedKey))
        }
        components.queryItems = items
        return try await APIClient.requestJSON(components.url!, token: token, as: GetCustomerConversationsResponse.self)
    }

    /// Permanently deletes the conversation, everywhere it is stored.
    static func deleteConversation(token: String, conversationId: String) async throws {
        _ = try await APIClient.request(Endpoints.deleteConversation(conversationId), method: .delete, token: token)
    }

    // MARK: - Pinned

    static func getPinnedConversations(token: String) async throws -> [ConversationSummary] {
        try await APIClient.requestJSON(Endpoints.getPinnedConversations, token: token, as: GetPinnedConversationsResponse.self).conversations
    }

    static func pinConversation(token: String, conversationId: String) async throws {
        _ = try await APIClient.request(Endpoints.pinConversation(conversationId), method: .post, token: token, safeToRepeat: .pin)
    }

    static func unpinConversation(token: String, conversationId: String) async throws {
        _ = try await APIClient.request(Endpoints.unpinConversation(conversationId), method: .post, token: token, safeToRepeat: .pin)
    }

    /// Clears the conversation's unread dot: its owner has seen its latest reply.
    static func markConversationRead(token: String, conversationId: String) async throws {
        _ = try await APIClient.request(Endpoints.markConversationRead(conversationId), method: .post, token: token, safeToRepeat: .readMark)
    }

    // MARK: - Fork

    static func forkConversation(token: String, conversationId: String, messageId: String) async throws -> ForkConversationResponse {
        try await APIClient.requestJSON(Endpoints.forkConversation(conversationId, messageId: messageId), method: .post, token: token, as: ForkConversationResponse.self)
    }

    // MARK: - Projects

    static func getProjects(token: String) async throws -> [Project] {
        try await APIClient.requestJSON(Endpoints.getProjects, token: token, as: GetProjectsResponse.self).projects
    }

    /// One page of a project's conversations, most recently updated first. A page can
    /// come back shorter than pageSize; follow lastEvaluatedKey, not the page length.
    static func getProjectConversations(token: String, projectId: String, pageSize: Int = 50, lastEvaluatedKey: String? = nil) async throws -> GetCustomerConversationsResponse {
        var components = URLComponents(url: Endpoints.getProjectConversations, resolvingAgainstBaseURL: false)!
        var items = [URLQueryItem(name: "projectId", value: projectId), URLQueryItem(name: "pageSize", value: String(pageSize))]
        if let lastEvaluatedKey { items.append(URLQueryItem(name: "lastEvaluatedKey", value: lastEvaluatedKey)) }
        components.queryItems = items
        return try await APIClient.requestJSON(components.url!, token: token, as: GetCustomerConversationsResponse.self)
    }

    static func createProject(token: String, name: String) async throws -> Project {
        try await APIClient.requestJSON(Endpoints.createProject, method: .post, token: token, body: CreateProjectRequest(name: name), as: Project.self)
    }

    /// The server trims the name and takes 1 to 100 characters.
    static func renameProject(token: String, projectId: String, name: String) async throws {
        _ = try await APIClient.request(Endpoints.renameProject(projectId), method: .post, token: token, body: RenameProjectRequest(name: name), safeToRepeat: .projectName)
    }

    /// Unassigns the project's conversations and deletes the memories that belonged only to it.
    /// A project that is already gone counts as deleted.
    static func deleteProject(token: String, projectId: String) async throws {
        do {
            _ = try await APIClient.request(Endpoints.deleteProject(projectId), method: .delete, token: token)
        } catch let error as APIError where error.status == 404 {
            return
        }
    }

    static func assignProject(token: String, conversationId: String, projectId: String) async throws {
        _ = try await APIClient.request(Endpoints.assignConversationProject(conversationId, projectId: projectId), method: .post, token: token, safeToRepeat: .chatProject)
    }

    static func unassignProject(token: String, conversationId: String) async throws {
        _ = try await APIClient.request(Endpoints.unassignConversationProject(conversationId), method: .post, token: token, safeToRepeat: .chatProject)
    }
}

// MARK: - Conversation title (src/services/createConversationTitleService.ts)

enum CreateConversationTitleService {
    static func createConversationTitle(token: String, request: CreateConversationTitleRequest) async throws -> CreateConversationTitleResponse {
        try await APIClient.requestJSON(Endpoints.createConversationTitle, method: .post, token: token, body: request, as: CreateConversationTitleResponse.self)
    }
}

// MARK: - Agents (src/services/agentsService.ts)

enum AgentsService {
    static func getCustomerAgents(token: String) async throws -> GetCustomerAgentsResponse {
        try await APIClient.requestJSON(Endpoints.getCustomerAgents, token: token, as: GetCustomerAgentsResponse.self)
    }

    static func getAgent(token: String, graphId: String) async throws -> Agent {
        try await APIClient.requestJSON(Endpoints.agent(graphId), token: token, as: Agent.self)
    }

    static func updateAgent(token: String, graphId: String, request: UpdateAgentRequest) async throws -> Agent {
        let url = AppConfig.backendBaseURL.appendingPathComponent("api/v1/agents/\(graphId)")
        return try await APIClient.requestJSON(url, method: .put, token: token, body: request, as: Agent.self)
    }

    /// Fork a System agent into an editable customer-owned copy (POST .../fork).
    static func forkAgent(token: String, graphId: String) async throws -> Agent {
        let url = AppConfig.backendBaseURL.appendingPathComponent("api/v1/agents/\(graphId)/fork")
        return try await APIClient.requestJSON(url, method: .post, token: token, as: Agent.self)
    }

    /// The saved agent's check: its issues and the values each step can read.
    static func validation(token: String, graphId: String) async throws -> AgentValidationResponse {
        try await APIClient.requestJSON(Endpoints.agent(graphId).appendingPathComponent("validation"), token: token, as: AgentValidationResponse.self)
    }

    /// The same check for the agent the editor holds, saved or not: its issues and the values
    /// each step can read, by the editor's node ids (new steps included). Writes nothing.
    static func checkDraft(token: String, graph: AgentGraph, category: String?) async throws -> AgentValidationResponse {
        struct Node: Encodable { let nodeId, nodeType, name, config: String }
        struct Graph: Encodable {
            let name: String
            let category: String?
            let maxIterations: Int
            let inputName: String?
            let entryPoint, edges: String
            let nodes: [Node]
        }
        struct Body: Encodable { let graph: Graph }
        let body = Body(graph: Graph(
            name: graph.name, category: category, maxIterations: graph.maxIterations, inputName: graph.inputName,
            entryPoint: graph.entryPoint, edges: graph.edges,
            nodes: graph.nodes.map { Node(nodeId: $0.nodeId, nodeType: $0.nodeType, name: $0.name, config: $0.config) }
        ))
        let (data, _) = try await APIClient.request(Endpoints.agentCheck, method: .post, token: token, body: body, retries: 0, safeToRepeat: .check)
        return try JSONDecoder().decode(AgentValidationResponse.self, from: data)
    }
}

extension AgentsService {
    /// A new agent from the editor (POST /agents/graph): each step still carries its temp id,
    /// which the server swaps for a stored one.
    static func createGraph(token: String, request: CreateGraphAgentRequest) async throws -> Agent {
        let (data, _) = try await APIClient.request(Endpoints.createAgentGraph, method: .post, token: token, body: request, retries: 0)
        return try JSONDecoder().decode(Agent.self, from: data)
    }
}

// MARK: - Test runs (src/services/agentTestRunsService.ts)

enum AgentTestRunsService {
    private struct RunList: Decodable { let runs: [SavedTestRun] }

    /// Your kept test runs of an agent, newest first.
    static func list(token: String, graphId: String) async throws -> [SavedTestRun] {
        try await APIClient.requestJSON(Endpoints.agentTestRuns(graphId), token: token, as: RunList.self).runs
    }

    /// A kept run with its response and activity log, as it ran.
    static func get(token: String, graphId: String, runId: String) async throws -> SavedTestRunDetail {
        let (data, _) = try await APIClient.request(Endpoints.agentTestRun(graphId, runId), token: token)
        return try SavedTestRunDetail(data: data)
    }

    static func delete(token: String, graphId: String, runId: String) async throws {
        _ = try await APIClient.request(Endpoints.agentTestRun(graphId, runId), method: .delete, token: token, retries: 0)
    }

    /// Deletes all your test runs of an agent.
    static func deleteAll(token: String, graphId: String) async throws {
        _ = try await APIClient.request(Endpoints.agentTestRuns(graphId), method: .delete, token: token, retries: 0)
    }
}

// MARK: - Helpers (src/services/helpersService.ts)

enum HelpersService {
    /// The account's helper library: built-ins first, then its own, each with the agents that use it.
    static func list(token: String) async throws -> [LibraryHelper] {
        try await APIClient.requestJSON(Endpoints.helpers, token: token, as: HelperListResponse.self).helpers
    }

    /// Creates a helper (no id) or updates one; throws with the server's message.
    static func save(token: String, draft: HelperDraft, helperId: String?) async throws -> LibraryHelper {
        let url = helperId.map(Endpoints.helper) ?? Endpoints.helpers
        let (data, _) = try await APIClient.request(url, method: helperId == nil ? .post : .put, token: token, body: draft, retries: 0)
        return try JSONDecoder().decode(LibraryHelper.self, from: data)
    }

    /// Deletes a helper; one an agent still uses comes back with those agents (409) and stays.
    static func delete(token: String, helperId: String) async throws -> HelperDeleteResult {
        do {
            _ = try await APIClient.request(Endpoints.helper(helperId), method: .delete, token: token, retries: 0)
            return .deleted
        } catch let error as APIError where error.status == 409 {
            let usedBy = error.body.flatMap { try? JSONDecoder().decode(HelperInUseResponse.self, from: $0) }?.usedBy ?? []
            return .inUse(usedBy)
        }
    }
}

// MARK: - Instructions (src/services/instructionService.ts)

enum InstructionService {
    static func getCustomerInstructions(token: String) async throws -> GetCustomerInstructionListResponse {
        try await APIClient.requestJSON(Endpoints.getCustomerInstructions, token: token.isEmpty ? nil : token, as: GetCustomerInstructionListResponse.self)
    }

    static func createInstruction(token: String, request: CreateInstructionRequest) async throws -> InstructionResponse {
        try await APIClient.requestJSON(Endpoints.createInstruction, method: .post, token: token, body: request, as: InstructionResponse.self)
    }

    /// Semantic (vector) search over the customer's instructions.
    /// Signed-in only: the API refuses signed-out searches.
    static func searchInstructions(token: String, query: String) async throws -> GetCustomerInstructionListResponse {
        guard !token.isEmpty else { throw APIError(status: 401, message: "Sign in to search instructions") }
        return try await APIClient.requestJSON(Endpoints.searchInstructions(query), token: token, as: GetCustomerInstructionListResponse.self)
    }

    /// Recently used instructions (for the chat instruction picker).
    static func recentInstructions(token: String, limit: Int = 3) async throws -> [InstructionResponse] {
        try await APIClient.requestJSON(Endpoints.recentInstructions(limit: limit), token: token.isEmpty ? nil : token, as: GetCustomerInstructionListResponse.self).instructions
    }

    /// One version as the caller sees it: its blocks, its rendered text and its part boxes.
    static func getInstructionVersion(token: String, instructionId: String, version: Int) async throws -> InstructionResponse {
        try await APIClient.requestJSON(Endpoints.instructionVersion(instructionId, version: version), token: token.isEmpty ? nil : token, as: InstructionResponse.self)
    }

    /// A new instruction as its author's draft alone (version 0) until its first commit makes v1.
    static func createInstructionDraft(token: String, request: CreateInstructionDraftRequest) async throws -> CreatedDraftResponse {
        try await APIClient.requestJSON(Endpoints.createInstructionDraft, method: .post, token: token, body: request, as: CreatedDraftResponse.self)
    }

    /// The one of `listed` that a `createInstructionDraft` of `sent` made without an answer: a draft alone, it holds the same and
    /// isn't one of `before`.
    static func created(_ sent: InstructionSnapshot, in listed: [InstructionResponse], before: Set<String>) -> InstructionResponse? {
        listed.first { $0.version == 0 && !before.contains($0.id) && sent.name.isSame(as: $0.name) && $0.content == sent.blocks }
    }

    /// The System and public instructions offered as starting points, with their blocks.
    static func templates(token: String) async throws -> [InstructionResponse] {
        try await APIClient.requestJSON(Endpoints.instructionTemplates, token: token, as: GetCustomerInstructionListResponse.self).instructions
    }

    static func deleteInstruction(token: String, instructionId: String) async throws {
        let url = AppConfig.backendBaseURL.appendingPathComponent("api/v1/instruction/\(instructionId)")
        _ = try await APIClient.request(url, method: .delete, token: token)
    }

    static func shareInstruction(token: String, instructionId: String, targetCustomerId: String, role: String = "VIEW") async throws {
        let url = AppConfig.backendBaseURL.appendingPathComponent("api/v1/instruction/share")
        struct Body: Codable { var instructionId: String; var targetCustomerId: String; var role: String }
        _ = try await APIClient.request(url, method: .post, token: token, body: Body(instructionId: instructionId, targetCustomerId: targetCustomerId, role: role), safeToRepeat: .share, change: .ofAccess(.instruction(instructionId), targetCustomerId, role: role))
    }

    static func unshareInstruction(token: String, instructionId: String, targetCustomerId: String) async throws {
        var components = URLComponents(url: AppConfig.backendBaseURL.appendingPathComponent("api/v1/instruction/share"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "instructionId", value: instructionId),
            URLQueryItem(name: "targetCustomerId", value: targetCustomerId),
        ]
        _ = try await APIClient.request(components.url!, method: .delete, token: token, change: .ofAccess(.instruction(instructionId), targetCustomerId, role: nil))
    }

    /// DP-002: the route takes the id as a query parameter (`/instruction/shared?instructionId=`).
    static func getInstructionSharedUsers(token: String, instructionId: String) async throws -> [SearchUserResponse] {
        var components = URLComponents(url: AppConfig.backendBaseURL.appendingPathComponent("api/v1/instruction/shared"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "instructionId", value: instructionId)]
        return try await APIClient.requestJSON(components.url!, token: token, as: [SearchUserResponse].self)
    }

    /// In how many of the caller's conversations the instruction was used, when last, and which.
    static func usage(token: String, instructionId: String) async throws -> InstructionUsageResponse {
        let url = AppConfig.backendBaseURL.appendingPathComponent("api/v1/instruction/\(instructionId)/usage")
        return try await APIClient.requestJSON(url, token: token, as: InstructionUsageResponse.self)
    }
}

// MARK: - Parts (src/services/partService.ts)

enum PartService {
    /// How many parts one list asks for: the menu counts them, the picker shows them.
    static let pageSize = 100
    /// How many matches each of the picker's groups asks for.
    static let searchLimit = 8

    /// A new part's v1 at once: Make this a part, or a New part box with a name and text.
    static func create(token: String, request: CreatePartRequest) async throws -> PartResponse {
        try await APIClient.requestJSON(Endpoints.createPart, method: .post, token: token, body: request, as: PartResponse.self)
    }

    /// A new part as its creator's draft alone (version 0) until its first commit makes v1.
    static func createDraft(token: String, request: CreatePartDraftRequest = CreatePartDraftRequest()) async throws -> CreatedDraftResponse {
        try await APIClient.requestJSON(Endpoints.createPartDraft, method: .post, token: token, body: request, as: CreatedDraftResponse.self)
    }

    /// The person's own part that a create of `sent` made without an answer: it holds the same and isn't one of `before`; `draft`
    /// for one that is a draft alone. Nil when there is none among their newest.
    static func findCreated(token: String, sent: PartSnapshot, before: Set<String>, draft: Bool) async throws -> PartResponse? {
        try await list(token: token, scope: .mine).parts.first { part in
            (part.version == 0) == draft && !before.contains(part.id) && sent.name.isSame(as: part.name) && sent.text.isSame(as: part.text)
        }
    }

    /// The latest version of each part in one list, newest first.
    static func list(token: String, scope: PartScope, cursor: String? = nil, limit: Int? = pageSize) async throws -> PartListResponse {
        try await APIClient.requestJSON(Endpoints.parts(scope: scope.rawValue, cursor: cursor, limit: limit), token: token, as: PartListResponse.self)
    }

    /// The parts in one list that match `query`.
    static func search(token: String, query: String, scope: PartScope, limit: Int? = searchLimit) async throws -> PartListResponse {
        try await APIClient.requestJSON(Endpoints.searchParts(query, scope: scope.rawValue, limit: limit), token: token, as: PartListResponse.self)
    }

    /// A part's latest version.
    static func get(token: String, partId: String) async throws -> PartResponse {
        try await APIClient.requestJSON(Endpoints.part(partId), token: token, as: PartResponse.self)
    }

    static func version(token: String, partId: String, version: Int) async throws -> PartResponse {
        try await APIClient.requestJSON(Endpoints.partVersion(partId, version: version), token: token, as: PartResponse.self)
    }

    /// The instructions the caller can see that place the part, how many they can't, and the
    /// ones whose re-render was refused.
    static func followers(token: String, partId: String) async throws -> PartFollowersResponse {
        try await APIClient.requestJSON(Endpoints.partFollowers(partId), token: token, as: PartFollowersResponse.self)
    }

    /// Deletes a part; its creator's only. 409 PART_IN_USE while instructions place it, unless
    /// `freezeOwn` and they are all the creator's to edit: their boxes become text first.
    static func delete(token: String, partId: String, freezeOwn: Bool = false) async throws {
        _ = try await APIClient.request(Endpoints.deletePart(partId, freezeOwn: freezeOwn), method: .delete, token: token, retries: 0)
    }

    /// Shares with a person, or with PUBLIC (the Library).
    static func share(token: String, partId: String, targetCustomerId: String, role: String = "VIEW") async throws {
        struct Body: Codable { var partId: String; var targetCustomerId: String; var role: String }
        _ = try await APIClient.request(Endpoints.partShare, method: .post, token: token, body: Body(partId: partId, targetCustomerId: targetCustomerId, role: role), safeToRepeat: .share, change: .ofAccess(.part(partId), targetCustomerId, role: role))
    }

    static func unshare(token: String, partId: String, targetCustomerId: String) async throws {
        _ = try await APIClient.request(Endpoints.partUnshare(partId, targetCustomerId: targetCustomerId), method: .delete, token: token, change: .ofAccess(.part(partId), targetCustomerId, role: nil))
    }

    static func sharedUsers(token: String, partId: String) async throws -> [SearchUserResponse] {
        try await APIClient.requestJSON(Endpoints.partSharedUsers(partId), token: token, as: [SearchUserResponse].self)
    }
}

// MARK: - Versioning (src/services/versioningService.ts)

/// One versioning system for agents, instructions and memories: your draft, Commit, history
/// and Restore. `type` is the path the server knows the kind of item by ("instructions").
enum VersioningService {
    /// Memory ids look like "MEM#<uuid>": the "#" is percent-encoded, as in `MemoriesService.url`.
    static func itemURL(_ type: String, _ id: String) -> URL {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/#?")
        let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
        return URL(string: AppConfig.backendBaseURL.absoluteString + "/api/v1/versioning/\(type)/" + encoded)!
    }

    /// An item's versions, newest first, `limit` at a time, below `before` when given.
    static func history(token: String, type: String, id: String, before: Int? = nil, limit: Int = 50) async throws -> VersionHistoryResponse {
        var components = URLComponents(url: itemURL(type, id).appendingPathComponent("versions"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "limit", value: String(limit))] + (before.map { [URLQueryItem(name: "before", value: String($0))] } ?? [])
        return try await APIClient.requestJSON(components.url!, token: token, as: VersionHistoryResponse.self)
    }

    static func version<Snapshot: Codable>(token: String, type: String, id: String, version: Int, as: Snapshot.Type) async throws -> VersionDetail<Snapshot> {
        try await APIClient.requestJSON(itemURL(type, id).appendingPathComponent("versions/\(version)"), token: token, as: VersionDetail<Snapshot>.self)
    }

    static func draft<Snapshot: Codable>(token: String, type: String, id: String, as: Snapshot.Type) async throws -> DraftState<Snapshot> {
        try await APIClient.requestJSON(itemURL(type, id).appendingPathComponent("draft"), token: token, as: DraftState<Snapshot>.self)
    }

    /// Saves your draft over the one at `rev` (none when nil); 409 when it was saved elsewhere since.
    static func saveDraft<Snapshot: Codable>(token: String, type: String, id: String, request: SaveDraftRequest<Snapshot>) async throws -> DraftState<Snapshot> {
        try await APIClient.requestJSON(itemURL(type, id).appendingPathComponent("draft"), method: .put, token: token, body: request, safeToRepeat: .draftSave, as: DraftState<Snapshot>.self)
    }

    /// The draft, read because a change of it lost its answer: asked for a second time only, as the person waits.
    private static func held<Snapshot: Codable>(token: String, type: String, id: String, as: Snapshot.Type) async throws -> DraftState<Snapshot> {
        let (data, _) = try await APIClient.request(itemURL(type, id).appendingPathComponent("draft"), token: token, retries: 1)
        return try JSONDecoder().decode(DraftState<Snapshot>.self, from: data)
    }

    /// `send`, a change of the draft, or what it did when its answer was lost, as `found` reads it from the server.
    private static func readBack<Answer>(_ send: () async throws -> Answer, found: () async throws -> Answer?) async throws -> Answer {
        do {
            return try await send()
        } catch where error.isAnswerLost {
            if let done = try? await found() { return done }
            throw error
        }
    }

    /// Removes your draft at `rev`; what is there without it. A draft that is gone already is what was asked for: a call whose
    /// answer never came removed it, or another window.
    static func discardDraft<Snapshot: Codable>(token: String, type: String, id: String, rev: Int, as: Snapshot.Type) async throws -> DraftState<Snapshot> {
        var components = URLComponents(url: itemURL(type, id).appendingPathComponent("draft"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "rev", value: String(rev))]
        do {
            return try await APIClient.requestJSON(components.url!, method: .delete, token: token, as: DraftState<Snapshot>.self)
        } catch where error.isAnswerLost || error.isDraftChanged {
            do {
                let state = try await held(token: token, type: type, id: id, as: Snapshot.self)
                if state.draft == nil { return state }
            } catch let missing as APIError where missing.status == 404 {
                // An item that was only its draft went with it.
                return DraftState(publishedVersion: 0)
            } catch {}
            throw error
        }
    }

    /// Makes your draft at `rev` the next version, what chats and the apps run. A commit takes the draft away: gone, it was done.
    static func commit(token: String, type: String, id: String, request: CommitDraftRequest) async throws -> CommitDraftResponse {
        try await readBack {
            try await APIClient.requestJSON(itemURL(type, id).appendingPathComponent("commit"), method: .post, token: token, body: request, as: CommitDraftResponse.self)
        } found: {
            let state = try await held(token: token, type: type, id: id, as: AnySnapshot.self)
            return state.draft == nil ? CommitDraftResponse(version: state.publishedVersion) : nil
        }
    }

    /// Commits `snapshot` over version `base` of a part; the new version's number.
    static func commitPart(token: String, partId: String, base: Int, snapshot: PartSnapshot) async throws -> Int {
        let saved: DraftState<PartSnapshot>
        do {
            saved = try await saveDraft(token: token, type: "parts", id: partId, request: SaveDraftRequest(baseVersion: base, rev: nil, snapshot: snapshot))
        } catch where error.isDraftChanged {
            // The draft in the way is this one when an earlier try lost its answer.
            let held = try await draft(token: token, type: "parts", id: partId, as: PartSnapshot.self)
            guard held.draft != nil, held.snapshot == snapshot else { throw error }
            saved = held
        }
        return try await commit(token: token, type: "parts", id: partId, request: CommitDraftRequest(rev: saved.draft?.rev ?? 0, message: nil)).version
    }

    /// Puts `version` into your draft, replacing the one at `rev`.
    static func restore<Snapshot: Codable>(token: String, type: String, id: String, request: RestoreVersionRequest, as: Snapshot.Type) async throws -> DraftState<Snapshot> {
        try await readBack {
            try await APIClient.requestJSON(itemURL(type, id).appendingPathComponent("restore"), method: .post, token: token, body: request, as: DraftState<Snapshot>.self)
        } found: {
            let state = try await held(token: token, type: type, id: id, as: Snapshot.self)
            guard let draft = state.draft, draft.restoredFrom == request.version, draft.rev != request.rev else { return nil }
            return state
        }
    }
}

private extension String {
    /// The server keeps a name or a text of nothing but spaces as none.
    func isSame(as kept: String) -> Bool {
        self == kept || (kept.isEmpty && trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
}

// MARK: - Models list (src/services/getTextGenerationModelsService.ts)

enum TextGenerationModelsService {
    /// Pure read: vendors travel as a query param (the POST-with-body variant is deprecated).
    static func getModels(token: String, vendors: [AIVendor]) async throws -> GetTextGenerationModelsResponse {
        var components = URLComponents(url: Endpoints.getTextGenerationModels, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "vendors", value: vendors.map(\.rawValue).joined(separator: ","))]
        return try await APIClient.requestJSON(components.url!, token: token, as: GetTextGenerationModelsResponse.self)
    }
}

// MARK: - AI usage (src/services/getAIUsageService.ts)

enum AIUsageService {
    static func getAIUsageActivity(token: String, conversationId: String, messageId: String) async -> AIUsageMetrics? {
        var components = URLComponents(url: Endpoints.getAIUsage, resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "conversationId", value: conversationId),
            URLQueryItem(name: "messageId", value: messageId),
        ]
        do {
            return try await APIClient.requestJSON(components.url!, token: token, as: AIUsageMetrics.self)
        } catch {
            return nil
        }
    }
}

// MARK: - Attachments (src/services/attachmentService.ts)

enum AttachmentService {
    /// Asks the proxy for a presigned PUT, declaring the file's media type, then PUTs
    /// the raw bytes straight to S3. The signature binds the server's *effective*
    /// media type, so the PUT must use that one rather than the declared type.
    static func upload(token: String, data: Data, fileName: String, mediaType: String) async throws -> AttachmentRef {
        struct Body: Codable { var fileName: String; var mediaType: String; var sizeBytes: Int }
        let presign = try await APIClient.requestJSON(
            Endpoints.attachments, method: .post, token: token,
            body: Body(fileName: fileName, mediaType: mediaType, sizeBytes: data.count),
            safeToRepeat: .fileUpload,
            as: CreateAttachmentUploadResponse.self
        )
        guard let url = URL(string: presign.uploadUrl) else { throw APIError(status: -1, message: "Invalid upload URL") }
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.setValue(presign.mediaType, forHTTPHeaderField: "Content-Type")
        let (_, response) = try await APIClient.session.upload(for: request, from: data)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw APIError(status: (response as? HTTPURLResponse)?.statusCode ?? -1, message: "Attachment upload to S3 failed")
        }
        return AttachmentRef(attachmentId: presign.attachmentId, s3Key: presign.s3Key, mediaType: presign.mediaType, filename: fileName)
    }

    /// Short-lived presigned GET for an attachment the customer owns.
    static func viewURL(token: String, attachmentId: String) async throws -> URL {
        let response = try await APIClient.requestJSON(Endpoints.attachmentUrl(attachmentId), token: token, as: GetAttachmentUrlResponse.self)
        guard let url = URL(string: response.url) else { throw APIError(status: -1, message: "Invalid attachment URL") }
        return url
    }
}

// MARK: - Activity detail (getActivityDetail)

/// The whole texts of a reply's steps, kept with the message for its author.
enum ActivityDetailService {
    /// The steps' texts by step id; nil when the reply has none or isn't the caller's (404).
    static func get(token: String, conversationId: String, messageId: String) async -> StepTextsById? {
        guard let (data, _) = try? await APIClient.request(Endpoints.activityDetail(conversationId: conversationId, messageId: messageId),
                                                           token: token, retries: 0),
              let steps = JSONValue.parse(data)?["steps"]?.pairs else { return nil }
        return Dictionary(steps.map { id, texts in
            (id, StepTexts(system: texts["system"]?.string, prompt: texts["prompt"]?.string, response: texts["response"]?.string))
        }, uniquingKeysWith: { first, _ in first })
    }
}

// MARK: - Learned facts (src/services/learnedFactsService.ts)

enum LearnedFactsService {
    struct Result: Decodable {
        var status: String?
        var facts: [LearnedFact]?
        var isPending: Bool { status == "pending" }
    }

    static func get(token: String, conversationId: String, messageId: String) async throws -> Result {
        try await APIClient.requestJSON(Endpoints.learnedFacts(conversationId: conversationId, messageId: messageId), token: token, as: Result.self)
    }

    /// A memory already deleted elsewhere counts as success.
    static func delete(token: String, memoryId: String) async throws {
        _ = try await MemoriesService.delete(token: token, memoryId: memoryId)
    }

    /// Deletes every fact learned about the user; returns how many were deleted.
    static func deleteAll(token: String) async throws -> Int {
        try await MemoriesService.deleteAll(token: token)
    }
}

// MARK: - Developer API keys (src/services/developerApiKeysService.ts)

enum DeveloperApiKeysService {
    static func createKey(token: String, name: String) async throws -> DeveloperApiKeyCreatedResponse {
        try await APIClient.requestJSON(Endpoints.developerApiKeys, method: .post, token: token, body: CreateDeveloperApiKeyRequest(name: name), as: DeveloperApiKeyCreatedResponse.self)
    }

    static func listKeys(token: String) async throws -> ListDeveloperApiKeysResponse {
        try await APIClient.requestJSON(Endpoints.developerApiKeys, token: token, as: ListDeveloperApiKeysResponse.self)
    }

    static func revokeKey(token: String, keyId: String) async throws {
        _ = try await APIClient.request(Endpoints.developerApiKey(keyId), method: .delete, token: token)
    }
}

// MARK: - AI config preferences (src/services/saveAIConfigService.ts)

enum SaveAIConfigService {
    static func savePreferences(
        token: String,
        preferredModels: [AIConfig]? = nil,
        preferredAgentId: String? = nil,
        embeddingModelConversations: String? = nil,
        embeddingModelNotes: String? = nil,
        memoryLearnFromChats: Bool? = nil,
        memoryUseInReplies: Bool? = nil,
        indexChats: Bool? = nil,
        context: ContextUpdate? = nil
    ) async throws {
        let preferences = SaveAIConfigPreferencesRequest.SavePreferences(
            preferredModels: preferredModels,
            preferredAgentId: preferredAgentId,
            embeddingModelConversations: embeddingModelConversations,
            embeddingModelNotes: embeddingModelNotes,
            memoryLearnFromChats: memoryLearnFromChats,
            memoryUseInReplies: memoryUseInReplies,
            indexChats: indexChats
        )
        let body = SaveAIConfigPreferencesRequest(aiConfigPreferences: context.map(preferences.with) ?? preferences)
        do {
            try await APIClient.transport.changes.savingPreferences {
                _ = try await APIClient.request(Endpoints.saveAIConfig, method: .post, token: token, body: body, safeToRepeat: .setting)
            }
        } catch let error as APIError {
            throw saveError(error)
        }
    }

    /// What a refused save shows: the server's message in the app's words (an unsupported
    /// embedding model, a context setting out of range), else the status line, as the web shows it.
    static func saveError(_ error: APIError) -> Error {
        let json = error.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let shown = serverMessageText(error.body.flatMap(ServerMessage.init(body:)))
        let serverError: String? = shown.isEmpty ? nil : shown
        if error.status == 409, let locked = json?["embeddingModel"] as? String, !locked.isEmpty {
            return EmbeddingModelLockedError(message: serverError ?? "The embedding model is locked.", lockedModel: locked)
        }
        return UserFacingError(message: serverError ?? "Failed to save AI config preferences: \(error.statusText)")
    }
}

/// A save refused because another embedding model is already chosen and locked (HTTP 409).
struct EmbeddingModelLockedError: LocalizedError {
    let message: String
    let lockedModel: String
    var errorDescription: String? { message }
}

// MARK: - Indexed chats (src/services/chatIndexingService.ts)

enum ChatIndexingService {
    /// Deletes what chat search has stored; the conversations themselves stay.
    static func deleteIndexedChats(token: String) async throws {
        _ = try await APIClient.request(Endpoints.indexedChats, method: .delete, token: token)
    }
}

// MARK: - Vendor API key / config storage

enum StoreConfigService {
    /// The key is sealed on this device for the account and vendor (UA-635): only the sealed value is sent.
    static func storeVendorApiKey(token: String, customerId: String?, aiVendor: String, apiKey: String) async throws -> StoreCustomerVendorApiKeyResponse {
        let change = Change.ofKeys([.provider(aiVendor)])
        return try await changingKey { L("settingsPage.aiSettings.saveKeyFailed", ["vendor": aiVendor, "reason": $0.statusText]) } _: {
            let sealed = try await ToolsService.sealForAccount(text: apiKey, customerId: customerId, token: token) { CredentialSealing.vendorKeyAad(customerId: $0, vendor: aiVendor) }
            let response = try await ToolsService.storeSealed(
                StoreCustomerVendorApiKeyBody(aiVendor: aiVendor, sealed: sealed), to: Endpoints.storeCustomerVendorApiKey, token: token, safeToRepeat: .providerKey, change: change,
                name: ProviderCatalog.shared.displayName(for: aiVendor), as: StoreCustomerVendorApiKeyResponse.self
            )
            if response.apiKeyStatus.updateSuccessful == true { change.isStored(response.apiKeyStatus) }
            return response
        }
    }

    /// The endpoint and token are sealed on this device as one document for the account and vendor (UA-635).
    static func storeVectorDBConfig(token: String, customerId: String?, request: StoreCustomerVectorDBConfigRequest) async throws -> StoreCustomerVectorDBConfigResponse {
        let change = Change.ofKeys([.vectorDb])
        let document = try JSONEncoder().encode(["endpoint": request.endpoint, "token": request.token])
        return try await changingKey { _ in L("dbSettings.databaseConnectionsSettingsWidget.errorSavingZilliz") } _: {
            let sealed = try await ToolsService.sealForAccount(text: String(decoding: document, as: UTF8.self), customerId: customerId, token: token) { CredentialSealing.vectorDbAad(customerId: $0, vendor: request.vendor) }
            let response = try await ToolsService.storeSealed(
                StoreCustomerVectorDBConfigBody(vendor: request.vendor, sealed: sealed), to: Endpoints.storeCustomerVectorDBConfig, token: token, safeToRepeat: .providerKey, change: change,
                name: L("dbSettings.databaseConnectionsSettingsWidget.milvusCloud"), as: StoreCustomerVectorDBConfigResponse.self
            )
            if response.configStatus.updateSuccessful == true { change.isStored(response.configStatus) }
            return response
        }
    }

    /// Model + failover priority (1 = primary) internal generations use for a vendor.
    static func storeVendorConfig(token: String, request: StoreCustomerVendorConfigRequest) async throws {
        try await changingKey { L("settingsPage.aiSettings.saveConfigFailed", ["vendor": request.aiVendor, "reason": $0.statusText]) } _: {
            _ = try await APIClient.request(Endpoints.storeCustomerVendorConfig, method: .post, token: token, body: request, safeToRepeat: .providerKey, change: .ofKeys([.model(request.aiVendor)]))
        }
    }
}

// MARK: - Users / profile (src/services/userService.ts)

enum UserService {
    static func searchUserByUsername(token: String, username: String) async -> [SearchUserResponse] {
        var components = URLComponents(url: Endpoints.searchUsers, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "username", value: username)]
        do {
            return try await APIClient.requestJSON(components.url!, token: token, as: [SearchUserResponse].self)
        } catch {
            return []
        }
    }

    static func getUserProfile(token: String) async -> CustomerProfileResponse? {
        try? await APIClient.requestJSON(Endpoints.getProfile, token: token, as: CustomerProfileResponse.self)
    }

    static func updateUsername(token: String, username: String) async throws {
        do {
            _ = try await APIClient.request(Endpoints.updateUsername, method: .post, token: token, body: UpdateUsernameRequest(username: username))
        } catch let error as APIError where error.status == 409 {
            throw APIError(status: 409, message: L("errors.user.usernameTaken"))
        }
    }

    static func updateDiscoverability(token: String, isDiscoverable: Bool) async throws {
        _ = try await APIClient.request(Endpoints.updateDiscoverability, method: .post, token: token, body: UpdateDiscoverabilityRequest(isDiscoverable: isDiscoverable), safeToRepeat: .setting)
    }
}

// MARK: - Account (src/services/accountService.ts)

enum AccountService {
    /// Starts deleting the account. The server cuts the login off before it answers, so the
    /// caller signs out right after, once it has shown the returned notices: what the deletion
    /// can't do (ACCOUNT_LOGIN_NOT_DELETED, the sign-in stays).
    static func deleteAccount(token: String) async throws -> [ServerMessage] {
        let (data, _) = try await APIClient.request(Endpoints.deleteAccount, method: .delete, token: token, body: DeleteAccountRequest())
        return notices(from: data)
    }

    /// The notices in a deletion's response body; none when it has none or isn't JSON.
    nonisolated static func notices(from data: Data) -> [ServerMessage] {
        (try? JSONDecoder().decode(DeleteAccountResponse.self, from: data))?.notices ?? []
    }

    /// Removes every key and credential the user stored; `answer` is how many. The model lists
    /// those keys reached go with them.
    static func deleteAllCredentials(token: String, customerId: String?) async throws -> (answer: Int, removal: KeyRemoval) {
        try await APIClient.transport.changes.removeAllKeys {
            let (data, _) = try await APIClient.request(Endpoints.deleteAllCredentials, method: .delete, token: token)
            if let customerId {
                CacheStore.shared.remove(StorageSuffix.customerKey(customerId, StorageSuffix.embeddingModels))
                CacheStore.shared.remove(StorageSuffix.customerKey(customerId, StorageSuffix.aiVendorModels))
            }
            guard let deleted = (try? JSONDecoder().decode(DeleteCredentialsResponse.self, from: data))?.deleted else { throw APIClient.answerLost() }
            return deleted
        }
    }
}

// MARK: - Unified search (src/services/searchService.ts)

struct SearchResultItem: Codable, Identifiable, Equatable {
    let type: String
    let key: String
    let title: String?
    let snippet: String
    var id: String { key }
}

struct SearchResponse: Codable, Equatable {
    var results: [SearchResultItem]
    /// The code of a message about how a search ran (SEARCH_KEYWORD_ONLY).
    var notice: String?
}

enum SearchService {
    static func search(token: String, query: String, types: [String]) async throws -> SearchResponse {
        #if DEBUG
        if let fixture = DebugFixtures.searchResults { return SearchResponse(results: fixture) }
        #endif
        return try await APIClient.requestJSON(Endpoints.search(query, types: types), token: token, as: SearchResponse.self)
    }
}
