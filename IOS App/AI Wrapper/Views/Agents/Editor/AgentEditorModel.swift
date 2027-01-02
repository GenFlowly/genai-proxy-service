import Combine
import Foundation

/// An agent as one of its versions keeps it (GraphAgentEditorPage.tsx AgentSnapshot): the
/// editor's graph and its category.
nonisolated struct AgentSnapshot: Codable, Equatable {
    struct Node: Codable, Equatable {
        var nodeId: String
        var nodeType: String
        var name: String
        var config: String
    }

    var name: String
    var category: String?
    var maxIterations: Int
    var inputName: String?
    var entryPoint: String
    var edges: String
    var layout: String?
    var nodes: [Node]

    init(_ graph: AgentGraph, category: String) {
        name = graph.name
        self.category = category
        maxIterations = graph.maxIterations
        inputName = graph.inputName
        entryPoint = graph.entryPoint
        edges = graph.edges
        layout = graph.layout
        nodes = graph.nodes.map { Node(nodeId: $0.nodeId, nodeType: $0.nodeType, name: $0.name, config: $0.config) }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(name, forKey: .name)
        try container.encode(category, forKey: .category)
        try container.encode(maxIterations, forKey: .maxIterations)
        try container.encode(inputName, forKey: .inputName)
        try container.encode(entryPoint, forKey: .entryPoint)
        try container.encode(edges, forKey: .edges)
        try container.encode(layout, forKey: .layout)
        try container.encode(nodes, forKey: .nodes)
    }

    /// A saved draft as the editor opens it (graphOfSnapshot).
    func graph(of agent: Agent) -> AgentGraph {
        AgentGraph(
            graphId: agent.graphId, name: name, isDefault: agent.isDefault, entryPoint: entryPoint,
            maxIterations: maxIterations, inputName: (inputName ?? "").isEmpty ? nil : inputName,
            edges: edges, layout: (layout ?? "").isEmpty ? nil : layout,
            nodes: nodes.map { GraphNode(nodeId: $0.nodeId, nodeType: $0.nodeType, name: $0.name, config: $0.config) }
        )
    }

    /// Whether two snapshots are the same agent: each step's config by its values, so a
    /// setting switched off and back on doesn't count as a change (AgentEditor's comparable).
    static func sameAgent(_ a: AgentSnapshot, _ b: AgentSnapshot) -> Bool {
        a.comparable == b.comparable && a.category == b.category
    }

    private var comparable: String {
        func sorted(_ value: JSONValue) -> JSONValue {
            switch value {
            case .object(let pairs): return .object(pairs.sorted { $0.0 < $1.0 }.map { ($0.0, sorted($0.1)) })
            case .array(let items): return .array(items.map(sorted))
            default: return value
            }
        }
        let nodesJSON = JSONValue.array(nodes.map { node in
            let config = JSONValue.parse(node.config)?.jsNormalized ?? .string(node.config)
            return .object([("config", sorted(config)), ("name", .string(node.name)), ("nodeId", .string(node.nodeId)), ("nodeType", .string(node.nodeType))])
        })
        return JSONValue.object([
            ("edges", .string(edges)), ("entryPoint", .string(entryPoint)), ("inputName", inputName.map { .string($0) } ?? .null),
            ("layout", layout.map { .string($0) } ?? .null), ("maxIterations", .num(maxIterations)), ("name", .string(name)), ("nodes", nodesJSON),
        ]).jsStringify
    }
}

/// An instruction the steps can use: its latest version, with every listed version's text
/// (GraphAgentEditorPage.tsx toInstructionOptions).
nonisolated struct InstructionOption: Equatable, Identifiable {
    let id: String
    let name: String
    let latestVersion: Int
    let text: String
    var versionTexts: [Int: String]

    static func options(_ list: [InstructionResponse]) -> [InstructionOption] {
        var latest: [String: InstructionResponse] = [:]
        var texts: [String: [Int: String]] = [:]
        for instruction in list {
            if (latest[instruction.id]?.version ?? -1) < instruction.version { latest[instruction.id] = instruction }
            texts[instruction.id, default: [:]][instruction.version] = instruction.instruction
        }
        return latest.values
            .map { InstructionOption(id: $0.id, name: $0.name, latestVersion: $0.version, text: $0.instruction, versionTexts: texts[$0.id] ?? [:]) }
            .sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
    }

    /// The text a step with this instruction runs on: the pinned version's, or the latest's.
    func text(pinned: Int?) -> String? {
        if let pinned, pinned != latestVersion { return versionTexts[pinned] }
        return text
    }
}

