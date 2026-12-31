import Foundation

// MARK: - Onboarding (src/models/onboardUser.models.ts)

struct OnboardCustomerRequest: Codable {
    var sub: String
    var email: String
    var name: String
    var picture: String?
    var client: String
}

struct AIConfigPreferences: Codable {
    var preferredModels: [AIConfig]?
    var preferredGenerativeMode: String?
    var preferredAgentId: String?
    var embeddingModel: String?
    /// Default embedding model for conversation indexing.
    var embeddingModelConversations: String?
    /// Default embedding model for notes.
    var embeddingModelNotes: String?
    /// Memory switches (Settings › Defaults › Learned facts). Unset means on, as on the server.
    var memoryLearnFromChats: Bool?
    var memoryLearnFromNotes: Bool?
    var memoryUseInReplies: Bool?
    /// Whether new chats are saved for search (Settings › Defaults › Search index). Unset means off.
    var indexChats: Bool?
    /// When the one embedding model was chosen and locked (ISO-8601); nil for models chosen before locking existed.
    var embeddingModelChosenAt: String?
    /// Context snapshots (Settings › Defaults › Context). Unset means the default in ContextSettings.
    var contextSnapshotsEnabled: Bool?
    var contextSummarizeAtPercent: Int?
    var contextTurnsPerSnapshot: Int?
    var contextSnapshotSize: String?
    var contextRebuildEvery: Int?
    /// The model snapshots run on; unset or a blank model means automatic.
    var contextSnapshotModel: AIConfig?
}

struct AIVendorAPIKeyStatus: Codable, Equatable {
    var aiVendor: String
    var isAPIKeyValid: Bool?
    var status: String?          // "API key is valid" | "API key is not valid" | "API Key is not set"
    var updateSuccessful: Bool?
    /// Model internal generations (titles, personas, memory) use for this vendor.
    var selectedModel: String?
    /// Failover priority for internal generations (1 = primary).
    var priority: Int?
    /// Stored default reasoning effort (none|low|medium|high); nil = vendor default.
    var thinkingLevel: String?
    /// Why the key was refused, as a server message code (KEY_REJECTED, KEY_VALIDATION_UNAVAILABLE),
    /// and its params. Never the provider's own words: they can quote the key.
    var code: String?
    var params: [String: String]?
    var savedAt: String?

    var isValid: Bool { status == APIKeyStatus.valid || isAPIKeyValid == true }
}

enum APIKeyStatus {
    static let valid = "API key is valid"
    static let invalid = "API key is not valid"
    static let notSet = "API Key is not set"
}

extension AIVendorAPIKeyStatus: KeyStatus {
    static let kind = ChangeOrder.Key.Kind.provider
    var key: ChangeOrder.Key { .provider(aiVendor) }
    var isKeyStored: Bool { status != APIKeyStatus.notSet }
}

struct VectorDBConfigStatus: Codable, Equatable {
    var vendor: String
    var isConfigValid: Bool?
    var status: String?          // PRESENT | NOT_SET
    var updateSuccessful: Bool?
    var savedAt: String?
}

extension VectorDBConfigStatus: KeyStatus {
    static let kind = ChangeOrder.Key.Kind.vectorDb
    var key: ChangeOrder.Key { .vectorDb }
    var isKeyStored: Bool { status != "NOT_SET" }
}

struct OnboardCustomerResponse: Codable {
    var customerId: String?
    var aiConfigPreferences: AIConfigPreferences?
    var aiVendorAPIKeyStatusList: [AIVendorAPIKeyStatus]?
    var customerInstructions: [InstructionResponse]?
    var customerName: String?
    var customerPicture: String?
    var vectorDBConfigStatusList: [VectorDBConfigStatus]?
    /// Server-side cache-version counters gating the client SWR caches (agents,
    /// requestAgents, projects). Captured now; the version gate is applied when
    /// those caches are built in later phases.
    var cacheVersions: [String: Int]?
    /// First-run gate for the onboarding wizard (missing → treat as true).
    var onboardingCompleted: Bool?
    /// True until the customer agrees to the AI data consent screen (missing → don't ask).
    var aiDataConsentRequired: Bool?
    /// When the customer last agreed, ISO-8601 UTC.
    var aiDataConsentAt: String?
    /// BYOK or PAYGO; nil until the account has a class (treated like BYOK).
    var accountClass: String?
    /// FREE or PAID, for PAYGO.
    var tier: String?
    /// Usage against the FREE caps, for PAYGO FREE only.
    var usage: PaygoUsage?
}

/// The FREE caps (PaygoModels.kt): LLM and embedding usage together, per UTC day and month.
struct FreeCaps: Codable, Equatable {
    var usdPerDay: Double
    var usdPerMonth: Double
    var requestsPerDay: Int
}

