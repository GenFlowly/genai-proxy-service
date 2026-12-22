import Foundation

// The account's helper library (AgentStepsWidget/helperLibrary.ts, GET /api/v1/helpers).

nonisolated struct HelperUsage: Codable, Equatable, Hashable {
    var agentId: String
    var name: String
}

/// A helper from the account's library.
nonisolated struct LibraryHelper: Codable, Equatable, Identifiable {
    var id: String
    var name: String
    /// When to use it: the calling agent reads this to decide.
    var description: String
    var prompt: String?
    var instructionId: String?
    var instructionVersion: Int?
    /// nil: the calling agent's vendor and model.
    var vendor: String?
    var model: String?
    var tools: [String]
    var maxRounds: Int?
    var maxTurnTokens: Int?
    var builtIn: Bool
    var usedBy: [HelperUsage]
}

/// What Save sends (POST or PUT /api/v1/helpers).
nonisolated struct HelperDraft: Codable, Equatable {
    var name: String
    var description: String
    var prompt: String?
    var instructionId: String?
    var instructionVersion: Int?
    var vendor: String?
    var model: String?
    var tools: [String]
    var maxRounds: Int?
    var maxTurnTokens: Int?

    static let empty = HelperDraft(name: "", description: "", tools: [])

    init(name: String, description: String, prompt: String? = nil, instructionId: String? = nil, instructionVersion: Int? = nil, vendor: String? = nil, model: String? = nil, tools: [String], maxRounds: Int? = nil, maxTurnTokens: Int? = nil) {
        self.name = name
        self.description = description
        self.prompt = prompt
        self.instructionId = instructionId
        self.instructionVersion = instructionVersion
        self.vendor = vendor
        self.model = model
        self.tools = tools
        self.maxRounds = maxRounds
        self.maxTurnTokens = maxTurnTokens
    }

    init(_ helper: LibraryHelper) {
        self.init(
            name: helper.name, description: helper.description, prompt: helper.prompt,
            instructionId: helper.instructionId, instructionVersion: helper.instructionVersion,
            vendor: helper.vendor, model: helper.model, tools: helper.tools,
            maxRounds: helper.maxRounds, maxTurnTokens: helper.maxTurnTokens
        )
    }

    /// Every key goes out, nulls included, as the web sends a draft.
    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(name, forKey: .name)
        try container.encode(description, forKey: .description)
        try container.encode(prompt, forKey: .prompt)
        try container.encode(instructionId, forKey: .instructionId)
        try container.encode(instructionVersion, forKey: .instructionVersion)
        try container.encode(vendor, forKey: .vendor)
        try container.encode(model, forKey: .model)
        try container.encode(tools, forKey: .tools)
        try container.encode(maxRounds, forKey: .maxRounds)
        try container.encode(maxTurnTokens, forKey: .maxTurnTokens)
    }
}

nonisolated enum HelperLibraryModel {
    /// The tools a helper may use, in the form's order: never Memories or Helpers.
    static let toolIds = ["knowledge", "web", "todos", "files", "pdf"]
    static var tools: [StepTool] { toolIds.map(StepTools.tool) }

    /// The helper ids the step lists.
    static func helperIds(_ graph: AgentGraph, _ id: String) -> [String] {
        graph.config(id).strings("helperIds") ?? []
    }

    /// Sets the helper ids the step lists; none removes the key.
    static func setHelperIds(_ graph: AgentGraph, _ id: String, _ ids: [String]) -> AgentGraph {
        var unique: [String] = []
        for helperId in ids where !unique.contains(helperId) { unique.append(helperId) }
        return graph.patchingConfig(id, [("helperIds", unique.isEmpty ? nil : .strings(unique))])
    }

    /// The helper's tools as the switches name them, in the form's order.
    static func toolsOf(_ helper: LibraryHelper) -> [StepTool] {
        tools.filter { tool in tool.names.contains { helper.tools.contains($0) } }
    }

    /// "A", "A and B", "A, B and C".
    static func joinNames(_ names: [String]) -> String {
        if names.count <= 1 { return names.joined() }
        return names.dropLast().joined(separator: ", ") + " \(L("agentEditor.helpers.and")) " + names[names.count - 1]
    }
}

nonisolated struct HelperListResponse: Codable {
    var helpers: [LibraryHelper]
}

nonisolated struct HelperInUseResponse: Codable {
    var usedBy: [HelperUsage]
}

/// A delete either went through, or the helper is still used by these agents (409).
nonisolated enum HelperDeleteResult: Equatable {
    case deleted
    case inUse([HelperUsage])
}

// MARK: - The agent check (agentsService.ts checkAgentDraft / getAgentValidation)

nonisolated struct AgentValidationIssue: Codable, Equatable {
    var stepId: String?
    var field: String?
    var message: String
}

nonisolated struct AgentValidationResponse: Codable, Equatable {
    var valid: Bool
    var issues: [AgentValidationIssue]
    var readableKeys: ReadableKeys
}