/// A value renamed in the editor since the agent was last checked.
nonisolated struct KeyRename: Equatable {
    let from: String
    let to: String
    let label: String
}

/// What a step's instruction opens over the editor: a new instruction, or one to edit.
enum InstructionScreen: Identifiable, Equatable {
    case create
    case edit(String)

    var id: String {
        switch self {
        case .create: return "new"
        case .edit(let id): return id
        }
    }
}

/// The agent editor's state: the agent as edited so far, its draft and commit, and what the
/// steps' settings offer (instructions, models, helpers, the values each step can read).
/// Mirrors AgentEditor.tsx with its host page, GraphAgentEditorPage.tsx.
@MainActor
final class AgentEditorModel: ObservableObject {
    @Published private(set) var agent: Agent
    /// The agent as edited so far.
    @Published private(set) var graph: AgentGraph
    /// The committed agent changes are counted against.
    @Published private(set) var baseline: AgentGraph
    /// The category picked for the agent; Code comes only with a Coding agent step.
    @Published private(set) var pickedCategory: AgentCategory
    @Published var expanded: [String] = []
    @Published private(set) var checkedKeys: ReadableKeys?
    @Published private(set) var renames: [KeyRename] = []
    @Published private(set) var instructions: [InstructionOption] = []
    @Published private(set) var helpers: [LibraryHelper] = []
    @Published private(set) var vendorModels: [String: [String]] = [:]
    /// The account's own tools; nil until they've loaded.
    @Published private(set) var ownTools: [OwnToolOption]?
    @Published var errorMessage: String?
    @Published private(set) var forking = false
    @Published private(set) var opened = false
    /// A new agent (/agents/new): nothing is stored until Save creates it, so it has no draft.
    let isNew: Bool
    @Published private(set) var saving = false
    /// The Instructions screen opened over the editor, from a step's instruction.
    @Published var instructionScreen: InstructionScreen?

    let draft: VersionedDraft<AgentSnapshot>
    private var getToken: () async throws -> String = { throw APIError(status: 401, message: "Not signed in") }
    private var checkTask: Task<Void, Never>?
    private var checkSeq = 0
    private var forwarding: AnyCancellable?

    init(agent: Agent) {
        self.agent = agent
        isNew = false
        let baseline = Self.baseline(of: agent)
        self.baseline = baseline
        graph = baseline
        pickedCategory = Self.picked(nil, agent)
        draft = VersionedDraft(type: "agents", id: agent.graphId, same: AgentSnapshot.sameAgent)
        forwarding = draft.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
    }