/// A PAYGO FREE customer's usage against the caps; every time is ISO-8601 UTC.
struct PaygoUsage: Codable, Equatable {
    var usdToday: Double
    var usdMonth: Double
    var requestsToday: Int
    var caps: FreeCaps
    /// When the customer can run again: the reached cap's reset, else the next daily reset.
    var resetsAt: String
    /// The next UTC midnight.
    var dayResetsAt: String
    /// Midnight UTC on the first of next month.
    var monthResetsAt: String
    /// The cap reached (daily_usd, monthly_usd or daily_requests); nil under every cap.
    var limitReached: String?
}

struct AiDataConsentResponse: Codable {
    var aiDataConsentAt: String
}

// MARK: - Instructions (src/models/instruction.models.ts)

struct InstructionResponse: Codable, Identifiable, Equatable, Hashable {
    var id: String
    /// 0: only its owner's draft exists, nothing is committed yet.
    var version: Int
    var name: String
    /// The text every reader uses: `blocks` rendered.
    var instruction: String
    var icon: String?
    var color: String?
    var category: String?
    var tags: [String]?
    var role: String?            // OWNER | EDIT | VIEW
    /// When this version was saved; nil for versions saved before that was kept.
    var createdAt: String?
    /// The content; nil from a server older than blocks, read as one text block.
    var blocks: [InstructionBlock]?
    /// One per part block, as the caller sees that part.
    var parts: [InstructionPartRef]?
    /// On the list: the caller's draft of it.
    var draft: DraftInfo?
    /// On the list: how many of the caller's chats used it.
    var usageCount: Int?
    var lastUsedAt: String?

    init(
        id: String, version: Int, name: String, instruction: String, icon: String? = nil, color: String? = nil,
        category: String? = nil, tags: [String]? = nil, role: String? = nil, createdAt: String? = nil,
        blocks: [InstructionBlock]? = nil, parts: [InstructionPartRef]? = nil, draft: DraftInfo? = nil,
        usageCount: Int? = nil, lastUsedAt: String? = nil
    ) {
        self.id = id
        self.version = version
        self.name = name
        self.instruction = instruction
        self.icon = icon
        self.color = color
        self.category = category
        self.tags = tags
        self.role = role
        self.createdAt = createdAt
        self.blocks = blocks
        self.parts = parts
        self.draft = draft
        self.usageCount = usageCount
        self.lastUsedAt = lastUsedAt
    }

    /// The blocks, one text block holding `instruction` when the response has none.
    var content: [InstructionBlock] {
        if let blocks, !blocks.isEmpty { return blocks }
        return version == 0 && instruction.isEmpty ? [] : [.text(instruction)]
    }

    /// What the response says of a part one of its boxes names.
    func part(_ partId: String) -> InstructionPartRef? {
        parts?.first { $0.partId == partId }
    }
}

/// One piece of an instruction's content (InstructionBlock.kt), discriminated in JSON by `type`.
nonisolated enum InstructionBlock: Codable, Equatable, Hashable {
    case text(String)
    /// A part placed by id: pinned to `version`, or following its latest when nil.
    case part(partId: String, version: Int?)
    /// A part written in a draft that doesn't exist yet; the commit makes it a part following it.
    case newPart(name: String, text: String)

    private enum CodingKeys: String, CodingKey { case type, text, partId, version, name }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "text":
            self = .text(try container.decodeIfPresent(String.self, forKey: .text) ?? "")
        case "part":
            self = .part(partId: try container.decode(String.self, forKey: .partId), version: try container.decodeIfPresent(Int.self, forKey: .version))
        case "newpart":
            self = .newPart(
                name: try container.decodeIfPresent(String.self, forKey: .name) ?? "",
                text: try container.decodeIfPresent(String.self, forKey: .text) ?? ""
            )
        default:
            throw DecodingError.dataCorruptedError(forKey: .type, in: container, debugDescription: "Unknown block type \(type)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try container.encode("text", forKey: .type)
            try container.encode(text, forKey: .text)
        case .part(let partId, let version):
            try container.encode("part", forKey: .type)
            try container.encode(partId, forKey: .partId)
            if let version { try container.encode(version, forKey: .version) } else { try container.encodeNil(forKey: .version) }
        case .newPart(let name, let text):
            try container.encode("newpart", forKey: .type)
            try container.encode(name, forKey: .name)
            try container.encode(text, forKey: .text)
        }
    }

    var partId: String? {
        if case .part(let partId, _) = self { return partId }
        return nil
    }

    var isText: Bool {
        if case .text = self { return true }
        return false
    }
}

/// Who can see a part besides its creator.
nonisolated enum PartVisibility: String, Codable, Equatable, Hashable {
    case `private`, shared, `public`
}

