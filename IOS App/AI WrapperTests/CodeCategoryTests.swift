import Foundation
import Testing
@testable import AI_Wrapper

/// Agents with a Coding agent step are Code agents: listed under Code on the Agents page and
/// never offered for a chat, since they run only on the Mac app's Build page (UA-324).
@MainActor
struct CodeCategoryTests {
    private func agent(_ id: String, category: String?, nodeTypes: [String] = ["GENERATION"], system: Bool = false, requestType: String? = nil) -> Agent {
        Agent(
            graphId: id, name: id, isDefault: false, entryPoint: "n0", maxIterations: 5, edges: "[]",
            nodes: nodeTypes.enumerated().map { AgentNode(nodeId: "n\($0.offset)", nodeType: $0.element, name: "Step \($0.offset)", config: "{}") },
            isSystem: system, requestType: requestType, category: category
        )
    }

    @Test func codeDecodesAndResolvesToCode() throws {
        let json = #"{"graphId":"g","name":"Coder","isDefault":false,"entryPoint":"a","maxIterations":5,"edges":"[]","nodes":[],"category":"CODE"}"#
        let decoded = try JSONDecoder().decode(Agent.self, from: Data(json.utf8))
        #expect(decoded.resolvedCategory == .code)
        #expect(AgentCategory(rawValue: "CODE") == .code)
    }

    @Test func aCodingStepMakesTheAgentCodeWhateverItsCategorySays() {
        for category in ["CONVERSATION", "MEMORY", "TITLE_CREATOR", "INSTRUCTIONS", "CODE", nil] {
            let coder = agent("c", category: category, nodeTypes: ["GENERATION", "CODING_AGENT"])
            #expect(coder.hasCodingAgentStep)
            #expect(coder.resolvedCategory == .code, "stored \(category ?? "nil")")
        }
        #expect(agent("m", category: "MEMORY").resolvedCategory == .memory)
        #expect(agent("old", category: nil).resolvedCategory == .conversation)
        #expect(!agent("old", category: nil).hasCodingAgentStep)
        #expect(AgentFixtures.fixTheBuild.resolvedCategory == .code)
    }

    @Test func theChatPickerAndTheDefaultAgentListOfferNoCodeAgent() {
        let store = AIStore()
        store.agents = AgentFixtures.all + [agent("stored-code", category: "CODE", nodeTypes: ["CODING_AGENT"], system: true)]
        let offered = store.conversationAgents.map(\.graphId)
        #expect(!offered.contains(AgentFixtures.fixTheBuild.graphId))
        #expect(!offered.contains("stored-code"))
        #expect(offered.contains(AgentFixtures.deepResearch.graphId))
        #expect(store.conversationAgents.allSatisfy { $0.resolvedCategory == .conversation })
    }

    @Test func aRememberedCodeAgentIsDropped() async {
        let customer = "CU-code-pick-\(UUID().uuidString)"
        defer { CacheStore.shared.removeAll(withPrefix: customer) }
        let selectedKey = StorageSuffix.customerKey(customer, StorageSuffix.selectedAgentId)
        let agentsKey = StorageSuffix.customerKey(customer, StorageSuffix.customerAgents)
        let coder = AgentFixtures.fixTheBuild

        // Alongside conversation agents
        CacheStore.shared.writeString(coder.graphId, key: selectedKey)
        CacheStore.shared.write(GetCustomerAgentsResponse(agents: AgentFixtures.all), key: agentsKey, version: 1)
        let store = AIStore()
        store.attach(customerId: customer)
        #expect(store.selectedAgentId == coder.graphId)
        await store.fetchAgents(token: "t", version: 1)
        #expect(store.selectedAgentId == nil)
        #expect(CacheStore.shared.readString(selectedKey) == nil)
        #expect(store.effectiveAgentId != coder.graphId)

        // And when the account has no other agent
        store.selectedAgentId = coder.graphId
        CacheStore.shared.write(GetCustomerAgentsResponse(agents: [coder]), key: agentsKey, version: 2)
        await store.fetchAgents(token: "t", version: 2)
        #expect(store.selectedAgentId == nil)

        // A conversation agent's pick stays
        store.selectedAgentId = AgentFixtures.deepResearch.graphId
        CacheStore.shared.write(GetCustomerAgentsResponse(agents: AgentFixtures.all), key: agentsKey, version: 3)
        await store.fetchAgents(token: "t", version: 3)
        #expect(store.selectedAgentId == AgentFixtures.deepResearch.graphId)
    }