    /// A new agent with no steps, named `name`, until Save stores it.
    init(newAgentNamed name: String) {
        let blank = StepsModel.blankGraph(name)
        agent = Agent(graphId: "", name: name, isDefault: false, entryPoint: blank.entryPoint, maxIterations: blank.maxIterations, edges: blank.edges, nodes: [])
        isNew = true
        let baseline = GraphCanonical.canonical(RouteModel.withRouteSteps(blank))
        self.baseline = baseline
        graph = baseline
        pickedCategory = .conversation
        draft = VersionedDraft(type: "agents", id: "", same: AgentSnapshot.sameAgent)
        forwarding = draft.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() }
    }

    /// A new agent's edits so far, which leaving would lose.
    var unsaved: Bool { isNew && (graph != baseline || pickedCategory != .conversation) }

    /// What Save sends for a new agent: every step keeps its temp id.
    static func createRequest(_ graph: AgentGraph, category: AgentCategory) -> CreateGraphAgentRequest {
        CreateGraphAgentRequest(
            name: graph.name,
            maxIterations: graph.maxIterations,
            entryPoint: graph.entryPoint,
            edges: graph.edges,
            layout: graph.layout,
            inputName: (graph.inputName ?? "").isEmpty ? nil : graph.inputName,
            category: category.rawValue,
            nodes: graph.nodes.map { .init(tempId: $0.nodeId, nodeType: $0.nodeType, name: $0.name, config: $0.config) }
        )
    }

    /// Stores a new agent; nil when the server refused it, with its reason in `errorMessage`.
    func create() async -> Agent? {
        guard isNew, !saving else { return nil }
        errorMessage = nil
        saving = true
        defer { saving = false }
        do {
            return try await AgentsService.createGraph(token: try await getToken(), request: Self.createRequest(graph, category: category))
        } catch {
            errorMessage = (error as? APIError)?.message ?? L("agentsPage.graphEditorPage.saveFailed")
            return nil
        }
    }

    var readOnly: Bool { agent.isSystem == true }
    var editable: Bool { !readOnly }

    private static func graphOf(_ agent: Agent) -> AgentGraph {
        AgentGraph(
            graphId: agent.graphId, name: agent.name, isDefault: agent.isDefault, entryPoint: agent.entryPoint,
            maxIterations: agent.maxIterations, inputName: (agent.inputName ?? "").isEmpty ? nil : agent.inputName,
            edges: agent.edges, layout: agent.layout,
            nodes: agent.nodes.map { GraphNode(nodeId: $0.nodeId, nodeType: $0.nodeType, name: $0.name, config: $0.config) }
        )
    }

    /// Routing a step did itself opens as a Route step after it; saving stores it.
    static func baseline(of agent: Agent) -> AgentGraph {
        GraphCanonical.canonical(RouteModel.withRouteSteps(graphOf(agent)))
    }

    /// The category picked for a saved agent: the draft's pick, else the published one. Code
    /// is never a pick, so it reads as Conversation.
    private static func picked(_ choice: String?, _ agent: Agent) -> AgentCategory {
        let picked = choice.flatMap(AgentCategory.init(rawValue:)) ?? agent.category.flatMap(AgentCategory.init(rawValue:))
        return picked.map { $0 == .code ? .conversation : $0 } ?? .conversation
    }

    var hasCodingStep: Bool { graph.nodes.contains { $0.nodeType == Agent.codingAgentNodeType } }
    /// A Coding agent step overrides the pick with Code, so removing the last one brings it back.
    var category: AgentCategory { hasCodingStep ? .code : pickedCategory }
    var publishedCategory: AgentCategory { agent.resolvedCategory }
    var categoryChoices: [AgentCategory] { hasCodingStep ? [.code] : AgentCategory.allCases.filter { $0 != .code } }

    var issues: [GraphIssue] { GraphValidation.validate(graph) }

    /// Said on a step that still names a missing model; the agent can be saved all the same.
    func modelNote(_ node: GraphNode) -> String? {
        guard !missingModels.isEmpty, let named = AgentGraph.config(of: node).object("model_preference") else { return nil }
        let gone = missingModels.first { $0.model == named.string("model") && $0.aiVendor == named.string("vendor")?.uppercased() }
        return gone.map { L("agentsPage.graphEditorPage.modelGone", ["model": $0.runsOn]) }
    }

    var publishedVersion: Int { agent.version ?? 1 }

    /// The check's values with this session's renames, and the person's message under its name.
    var readableKeys: ReadableKeys? {
        guard var keys = checkedKeys else { return nil }
        if !renames.isEmpty {
            keys = keys.mapValues { values in
                values.map { value in
                    renames.reduce(value) { v, r in v.key == r.from ? ReadableKey(key: r.to, label: r.label, sourceStepId: v.sourceStepId, sourceType: v.sourceType, fields: v.fields) : v }
                }
            }
        }
        return StepVariables.withInputName(keys, graph.inputName)
    }

    /// Every value the check names, for the tags' names and colors.
    var knownValues: [ReadableKey] {
        var all: [ReadableKey] = []
        for id in (readableKeys ?? [:]).keys.sorted() {
            for value in readableKeys?[id] ?? [] where !all.contains(where: { $0.key == value.key }) { all.append(value) }
        }
        return all
    }

    // MARK: Opening

    func open(getToken: @escaping () async throws -> String) async {
        self.getToken = getToken
        async let instructionsLoad: Void = loadInstructions()
        async let helpersLoad: Void = loadHelpers()
        async let ownToolsLoad: Void = loadOwnTools()
        if editable && !isNew {
            draft.onStale = { [weak self] in Task { await self?.reload() } }
            await draft.load(published: AgentSnapshot(baseline, category: publishedCategory.rawValue), version: publishedVersion, restoreFrom: nil, getToken: getToken)
            showDraft()
        }
        opened = true
        scheduleCheck()
        if editable && !isNew { draft.update(AgentSnapshot(graph, category: category.rawValue)) }
        _ = await (instructionsLoad, helpersLoad, ownToolsLoad)
    }

    /// The steps of your draft, or of the committed agent when there is none.
    private func showDraft() {
        let snapshot = draft.autosave.hasDraft ? draft.snapshot : nil
        graph = snapshot.map { GraphCanonical.canonical(RouteModel.withRouteSteps($0.graph(of: agent))) } ?? baseline
        pickedCategory = Self.picked(snapshot?.category, agent)
    }

    /// The agent as committed now, after a commit or a refused one.
    func reload() async {
        guard let token = try? await getToken(), let fresh = try? await AgentsService.getAgent(token: token, graphId: agent.graphId) else { return }
        apply(fresh)
    }

    private func apply(_ fresh: Agent) {
        agent = fresh
        baseline = Self.baseline(of: fresh)
        graph = baseline
        pickedCategory = Self.picked(nil, fresh)
        renames = []
        let kept = Set(graph.nodes.map(\.nodeId))
        expanded = expanded.filter(kept.contains)
        draft.setPublished(AgentSnapshot(baseline, category: publishedCategory.rawValue), version: publishedVersion)
        // The committed agent's steps have their stored ids now: the draft follows them.
        if editable { draft.update(AgentSnapshot(graph, category: category.rawValue)) }
        scheduleCheck()
    }

    func loadInstructions() async {
        guard let token = try? await getToken(), let list = try? await InstructionService.getCustomerInstructions(token: token) else { return }
        // A new instruction that is only its owner's draft has no version a step can run.
        let known = instructions
        instructions = InstructionOption.options(list.instructions.filter { $0.version > 0 }).map { option in
            var option = option
            for (version, text) in known.first(where: { $0.id == option.id })?.versionTexts ?? [:] where option.versionTexts[version] == nil {
                option.versionTexts[version] = text
            }
            return option
        }
    }

    /// The text of an older version a step pins: the list holds only the latest of each.
    func loadVersionText(instructionId: String, version: Int) async {
        guard let index = instructions.firstIndex(where: { $0.id == instructionId }),
              version != instructions[index].latestVersion, instructions[index].versionTexts[version] == nil,
              let token = try? await getToken(),
              let fetched = try? await InstructionService.getInstructionVersion(token: token, instructionId: instructionId, version: version),
              let current = instructions.firstIndex(where: { $0.id == instructionId }) else { return }
        instructions[current].versionTexts[version] = fetched.instruction
    }

    /// The account's own tools (GET /api/v1/tools), grouped by the connectors' labels; a
    /// connector list that fails only costs the labels.
    func loadOwnTools() async {
        guard let token = try? await getToken(), let tools = try? await ToolsService.listTools(token: token) else { return }
        let connectors = (try? await ConnectorsService.listConnectors(token: token)) ?? []
        ownTools = OwnTools.options(tools, connectors)
    }

    func loadHelpers() async {
        guard let token = try? await getToken(), let list = try? await HelpersService.list(token: token) else { return }
        helpers = list
    }

    func models(for vendor: String) async {
        guard !vendor.isEmpty, vendorModels[vendor] == nil, let token = try? await getToken() else { return }
        let response = try? await TextGenerationModelsService.getModels(token: token, vendors: [AIVendor(vendor)])
        vendorModels[vendor] = response?.aiVendorModelList.first { $0.aiVendor.rawValue == vendor }?.modelsList ?? []
    }

    // MARK: Edits

    /// Every edit goes through here: a Parallel step's join follows its branches, the graph
    /// takes its canonical form, and the draft saves a moment later.
    func change(_ next: AgentGraph) {
        guard editable else { return }
        let joined = next.nodes.filter { $0.nodeType == "PARALLEL" }.reduce(next) { FlowModel.withJoin($0, $1.nodeId) }
        graph = GraphCanonical.canonical(joined)
        afterEdit()
    }

    /// An edit of the agent's own fields (name, max rounds), which leaves the steps as they are.
    func editAgent(_ edit: (inout AgentGraph) -> Void) {
        guard editable else { return }
        edit(&graph)
        afterEdit()
    }

    func setCategory(_ value: AgentCategory) {
        guard editable, value != .code else { return }
        pickedCategory = value
        afterEdit()
    }

    private func afterEdit() {
        if !isNew { draft.update(AgentSnapshot(graph, category: category.rawValue)) }
        scheduleCheck()
    }

    /// A value a step writes was renamed: it reads by its new name before the next check.
    func renamed(from: String, to: String, label: String) {
        if from != to || !label.isEmpty { renames.append(KeyRename(from: from, to: to, label: label)) }
    }

    /// The draft's check, a moment after each edit: each step's variables come from it.
    private func scheduleCheck() {
        checkTask?.cancel()
        checkSeq += 1
        let seq = checkSeq
        let graph = graph
        let category = category.rawValue
        let saved = !readOnly
        checkTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled, let self else { return }
            do {
                let token = try await self.getToken()
                let result = saved
                    ? try await AgentsService.checkDraft(token: token, graph: graph, category: category)
                    : try await AgentsService.validation(token: token, graphId: self.agent.graphId)
                if seq == self.checkSeq {
                    self.checkedKeys = result.readableKeys
                    self.renames = []
                }
            } catch {
                if seq == self.checkSeq, !(error is CancellationError) { self.checkedKeys = nil }
            }
        }
    }

    // MARK: Steps open for editing

    func isOpen(_ id: String) -> Bool { expanded.contains(id) }

    /// Opens a step and the flow steps it sits in, so it shows.
    func openStep(_ id: String, in graph: AgentGraph? = nil) {
        let opening = (FlowModel.flowsAround(graph ?? self.graph, id) + [id]).filter { !expanded.contains($0) }
        expanded += opening
    }

    func closeStep(_ id: String) { expanded.removeAll { $0 == id } }

    func toggleStep(_ id: String) { isOpen(id) ? closeStep(id) : openStep(id) }

    // MARK: Commit, fork, helpers

    /// Commit saves what's waiting, then makes the draft the next version.
    func commit() async -> Int? {
        errorMessage = nil
        guard let version = await draft.commit() else { return nil }
        await reload()
        return version
    }

    func fork() async -> Agent? {
        forking = true
        errorMessage = nil
        defer { forking = false }
        do {
            return try await AgentsService.forkAgent(token: try await getToken(), graphId: agent.graphId)
        } catch {
            errorMessage = (error as? APIError)?.message ?? L("agentsPage.editAgentPage.forkFailed")
            return nil
        }
    }

    func saveHelper(_ draft: HelperDraft, id: String?) async throws -> LibraryHelper {
        let saved = try await HelpersService.save(token: try await getToken(), draft: draft, helperId: id)
        await loadHelpers()
        return saved
    }

    func deleteHelper(_ id: String) async throws -> HelperDeleteResult {
        let result = try await HelpersService.delete(token: try await getToken(), helperId: id)
        if result == .deleted { await loadHelpers() }
        return result
    }

    /// Drops your draft: the editor goes back to the committed agent, or to the draft that was saved somewhere else since.
    func discardDraft() async -> VersionedDraft<AgentSnapshot>.Discarded? {
        guard let discarded = await draft.discard() else { return nil }
        showDraft()
        renames = []
        scheduleCheck()
        return discarded
    }

    func leave() { if !isNew { draft.leave() } }

    // MARK: Vendors

    /// The account's key statuses, for the vendors a step may pick.
    @Published var keyStatuses: [AIVendorAPIKeyStatus] = []
    /// The models that this agent names and their vendors no longer have, as its last background runs found out.
    @Published var missingModels: [MissingModel] = []

    private var validKeyStatuses: [AIVendorAPIKeyStatus] {
        keyStatuses.filter { $0.status == APIKeyStatus.valid || $0.isAPIKeyValid == true }
    }

    /// A step's model preference: only vendors the account has a valid key for (the graph
    /// runs on the account's own keys).
    var keyedVendors: [(id: String, label: String)] {
        validKeyStatuses.map { ($0.aiVendor, vendorLabel($0.aiVendor)) }
    }

    func vendorLabel(_ vendor: String) -> String { ProviderCatalog.shared.displayName(for: vendor) }

    /// Helpers run on any vendor the account has a key for; the other built-in providers,
    /// and any a helper already uses, are listed without one.
    var helperVendors: [(id: String, label: String, hasKey: Bool)] {
        let keyed = Set(validKeyStatuses.map { ProviderCatalog.catalogId(forStored: $0.aiVendor) })
        let inUse = Set(helpers.compactMap(\.vendor))
        let providers = ProviderCatalog.shared.providers
        let listed = providers.filter { $0.native == true || keyed.contains($0.id) || inUse.contains($0.id) }
        let unlisted = inUse.sorted().filter { vendor in !providers.contains { $0.id == vendor } }
        return listed.map { ($0.id, $0.displayName, keyed.contains($0.id)) } + unlisted.map { ($0, vendorLabel($0), keyed.contains($0)) }
    }

    func providerModels(_ vendor: String) -> [String] {
        ProviderCatalog.shared.providers.first { $0.id == vendor }?.models.map(\.name) ?? []
    }
}