/// A part box as the reader sees it (InstructionPartResponse), so the box draws without asking for
/// the part.
nonisolated struct InstructionPartRef: Codable, Equatable, Hashable {
    var partId: String
    /// The part's name; the name it rendered with when the reader can't see it.
    var name: String
    var creatorName: String?
    var visibility: PartVisibility?
    var role: String?
    /// The block's: the version it is pinned to, or nil when it follows the latest.
    var version: Int?
    /// The part version this instruction version rendered with.
    var renderedVersion: Int?
    var latestVersion: Int?
    /// The reader can't see the part (not shared with them, or deleted): `text` is what it rendered with.
    var unavailable: Bool?
    /// The part no longer exists; nil from a server that doesn't say.
    var deleted: Bool?
    /// The part text this instruction version rendered with.
    var text: String?

    init(partId: String, name: String, creatorName: String? = nil, visibility: PartVisibility? = nil, role: String? = nil,
         version: Int? = nil, renderedVersion: Int? = nil, latestVersion: Int? = nil, unavailable: Bool? = nil, deleted: Bool? = nil, text: String? = nil) {
        self.partId = partId
        self.name = name
        self.creatorName = creatorName
        self.visibility = visibility
        self.role = role
        self.version = version
        self.renderedVersion = renderedVersion
        self.latestVersion = latestVersion
        self.unavailable = unavailable
        self.deleted = deleted
        self.text = text
    }
}

/// The part text a published part block rendered with (FrozenPart.kt).
nonisolated struct FrozenPart: Codable, Equatable, Hashable {
    var name: String
    var version: Int
    var text: String

    init(name: String = "", version: Int = 0, text: String = "") {
        self.name = name
        self.version = version
        self.text = text
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 0
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
    }
}

/// That the caller has a draft of a listed item: what it started from (0: nothing committed yet).
nonisolated struct DraftInfo: Codable, Equatable, Hashable {
    var baseVersion: Int
    var updatedAt: String?
}

/// A new item's id, its author's draft started (POST /instruction/draft, /part/draft).
struct CreatedDraftResponse: Codable, Equatable {
    var id: String
}

struct CreateInstructionDraftRequest: Codable, Equatable {
    var name: String?
    var blocks: [InstructionBlock]?
}

/// The caller's own use of an instruction (GET /instruction/{id}/usage).
struct InstructionUsageResponse: Codable, Equatable {
    /// Conversations that used it, deleted ones included.
    var usageCount: Int
    var lastUsedAt: String?
    /// The conversations that still exist, newest first.
    var conversations: [InstructionUsageConversation]
    /// Conversations past the listing limit, not looked up.
    var omitted: Int?
}

struct InstructionUsageConversation: Codable, Equatable, Identifiable {
    var conversationId: String
    var title: String?
    var firstUsedAt: String?
    var id: String { conversationId }
}

struct CreateInstructionRequest: Codable {
    var instruction: String
    var instructionName: String?
    var existingInstructionId: String?
    /// The content; an instruction that has part blocks is refused (INSTRUCTION_HAS_PARTS) without it.
    var blocks: [InstructionBlock]?
}

// MARK: - Parts (src/models/part.models.ts)

/// One version of a part: a named, versioned piece of prompt text placed in instructions.
struct PartResponse: Codable, Identifiable, Equatable, Hashable {
    var id: String
    /// 0: only its creator's draft exists.
    var version: Int
    var name: String
    var text: String
    var role: String
    var creatorId: String
    var creatorName: String?
    var visibility: PartVisibility
    var createdAt: String?
    var updatedAt: String?
    /// On the list: the caller's draft of it.
    var draft: DraftInfo?
}

struct PartListResponse: Codable, Equatable {
    var parts: [PartResponse]
    /// Pass as `cursor` for the next page; nil on the last one.
    var nextCursor: String?
    /// The code of a message about how a search ran (SEARCH_KEYWORD_ONLY).
    var notice: String?
}

/// What `GET /parts` lists.
nonisolated enum PartScope: String, CaseIterable {
    case mine, shared, library, all
}

/// A part as a version keeps it.
nonisolated struct PartSnapshot: Codable, Equatable {
    var name: String
    var text: String

    init(name: String, text: String) {
        self.name = name
        self.text = text
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
    }
}

struct CreatePartRequest: Codable, Equatable {
    var name: String
    var text: String
    /// The instruction its text was selected in (Make this a part).
    var fromInstructionId: String?
}

struct CreatePartDraftRequest: Codable, Equatable {
    var name: String?
    var text: String?
}

/// An instruction that places a part, as the caller sees it.
struct PartFollower: Codable, Equatable, Identifiable {
    var instructionId: String
    var name: String
    /// "latest" or "pinned".
    var mode: String
    var pinnedVersion: Int?
    var id: String { instructionId }
    var pinned: Bool { mode == "pinned" }
}

/// One whose re-render to the part's latest was refused, with the refusal's code.
struct PartFollowerFailure: Codable, Equatable, Identifiable {
    var instructionId: String
    var name: String
    var code: String
    var id: String { instructionId }
}