    /// A chat with no agent picked runs the System default when the account's own default is a
    /// Code agent (UA-336), so the Default badge goes there too.
    @Test func aCodeAgentIsNeverBadgedDefaultEvenAsTheAccountsOwnDefaultOrThePick() {
        var ownCoder = AgentFixtures.fixTheBuild
        ownCoder.isDefault = true
        let store = AIStore()
        store.agents = AgentFixtures.all.filter { $0.graphId != ownCoder.graphId } + [ownCoder]
        #expect(AgentsPageView.defaultId(in: store) == AgentFixtures.systemDefault.graphId)

        store.selectedAgentId = ownCoder.graphId
        #expect(AgentsPageView.defaultId(in: store) == AgentFixtures.systemDefault.graphId)

        store.selectedAgentId = AgentFixtures.deepResearch.graphId
        #expect(AgentsPageView.defaultId(in: store) == AgentFixtures.deepResearch.graphId)

        #expect(!EditAgentView.showsDefaultBadge(ownCoder))
        #expect(EditAgentView.showsDefaultBadge(AgentFixtures.systemDefault))
        #expect(!EditAgentView.showsDefaultBadge(AgentFixtures.deepResearch))
    }

    @Test func aJobRowOffersNoCodeAgentUnlessItAlreadyDoesThatJob() {
        let free = agent("free", category: "CONVERSATION")
        let coder = agent("coder", category: "CODE", nodeTypes: ["CODING_AGENT"])
        let mappedCoder = agent("mapped-coder", category: "CODE", nodeTypes: ["CODING_AGENT"], requestType: "MEMORY_EXTRACTION")
        let busy = agent("busy", category: "MEMORY", requestType: "NOTE_TITLE")
        let offered = DefaultsSettingsView.jobCandidates([free, coder, mappedCoder, busy], mapped: ["mapped-coder"], current: "mapped-coder")
        #expect(offered.map(\.graphId) == ["free", "mapped-coder"])
    }

    @Test func theEditorShowsCodeLockedForACodingAgentAndNeverOffersIt() {
        #expect(EditAgentView.categoryChoices(for: AgentFixtures.fixTheBuild) == [.code])
        let choices = EditAgentView.categoryChoices(for: AgentFixtures.deepResearch)
        #expect(!choices.contains(.code))
        #expect(choices == [.conversation, .memory, .titleCreator, .instructions])
    }

    @Test func everyCategoryHasALabelAndCodeSaysCode() {
        for category in AgentCategory.allCases {
            #expect(L(category.labelKey) != category.labelKey, "\(category) has no label")
        }
        #expect(L("agentsPage.categories.code") == "Code")
        #expect(AgentCategory.allCases == [.conversation, .code, .memory, .titleCreator, .instructions])
    }

    @Test func aCodingStepHasAReadableLabel() {
        let meta = NodeTypeMeta.meta(for: "CODING_AGENT")
        #expect(meta.label == "Coding agent")
        #expect(!meta.label.contains("CODING_AGENT"))
    }
}

/// A build conversation opened by link: the server leaves its messages out, and the app shows
/// only that it opens in the Mac app (UA-324).
@MainActor
struct BuildConversationTests {
    private func result(_ json: String) throws -> GetConversationResult {
        let parsed = try #require(JSONValue.parse(Data(json.utf8)))
        let backend = try #require(BackendGetConversationResponse(json: parsed))
        return ConversationService.result(conversationId: "c1", backend: backend)
    }

    @Test func aWithheldBuildConversationOpensInTheMacAppWithNothingOfIt() throws {
        let withheld = try result(#"{"title":"Fix the build","space":"build","contentWithheld":true,"promptAndResponseList":[]}"#)
        #expect(withheld.opensInMacApp)
        #expect(withheld.blocks.isEmpty)
        #expect(withheld.pendingRuns.isEmpty)
        #expect(withheld.title == "Fix the build")
    }

    @Test func aBuildConversationNeverShowsItsMessagesHere() throws {
        let build = try result(#"""
        {"space":"build","contentWithheld":false,"pendingRunId":"r1","promptAndResponseList":[
          {"prompt":{"prompt":"Fix it"},"responses":[{"text":"Done","aiVendor":"OPENAI","messageId":"m1"}]}]}
        """#)
        #expect(build.opensInMacApp)
        #expect(build.blocks.isEmpty)
        #expect(build.pendingRunId == nil)
    }

    @Test func aChatConversationOpensAsBefore() throws {
        let chat = try result(#"""
        {"space":"chat","contentWithheld":false,"promptAndResponseList":[
          {"prompt":{"prompt":"Hi"},"responses":[{"text":"Hello","aiVendor":"OPENAI","messageId":"m1"}]}]}
        """#)
        #expect(!chat.opensInMacApp)
        #expect(chat.blocks.count == 1)

        let older = try result(#"{"promptAndResponseList":[{"prompt":{"prompt":"Hi"},"responses":[{"text":"Hello","messageId":"m1"}]}]}"#)
        #expect(!older.opensInMacApp)
        #expect(older.blocks.count == 1)
    }

    @Test func theNoteIsTheServersMessageForIt() {
        #expect(ConversationStore.opensInMacAppNote.code == "CONVERSATION_OPENS_IN_MAC_APP")
        #expect(serverMessageText(ConversationStore.opensInMacAppNote) == "Open in Unbiase Code.")
    }

    @Test func aNewChatLeavesTheNoteBehind() {
        let store = ConversationStore()
        store.opensInMacApp = true
        store.resetConversation()
        #expect(!store.opensInMacApp)
    }
}