struct PartFollowersResponse: Codable, Equatable {
    var followers: [PartFollower]
    /// How many the caller can't see.
    var hidden: Int
    var failed: [PartFollowerFailure]
}

// MARK: - Versioning (src/services/versioningService.ts)

/// One committed version, without its contents.
struct VersionSummary: Codable, Identifiable, Equatable {
    var version: Int
    var createdAt: String?
    var authorId: String
    var authorName: String?
    /// BASELINE | CREATED | COMMITTED | RESTORED | FORKED | IMPORTED | ADMIN | SYSTEM | LEARNED
    var reason: String
    var message: String?
    var details: [String: String]?
    var id: Int { version }
}

/// Your draft of an item, without its contents.
struct DraftSummary: Codable, Equatable {
    var baseVersion: Int
    var rev: Int
    var updatedAt: String?
    var restoredFrom: Int?
}

struct VersionHistoryResponse: Codable {
    var type: String
    var entityId: String
    /// The version chats and the apps run.
    var publishedVersion: Int
    var versions: [VersionSummary]
    var nextBefore: Int?
    var draft: DraftSummary?
}

struct VersionDetail<Snapshot: Codable>: Codable {
    var summary: VersionSummary
    var snapshot: Snapshot?
    /// The item as text, for comparing two versions.
    var text: String
}

struct DraftState<Snapshot: Codable>: Codable {
    var publishedVersion: Int
    /// None when you have no changes: you edit the published version.
    var draft: DraftSummary?
    var snapshot: Snapshot?
    /// The draft started before `publishedVersion`, but only parts re-rendered since: it commits onto it.
    var rebaseable: Bool?

    init(publishedVersion: Int, draft: DraftSummary? = nil, snapshot: Snapshot? = nil, rebaseable: Bool? = nil) {
        self.publishedVersion = publishedVersion
        self.draft = draft
        self.snapshot = snapshot
        self.rebaseable = rebaseable
    }
}

/// A snapshot read only for what comes with it (a version's text, the draft a restore left).
struct AnySnapshot: Codable, Equatable {
    init() {}
    init(from decoder: Decoder) throws {}
    func encode(to encoder: Encoder) throws {}
}

/// An instruction as its draft keeps it: `{name, blocks}`. A snapshot stored before blocks
/// (`{name, instruction}`) reads as one text block.
nonisolated struct InstructionSnapshot: Codable, Equatable {
    var name: String
    var blocks: [InstructionBlock]

    init(name: String, blocks: [InstructionBlock]) {
        self.name = name
        self.blocks = blocks
    }

    /// One text block holding `instruction`.
    init(name: String, instruction: String) {
        self.init(name: name, blocks: [.text(instruction)])
    }

    private enum CodingKeys: String, CodingKey { case name, blocks, instruction }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        if let blocks = try container.decodeIfPresent([InstructionBlock].self, forKey: .blocks) {
            self.blocks = blocks
        } else {
            blocks = [.text(try container.decodeIfPresent(String.self, forKey: .instruction) ?? "")]
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(name, forKey: .name)
        try container.encode(blocks, forKey: .blocks)
    }
}

/// A new agent (CreateGraphAgentRequest in agents.models.ts): its steps keep the editor's temp
/// ids, which the edges and entry point use.
struct CreateGraphAgentRequest: Codable, Equatable {
    struct Node: Codable, Equatable {
        var tempId: String
        var nodeType: String
        var name: String
        var config: String
    }

    var name: String
    var maxIterations: Int
    var entryPoint: String
    var edges: String
    var layout: String?
    var inputName: String?
    /// Omitted: the server makes it a Conversation agent.
    var category: String?
    var nodes: [Node]
}

/// A test run kept with its agent (agentTestRunsService.ts): what was asked, what ran it and
/// how it went.
struct SavedTestRun: Codable, Equatable, Identifiable {
    var id: String
    var graphId: String
    var question: String
    /// The agent version it ran; with `draft`, the version your draft started from.
    var version: Int
    var draft: Bool
    var vendor: String
    var model: String
    var startedAt: String
    var durationMs: Int?
    /// done | stopped | failed
    var status: String
    var inputTokens: Int?
    var outputTokens: Int?
    var costUsd: Double?
}

/// A kept run with its response and activity log.
struct SavedTestRunDetail {
    var run: SavedTestRun
    var response: String
    var activity: [ActivityEvent]
    var error: String?
    var stopReason: String?

    init(data: Data) throws {
        struct Fields: Decodable {
            var run: SavedTestRun
            var response: String
            var error: String?
            var stopReason: String?
        }
        let fields = try JSONDecoder().decode(Fields.self, from: data)
        run = fields.run
        response = fields.response
        error = fields.error
        stopReason = fields.stopReason
        activity = (JSONValue.parse(data)?["activity"]?.array ?? []).compactMap(ActivityEvent.init(json:))
    }
}

struct SaveDraftRequest<Snapshot: Codable>: Codable {
    var baseVersion: Int
    var rev: Int?
    var snapshot: Snapshot
}

struct CommitDraftRequest: Codable {
    var rev: Int
    var message: String?
}

struct CommitDraftResponse: Codable {
    var version: Int
}

struct RestoreVersionRequest: Codable {
    var version: Int
    var rev: Int?
}

struct GetCustomerInstructionListResponse: Codable {
    var instructions: [InstructionResponse]
    /// The code of a message about how a search ran (SEARCH_KEYWORD_ONLY).
    var notice: String?
}

// MARK: - Conversation history (src/models/conversationHistory.models.ts)

struct ConversationSummary: Codable, Identifiable, Equatable {
    var conversationId: String
    var title: String?
    var createdAt: String?
    var updatedAt: String?
    var pinnedAt: String?
    var vendors: [String]?
    var projectId: String?
    var projectName: String?
    /// Conversation this one was forked from (nests under its parent in history).
    var parentConversationId: String?
    /// A reply arrived after its owner last read it: the row shows a dot.
    var unread: Bool?

    init(conversationId: String, title: String? = nil, createdAt: String? = nil, updatedAt: String? = nil, pinnedAt: String? = nil, vendors: [String]? = nil, projectId: String? = nil, projectName: String? = nil, parentConversationId: String? = nil, unread: Bool? = nil) {
        self.conversationId = conversationId
        self.title = title
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.pinnedAt = pinnedAt
        self.vendors = vendors
        self.projectId = projectId
        self.projectName = projectName
        self.parentConversationId = parentConversationId
        self.unread = unread
    }

    var id: String { conversationId }
    var isPinned: Bool { (pinnedAt?.isEmpty == false) }
}

struct GetCustomerConversationsResponse: Codable {
    var conversations: [ConversationSummary]
    var lastEvaluatedKey: String?
}

struct GetPinnedConversationsResponse: Codable {
    var conversations: [ConversationSummary]
}

/// A history Project (folder) grouping conversations.
struct Project: Codable, Identifiable, Equatable {
    var projectId: String
    var name: String
    var createdAt: String?
    var updatedAt: String?
    var id: String { projectId }
}

struct GetProjectsResponse: Codable {
    var projects: [Project]
}

/// POST /conversation/fork — the newly created forked conversation.
struct ForkConversationResponse: Codable {
    var conversationId: String
    var title: String
    var parentConversationId: String?
    var projectId: String?
    var pinnedAt: String?
    var createdAt: String?
    var updatedAt: String?
}

struct CreateProjectRequest: Codable { var name: String }
struct RenameProjectRequest: Codable { var name: String }

// MARK: - Conversation fetch (src/services/conversationService.ts)

struct BackendPrompt: Codable {
    var instructionId: String?
    var instructionVersion: String?
    var prompt: String?
    var attachments: [AttachmentRef]?
}

/// Decoded by hand from `JSONValue` (thinking steps need tool-call argument order).
struct BackendGetConversationResponse {
    struct Item {
        var promptText: String
        var instructionId: String?
        var attachments: [AttachmentRef]
        var promptCreatedAt: String?
        var sender: MessageSender?
        var promptMessageId: String?
        var responses: [Response]
    }

    struct Response {
        var text: String?
        var aiVendor: String?
        var model: String?
        var messageId: String?
        var inFlight: Bool
        var runId: String?
        var inputTokens: Int?
        var outputTokens: Int?
        var totalTokens: Int?
        var tokensReadFromCache: Int?
        var costUsd: Double?
        var usageByModel: [ModelUsageShare]?
        var stopReason: String?
        /// How the turn failed, when it did: the message its stream's error carried.
        var error: ServerMessage?
        /// The turn's activity log (the `ac` events), as persisted with the message.
        var activity: [ActivityEvent]
        var webSources: [WebSource]?
        var generatedAttachments: [AttachmentRef]?
        var learnedFacts: [LearnedFact]?
    }

    var items: [Item]
    var title: String?
    var role: ConversationRole?
    var pendingRunId: String?
    var space: ConversationSpace?
    /// True when the server left the messages out: a build conversation asked for outside the
    /// Mac app.
    var contentWithheld: Bool
    /// What lies before this page; nil when nothing does, or from a server that sends whole chats.
    var older: OlderTurns?

    init?(json: JSONValue) {
        guard let list = json["promptAndResponseList"]?.array else { return nil }
        title = json["title"]?.string
        role = json["role"]?.string.flatMap(ConversationRole.init(rawValue:))
        pendingRunId = json["pendingRunId"]?.string
        space = json["space"]?.string.flatMap(ConversationSpace.init(rawValue:))
        contentWithheld = json["contentWithheld"]?.boolean ?? false
        older = json["older"].flatMap(OlderTurns.init(json:))
        items = list.map { item in
            let prompt = item["prompt"]
            let attachments: [AttachmentRef] = prompt?["attachments"]?.array?.compactMap(Self.attachment) ?? []
            var sender: MessageSender?
            if let s = item["sender"], let id = s["customerId"]?.string {
                sender = MessageSender(customerId: id, name: s["name"]?.string, picture: s["picture"]?.string)
            }
            return Item(
                promptText: prompt?["prompt"]?.string ?? "",
                instructionId: prompt?["instructionId"]?.string,
                attachments: attachments,
                promptCreatedAt: item["promptCreatedAt"]?.string,
                sender: sender,
                promptMessageId: item["promptMessageId"]?.string,
                responses: (item["responses"]?.array ?? []).map { r in
                    Response(
                        text: r["text"]?.string,
                        aiVendor: r["aiVendor"]?.string,
                        model: r["model"]?.string,
                        messageId: r["messageId"]?.string,
                        inFlight: r["inFlight"]?.boolean ?? false,
                        runId: r["runId"]?.string,
                        inputTokens: r["inputTokens"]?.int,
                        outputTokens: r["outputTokens"]?.int,
                        totalTokens: r["totalTokens"]?.int,
                        tokensReadFromCache: r["tokensReadFromCache"]?.int,
                        costUsd: r["costUsd"]?.double,
                        usageByModel: r["usageByModel"]?.array?.compactMap(ModelUsageShare.init(json:)),
                        stopReason: r["stopReason"]?.string,
                        error: r["error"].flatMap { $0["error"]?.string != nil || $0["code"]?.string != nil ? ServerMessage(json: $0) : nil },
                        activity: r["activity"]?.array?.compactMap(ActivityEvent.init(json:)) ?? [],
                        webSources: r["webSources"]?.array?.compactMap(WebSource.init(json:)),
                        generatedAttachments: r["generatedAttachments"]?.array?.compactMap(Self.attachment),
                        learnedFacts: r["learnedFacts"]?.array?.compactMap { fact in
                            guard let id = fact["memoryId"]?.string else { return nil }
                            return LearnedFact(memoryId: id, text: fact["text"]?.string ?? "", kind: fact["kind"]?.string, runId: fact["runId"]?.string)
                        }
                    )
                }
            )
        }
    }

    private static func attachment(_ a: JSONValue) -> AttachmentRef? {
        guard let id = a["attachmentId"]?.string else { return nil }
        return AttachmentRef(attachmentId: id, s3Key: a["s3Key"]?.string, mediaType: a["mediaType"]?.string, filename: a["filename"]?.string, sizeBytes: a["sizeBytes"]?.int)
    }
}

/// An in-flight durable run to reattach to on load, and the response message it feeds.
struct PendingRunRef: Equatable {
    var messageId: String
    var runId: String
}

/// The turns before the oldest loaded one: where the next older page starts, and what the loaded
/// turns can't tell about the ones that aren't. Each older page brings its own, which replaces it.
struct OlderTurns: Equatable {
    /// The server's; sent back as it came.
    var cursor: String
    var turns: Int
    /// The viewer's own replies in those turns, one entry per vendor.
    var usage: [VendorUsage] = []
    /// The last instruction the viewer used in those turns.
    var instructionId: String?

    init(cursor: String, turns: Int, usage: [VendorUsage] = [], instructionId: String? = nil) {
        self.cursor = cursor
        self.turns = turns
        self.usage = usage
        self.instructionId = instructionId
    }

    init?(json: JSONValue) {
        guard let cursor = json["cursor"]?.string, !cursor.isEmpty else { return nil }
        self.init(
            cursor: cursor,
            turns: max(0, json["turns"]?.int ?? 0),
            usage: (json["usage"]?.array ?? []).compactMap(VendorUsage.init(json:)),
            instructionId: json["instruction"]?["instructionId"]?.string.flatMap { $0.isEmpty ? nil : $0 }
        )
    }
}

/// One turn of the whole chat's list (`view=outline`), for the turns that aren't loaded.
struct OutlineTurn: Decodable, Equatable {
    var promptMessageId: String
    var responseMessageIds: [String]
    /// The start of the prompt; the server leaves it empty in a chat with more text than it reads at once.
    var preview: String
}

struct GetConversationResult {
    var conversationId: String
    var blocks: [ConversationBlock]
    var title: String?
    var instructionId: String?
    var role: ConversationRole
    var pendingRunId: String?
    var pendingRuns: [PendingRunRef]
    /// A build conversation: it runs only in the Mac app, so this app shows none of it.
    var opensInMacApp = false
    var older: OlderTurns?
}

// MARK: - Conversation title (src/models/createConversationTitle.models.ts)

struct CreateConversationTitleRequest: Codable {
    var conversationId: String
    var prompt: String
    var instructionName: String?
}

struct CreateConversationTitleResponse: Codable {
    var title: String?
}

// MARK: - Agents (src/models/agents.models.ts)

struct AgentNode: Codable, Identifiable, Equatable, Hashable {
    var nodeId: String
    var nodeType: String
    var name: String
    var config: String
    /// Server-resolved name of the instruction the config points at.
    var instructionName: String?

    var id: String { nodeId }
}

/// Coarse grouping of agents by what they power (server always resolves one).
enum AgentCategory: String, Codable, CaseIterable {
    case conversation = "CONVERSATION"
    /// Agents with a Coding agent step. They run on the Mac app's Build page, never in a chat.
    case code = "CODE"
    case memory = "MEMORY"
    case titleCreator = "TITLE_CREATOR"
    case instructions = "INSTRUCTIONS"
}

struct Agent: Codable, Identifiable, Equatable {
    var graphId: String
    var name: String
    var isDefault: Bool
    var entryPoint: String
    var maxIterations: Int
    var edges: String
    var nodes: [AgentNode]
    var layout: String?
    /// The agent's name for the person's message; nil reads "Prompt".
    var inputName: String?
    /// True for admin-published System-owned agents (shared, read-only). Editing
    /// requires forking first (POST .../fork).
    var isSystem: Bool?
    /// Non-null when the graph backs an internal request flow (CONVERSATION_TITLE,
    /// NOTE_TITLE, …). Conversation agent pickers exclude these.
    var requestType: String?
    var category: String?
    var createdAt: String?
    var updatedAt: String?
    /// Chat turns run on the agent; test runs from the editor aren't counted.
    var usageCount: Int?
    var lastUsedAt: String?
    /// A ready-made agent to start from (Use template).
    var isTemplate: Bool?
    /// The published version: what chats run.
    var version: Int?

    var id: String { graphId }

    /// The node type of a Coding agent step (CODING_AGENT_NODE_TYPE).
    static let codingAgentNodeType = "CODING_AGENT"

    /// Whether the agent has a Coding agent step, which makes it a Code agent.
    var hasCodingAgentStep: Bool {
        nodes.contains { $0.nodeType == Self.codingAgentNodeType }
    }

    /// The category to filter/act on. An agent with a Coding agent step is Code whatever an older
    /// response says; otherwise the stored category, or CONVERSATION for a response predating
    /// categories.
    var resolvedCategory: AgentCategory {
        if hasCodingAgentStep { return .code }
        return category.flatMap(AgentCategory.init(rawValue:)) ?? .conversation
    }

    /// Empty agent used to open the editor in "create" mode.
    static let blank = Agent(
        graphId: "", name: "", isDefault: false, entryPoint: "",
        maxIterations: 10, edges: "[]", nodes: [], layout: nil, inputName: nil, isSystem: nil,
        requestType: nil, category: nil, createdAt: nil, updatedAt: nil
    )
}

extension Agent {
    /// The single agent treated as the default: explicit pick when it still
    /// exists, else own default graph, else the System-published default.
    /// Mirrors effectiveDefaultAgentId in agents.models.ts.
    static func effectiveDefaultId(_ agents: [Agent], selectedAgentId: String?) -> String? {
        if let selectedAgentId, agents.contains(where: { $0.graphId == selectedAgentId }) {
            return selectedAgentId
        }
        let fallback = agents.first { $0.isSystem != true && $0.isDefault }
            ?? agents.first { $0.isSystem == true && $0.isDefault }
        return fallback?.graphId
    }
}

struct GetCustomerAgentsResponse: Codable {
    var agents: [Agent]
}

struct UpdateAgentNodePatch: Codable {
    var nodeId: String
    var name: String?
    var config: String?
}

struct UpdateAgentRequest: Codable {
    var name: String?
    var isDefault: Bool?
    var category: String?
    var maxIterations: Int?
    var entryPoint: String?
    var edges: String?
    var nodes: [UpdateAgentNodePatch]?
}

// MARK: - Users / profile (src/models/user.models.ts)

struct SearchUserResponse: Codable, Identifiable, Equatable {
    var customerId: String
    var name: String?
    var username: String
    var picture: String?
    var role: String?            // VIEW | EDIT

    var id: String { customerId }
}

struct CustomerProfileResponse: Codable, Equatable {
    var customerId: String
    var name: String?
    var email: String?
    var username: String?
    var picture: String?
    var isDiscoverable: Bool
}

// MARK: - Models list (src/models/getTextGenerationModels.models.ts)

struct AIVendorModelList: Codable, Equatable {
    var aiVendor: AIVendor
    var modelsList: [String]
}

struct GetTextGenerationModelsResponse: Codable {
    var aiVendorModelList: [AIVendorModelList]
}

// MARK: - Usage (src/services/getAIUsageService.ts)

struct AIUsageMetrics: Codable {
    var inputTokens: Int?
    var outputTokens: Int?
    var totalTokens: Int?
    var tokensReadFromCache: Int?
    /// Exact USD cost of the message, computed and persisted server-side.
    var costUsd: Double?
    /// The reply split by model when it ran on more than one; the totals above stay the whole turn's.
    var usageByModel: [ModelUsageShare]?
}

// MARK: - Developer API keys (src/models/developerApiKeys.models.ts)

struct CreateDeveloperApiKeyRequest: Codable {
    var name: String
}

struct DeveloperApiKeyCreatedResponse: Codable {
    var keyId: String
    var name: String
    var apiKey: String
    var prefix: String
    var createdAt: String
}

/// Requests and cost for the last 30 UTC days and all time; nil when usage couldn't be read.
struct DeveloperApiKeyUsage: Codable, Equatable {
    var requests30d: Int?
    var costUsd30d: Double?
    var requestsAllTime: Int?
    var costUsdAllTime: Double?
}

struct DeveloperApiKeySummary: Codable, Identifiable, Equatable {
    var keyId: String
    var name: String
    var prefix: String
    var createdAt: String?
    var lastUsedAt: String?
    var requests30d: Int?
    var costUsd30d: Double?
    var requestsAllTime: Int?
    var costUsdAllTime: Double?

    var id: String { keyId }
}

struct ListDeveloperApiKeysResponse: Codable {
    var keys: [DeveloperApiKeySummary]
    /// Sums over every key; absent from servers older than per-key usage.
    var totals: DeveloperApiKeyUsage?
}

// MARK: - AI config preferences (src/models/*.ts save config)

struct SaveAIConfigPreferencesRequest: Codable {
    var aiConfigPreferences: SavePreferences

    struct SavePreferences: Codable {
        var preferredModels: [AIConfig]?
        var preferredAgentId: String?
        var embeddingModel: String?
        var embeddingModelConversations: String?
        var embeddingModelNotes: String?
        var memoryLearnFromChats: Bool?
        var memoryLearnFromNotes: Bool?
        var memoryUseInReplies: Bool?
        var indexChats: Bool?
        /// Context settings; nil ones keep their stored value, out-of-range ones are refused.
        var contextSnapshotsEnabled: Bool?
        var contextSummarizeAtPercent: Int?
        var contextTurnsPerSnapshot: Int?
        var contextSnapshotSize: String?
        var contextRebuildEvery: Int?
        /// A blank model goes back to automatic.
        var contextSnapshotModel: AIConfig?
    }
}

// MARK: - Account (src/services/accountService.ts)

/// `DELETE /account` body; the server refuses any other confirmation.
struct DeleteAccountRequest: Codable, Equatable {
    static let confirmationWord = "DELETE"
    var confirmation = DeleteAccountRequest.confirmationWord
}

/// DELETE /api/v1/account: what the deletion can't do for the person to know (ACCOUNT_LOGIN_NOT_DELETED).
nonisolated struct DeleteAccountResponse: Decodable {
    var notices: [ServerMessage]?
}

struct DeleteCredentialsResponse: Codable {
    var deleted: Int?
}

// MARK: - Vendor API keys / configs storage

struct StoreCustomerVendorApiKeyRequest: Codable {
    var aiVendor: String
    var apiKey: String
}

/// `POST /store-api-key` as sent: the key sealed on this device in place of `apiKey` (UA-635).
struct StoreCustomerVendorApiKeyBody: SealedKeyBody {
    var aiVendor: String
    var sealed: SealedCredential
    var knownSavedAt: String?
}

/// `POST /store-vector-db-config` as sent: the `{endpoint, token}` document sealed on this device (UA-635).
struct StoreCustomerVectorDBConfigBody: SealedKeyBody {
    var vendor: String
    var sealed: SealedCredential
    var knownSavedAt: String?
}

struct StoreCustomerVendorApiKeyResponse: Codable {
    var apiKeyStatus: AIVendorAPIKeyStatus
}

struct StoreCustomerVendorConfigRequest: Codable {
    var aiVendor: String
    var model: String
    var priority: Int
    /// Default reasoning effort for the vendor (nil = vendor default).
    var thinkingLevel: String?
}

struct StoreCustomerVectorDBConfigRequest: Codable {
    var vendor: String
    var endpoint: String
    var token: String
}

struct StoreCustomerVectorDBConfigResponse: Codable {
    var configStatus: VectorDBConfigStatus
}

// MARK: - Sharing

struct ShareRequest: Codable {
    var conversationId: String?
    var instructionId: String?
    var targetCustomerId: String
    var role: String             // VIEW | EDIT
}

struct UpdateUsernameRequest: Codable {
    var username: String
}

struct UpdateDiscoverabilityRequest: Codable {
    var isDiscoverable: Bool
}
