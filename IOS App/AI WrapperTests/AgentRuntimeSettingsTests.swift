import Testing
import Foundation
@testable import AI_Wrapper

/// The settings P-UA-33 adds to the Steps view: the same input as the web's stepTools.ts,
/// answeringStep.ts and the app's ownTools.ts gives the same JSON out (RuntimeSettings.test.tsx,
/// OwnTools.test.tsx, FlowSettings.test.tsx and ownTools.test.ts, ported).
@MainActor
struct RuntimeSettingsTests {
    /// Classify (its own web search) → Agent (answers; tool loop through Tools) → End.
    static func agent(_ agentExtra: String = "", tools: String = #"{"tools":["web_search"]}"#) -> AgentGraph {
        AgentGraph(
            name: "Support", entryPoint: "classify", maxIterations: 20,
            edges: #"{"edges":[{"from":"tools","to":"agent"}],"conditional_edges":[{"from":"classify","condition_key":"tool_calls","condition_type":"tool_route","routes":{"builtin":"ctools","caller":"agent","none":"agent"}},{"from":"agent","condition_key":"tool_calls","condition_type":"tool_route","routes":{"builtin":"tools","caller":"__end__","none":"__end__"}}]}"#,
            nodes: [
                GraphNode(nodeId: "classify", nodeType: "GENERATION", name: "Classify", config: #"{"output_key":"intent","tools":["web_search"]}"#),
                GraphNode(nodeId: "ctools", nodeType: "TOOL_EXECUTOR", name: "Tools 2", config: #"{"tools":[]}"#),
                GraphNode(nodeId: "agent", nodeType: "GENERATION", name: "Agent", config: #"{"output_key":"generated_response"\#(agentExtra)}"#),
                GraphNode(nodeId: "tools", nodeType: "TOOL_EXECUTOR", name: "Tools", config: tools),
            ]
        )
    }

    static func config(_ graph: AgentGraph, _ id: String) -> String { graph.node(id)?.config ?? "" }

    @Test func theAnsweringStepKeepsItsToolLimitsOnItsLoopsToolsStep() {
        var graph = Self.agent()
        graph = StepTools.setToolLimit(graph, "agent", .searchCap, 8)
        #expect(Self.config(graph, "tools") == #"{"tools":["web_search"],"max_web_searches_hard":8}"#)
        #expect(StepTools.toolLimit(graph, "agent", .searchCap) == 8)
        graph = StepTools.setToolLimit(graph, "agent", .searchCap, EditorNumberField.kept(25, min: 1, max: 20, integer: true))
        #expect(Self.config(graph, "tools") == #"{"tools":["web_search"],"max_web_searches_hard":20}"#)
        graph = StepTools.setToolLimit(graph, "agent", .searchCap, nil)
        graph = StepTools.setToolLimit(graph, "agent", .resultChars, 12000)
        #expect(Self.config(graph, "tools") == #"{"tools":["web_search"],"max_tool_result_chars":12000}"#)
        graph = StepTools.setToolLimit(graph, "agent", .resultChars, EditorNumberField.kept(100, min: 500, max: 200_000, integer: true))
        #expect(StepTools.toolLimit(graph, "agent", .resultChars) == 500)
        graph = StepTools.setToolLimit(graph, "agent", .resultChars, EditorNumberField.kept(900_000, min: 500, max: 200_000, integer: true))
        #expect(StepTools.toolLimit(graph, "agent", .resultChars) == 200_000)
        graph = StepTools.setToolLimit(graph, "agent", .resultChars, nil)
        #expect(Self.config(graph, "tools") == #"{"tools":["web_search"]}"#)
        #expect(Self.config(graph, "agent") == #"{"output_key":"generated_response"}"#)
    }

    @Test func aStepWithItsOwnToolsKeepsTheLimitsOnTheStep() {
        var graph = StepTools.setToolLimit(Self.agent(), "classify", .searchCap, 3)
        graph = StepTools.setToolLimit(graph, "classify", .resultChars, 4000)
        #expect(Self.config(graph, "classify") == #"{"output_key":"intent","tools":["web_search"],"maxWebSearchesHard":3,"maxToolResultChars":4000}"#)
        #expect(Self.config(graph, "ctools") == #"{"tools":[]}"#)
    }

    @Test func theModelSetsNothingOutOfRangeAndRemovesWhatIsCleared() {
        let graph = Self.agent()
        #expect(StepTools.setToolLimit(graph, "agent", .searchCap, 21) == graph)
        #expect(StepTools.setToolLimit(graph, "agent", .resultChars, 499) == graph)
        #expect(StepTools.setToolLimit(graph, "agent", .resultChars, 1000.5) == graph)
        let set = StepTools.setToolLimit(graph, "classify", .searchCap, 1)
        #expect(StepTools.toolLimit(set, "classify", .searchCap) == 1)
        #expect(StepTools.setToolLimit(set, "classify", .searchCap, nil).config("classify")["maxWebSearchesHard"] == nil)
    }

    @Test func numberFieldsSaveATypedNumberInRangeAndBringOneOutsideIntoIt() {
        #expect(EditorNumberField.fits(8, min: 1, max: 20, integer: true))
        #expect(!EditorNumberField.fits(25, min: 1, max: 20, integer: true))
        #expect(!EditorNumberField.fits(2.5, min: 1, max: 20, integer: true))
        #expect(EditorNumberField.fits(1.7, min: 0, max: 2, integer: false))
        #expect(EditorNumberField.kept(2.5, min: 1, max: 100, integer: true) == 3)
        #expect(EditorNumberField.kept(0, min: 1, max: 100, integer: true) == 1)
        #expect(EditorNumberField.kept(2.4, min: 0, max: 2, integer: false) == 2)
        #expect(EditorNumberField.kept(10, min: 16, max: 200_000, integer: true) == 16)
        #expect(StepTypeInfo.configFields("GENERATION").first?.min == 16)
    }

    /// Draft → Review (answers, reads the draft) → Notify (reads the answer) → End.
    static func chain() -> AgentGraph {
        AgentGraph(
            name: "Chain", entryPoint: "draft", maxIterations: 10,
            edges: #"{"edges":[{"from":"draft","to":"review"},{"from":"review","to":"notify"},{"from":"notify","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                GraphNode(nodeId: "draft", nodeType: "GENERATION", name: "Draft", config: #"{"output_key":"draft"}"#),
                GraphNode(nodeId: "review", nodeType: "GENERATION", name: "Review", config: #"{"input_template":"Check {draft}","output_key":"generated_response"}"#),
                GraphNode(nodeId: "notify", nodeType: "GENERATION", name: "Notify", config: #"{"input_template":"Tell {generated_response}","output_key":"note"}"#),
            ]
        )
    }

    @Test func answeringMovesToTheStepAndTheStepThatAnsweredKeepsItsResponseUnderItsName() {
        let made = AnsweringStep.make(Self.chain(), "draft")
        #expect(Self.config(made.graph, "draft") == #"{"output_key":"generated_response"}"#)
        #expect(Self.config(made.graph, "review") == #"{"input_template":"Check {generated_response}","output_key":"review"}"#)
        #expect(Self.config(made.graph, "notify") == #"{"input_template":"Tell {review}","output_key":"note"}"#)
        #expect(made.renames.map { "\($0.from)→\($0.to)" } == ["generated_response→review", "draft→generated_response"])
        #expect(AnsweringStep.make(made.graph, "draft").graph == made.graph)
    }

    @Test func theStepThatAnsweredKeepsItsToolsAsItsOwnListAndItsLoopGoesOn() {
        let before = Self.agent(tools: #"{"tools":["web_search"],"ask_before":["web_search"]}"#)
        let made = AnsweringStep.make(before, "classify").graph
        #expect(Self.config(made, "agent") == #"{"output_key":"agent","tools":["web_search"],"ask_before":["web_search"]}"#)
        #expect(made.config("classify").string("output_key") == "generated_response")
        #expect(made.edgesJSON.conditional(from: "classify")?.routes.jsonText == #"{"builtin":"ctools","caller":"__end__","none":"agent"}"#)
        #expect(made.edgesJSON.conditional(from: "agent")?.routes.jsonText == #"{"builtin":"tools","caller":"__end__","none":"__end__"}"#)
    }

    @Test func aStepInAnotherRouteLaneKeepsItsAnswer() {
        let lanes = AgentGraph(
            name: "Lanes", entryPoint: "classify", maxIterations: 10,
            edges: #"{"edges":[{"from":"billing","to":"__end__"},{"from":"general","to":"__end__"}],"conditional_edges":[{"from":"classify","condition_key":"intent","condition_type":"value","routes":{"billing":"billing","__default__":"general"}}]}"#,
            nodes: [
                GraphNode(nodeId: "classify", nodeType: "GENERATION", name: "Classify", config: #"{"output_key":"intent"}"#),
                GraphNode(nodeId: "billing", nodeType: "GENERATION", name: "Billing", config: #"{"output_key":"generated_response"}"#),
                GraphNode(nodeId: "general", nodeType: "GENERATION", name: "General", config: #"{"output_key":"general"}"#),
            ]
        )
        let graph = AnsweringStep.make(lanes, "general").graph
        #expect(graph.config("general").string("output_key") == "generated_response")
        #expect(graph.config("billing").string("output_key") == "generated_response")
        let first = AnsweringStep.make(graph, "classify").graph
        #expect(first.config("billing").string("output_key") == "billing")
        #expect(first.config("general").string("output_key") == "general")
    }

    @Test func aStepInsideAFlowStepCanNotAnswer() {
        let made = FlowModel.newFlow(Self.chain(), "FOR_EACH", "For each", innerName: "Step")
        let graph = StepsModel.insertStep(made.graph, made.flow, .start)
        let inner = FlowModel.chainsOf(made.flow)[0][0]
        #expect(!AnsweringStep.canAnswer(graph, inner))
        #expect(AnsweringStep.canAnswer(graph, "draft"))
    }

    // MARK: Own tools (OwnTools.test.tsx)

    static let ownTools: [OwnToolOption] = [
        OwnToolOption(name: "create_ticket", label: "create_ticket", source: .init(kind: "http", name: "create_ticket")),
        OwnToolOption(name: "linear_create_issue", label: "create_issue", source: .init(kind: "mcp", name: "Linear")),
        OwnToolOption(name: "weather", label: "weather"),
        OwnToolOption(name: "linear_search", label: "search", source: .init(kind: "mcp", name: "Linear")),
    ]

    @Test func httpToolsComeFirstThenEachMCPConnectorsToolsUnderItsName() {
        #expect(StepTools.ownToolGroups(Self.ownTools).map { "\($0.connector ?? "-"):\($0.tools.map(\.name).joined(separator: ","))" } == [
            "-:create_ticket,weather", "Linear:linear_create_issue,linear_search",
        ])
    }

    @Test func aNameNeitherBuiltInNorOwnIsNotAvailable() {
        #expect(StepTools.unavailableToolNames(["web_search", "fs_read", "weather", "gone_tool"], Self.ownTools) == ["gone_tool"])
    }

    @Test func aSwitchAddsAndRemovesItsRuntimeNameKeepingEveryOtherName() {
        let on = StepTools.setToolNames(Self.agent(), "agent", ["create_ticket"], true)
        #expect(Self.config(on, "tools") == #"{"tools":["web_search","create_ticket"]}"#)
        let off = StepTools.setToolNames(on, "agent", ["web_search"], false)
        #expect(Self.config(off, "tools") == #"{"tools":["create_ticket"]}"#)
        let asked = StepTools.setAskBeforeNames(off, "agent", ["create_ticket"], true)
        #expect(Self.config(asked, "tools") == #"{"tools":["create_ticket"],"ask_before":["create_ticket"]}"#)
        #expect(Self.config(StepTools.setToolNames(asked, "agent", ["create_ticket"], false), "tools") == #"{"tools":[]}"#)
    }

    @Test func aNonAnsweringStepsOwnToolGoesOnItsOwnListAndGivesItAToolLoop() {
        let graph = LlmFixtures.twoSteps()
        let on = StepTools.setToolNames(graph, "classify", ["create_ticket"], true)
        #expect(Self.config(on, "classify") == #"{"output_key":"intent","tools":["create_ticket"]}"#)
        #expect(StepsModel.buildSteps(on).toolsOf["classify"]?.count == 1)
    }

    // MARK: The own tools the editor offers (ownTools.test.ts)

    static func row(_ name: String, provider: String = "http", status: CustomerToolStatus = .active, description: String = "A tool.", origin: String = "manual", originRef: String = "", discovered: String? = nil) -> CustomerTool {
        CustomerTool(name: name, description: description, parameters: "{}", provider: provider, request: "{}", credentialRef: "", responseTransform: "{}", status: status, version: 1, origin: origin, originRef: originRef, lastDryRunAt: "", discoveredTools: discovered)
    }

    static func connector(_ id: String, kind: String = "mcp", label: String, ref: String = "https://mcp.example.com") -> Connector {
        Connector(id: id, kind: kind, label: label, ref: ref, toolCount: 1)
    }

    @Test func anMCPToolIsNamedConnectorUnderscoreToolAsTheRuntimeNamesIt() {
        #expect(OwnTools.mcpToolName("linear", "create_issue") == "linear_create_issue")
        #expect(OwnTools.mcpToolName(" Linear ", "Create Issue!") == "linear_create_issue")
        #expect(OwnTools.mcpToolName("gh", "--list.repos--") == "gh_list_repos")
        #expect(OwnTools.mcpToolName("svc", String(repeating: "x", count: 80)).count == 64)
    }

    @Test func activeHTTPToolsAndEachToolAnActiveMCPConnectorPins() {
        let tools = [
            Self.row("weather_lookup", description: "Looks up the weather."),
            Self.row("linear", provider: "mcp", description: "Linear", discovered: #"[{"name":"create_issue","description":"Creates an issue.","inputSchema":{"type":"object"}},{"name":"list-teams","inputSchema":{"type":"object"}},{"name":"  "}]"#),
        ]
        #expect(OwnTools.options(tools, [Self.connector("linear", label: "Linear (work)")]) == [
            OwnToolOption(name: "weather_lookup", label: "weather_lookup", description: "Looks up the weather.", source: .init(kind: "http", name: "weather_lookup")),
            OwnToolOption(name: "linear_create_issue", label: "create_issue", description: "Creates an issue.", source: .init(kind: "mcp", name: "Linear (work)")),
            OwnToolOption(name: "linear_list_teams", label: "list-teams", source: .init(kind: "mcp", name: "Linear (work)")),
        ])
    }

    @Test func draftAndDisabledToolsAreNotOffered() {
        let tools = [
            Self.row("drafted", status: .draft),
            Self.row("off", status: .disabled),
            Self.row("server", provider: "mcp", status: .disabled, discovered: #"[{"name":"ping"}]"#),
        ]
        #expect(OwnTools.options(tools, []).isEmpty)
    }

    @Test func anImportedOpenAPIToolIsLabelledBySpecAndAConnectorWithoutALabelOrManifestFallsBack() {
        let tools = [
            Self.row("get_pet", origin: "openapi", originRef: "https://petstore.example.com/openapi.json"),
            Self.row("unlabelled", provider: "mcp", discovered: #"[{"name":"go"}]"#),
            Self.row("unapproved", provider: "mcp", discovered: ""),
            Self.row("broken", provider: "mcp", discovered: "{not json"),
        ]
        let connectors = [Self.connector("petstore-example-com", kind: "openapi", label: "petstore.example.com", ref: "https://petstore.example.com/openapi.json")]
        #expect(OwnTools.options(tools, connectors).map { "\($0.name)|\($0.source?.name ?? "")" } == ["get_pet|petstore.example.com", "unlabelled_go|unlabelled"])
    }

    @Test func aNameABuiltInSwitchAlreadyTurnsOnOrOneSeenBeforeIsOfferedOnce() {
        let tools = [Self.row("web_search"), Self.row("dup", provider: "mcp", discovered: #"[{"name":"a b"},{"name":"a_b"}]"#)]
        #expect(OwnTools.options(tools, []).map(\.name) == ["dup_a_b"])
    }

    // MARK: Memory, For each and Loop settings (FlowSettings.test.tsx)

    @Test func memoryHasItsRecencySettingsAndWholeNumberCounts() {
        let fields = StepTypeInfo.configFields("MEMORY")
        #expect(fields.map(\.key) == ["max_memories", "recall_top_k", "recall_min_score", "recall_recency_weight", "recall_half_life_days"])
        #expect(fields.map(\.integer) == [true, true, false, false, false])
        #expect(fields.first { $0.key == "recall_recency_weight" }.map { "\($0.min!)-\($0.max!)" } == "0.0-5.0")
        #expect(fields.first { $0.key == "recall_half_life_days" }.map { "\($0.min!)-\($0.max!)" } == "0.1-3650.0")
        let graph = AgentGraph(name: "M", entryPoint: "m", maxIterations: 5, edges: #"{"edges":[],"conditional_edges":[]}"#, nodes: [GraphNode(nodeId: "m", nodeType: "MEMORY", name: "Memory", config: "{}")])
        let set = graph.patchingConfig("m", [("recall_recency_weight", .num(0.5)), ("recall_half_life_days", .num(14))])
        #expect(set.config("m").jsonText == #"{"recall_recency_weight":0.5,"recall_half_life_days":14}"#)
    }

    @Test func forEachLimitsAndTheBranchNameWriteTheirKeys() {
        let (graph, flowId, _) = FlowModelTests.withForEach()
        let set = FlowModel.setFlowConfig(graph, flowId, [("label", .string("{item.vendor} · {item.model}")), ("maxParallel", .num(3)), ("maxItems", .num(12)), ("minKeyedVendors", .num(2))])
        #expect(set.config(flowId).jsonText.hasSuffix(#""label":"{item.vendor} · {item.model}","maxParallel":3,"maxItems":12,"minKeyedVendors":2}"#))
        #expect(FlowModel.setFlowConfig(set, flowId, [("label", nil)]).config(flowId)["label"] == nil)
    }

    @Test func theLoopSummarySaysHowItEnds() {
        let made = FlowModel.newFlow(FlowModelTests.twoSteps(), "LOOP", "Review loop", innerName: "Review")
        let graph = StepsModel.insertStep(made.graph, made.flow, .start)
        let id = made.flow.nodeId
        #expect(StepSummary.summary(graph, graph.node(id)!, nameOf: { $0 }) == "Until {verdict} is approved · up to 3 passes")
        let bool = FlowModel.setFlowConfig(graph, id, [("exit", JSONValue.parse(#"{"key":"verdict","type":"bool","value":"approved"}"#))])
        #expect(StepSummary.summary(bool, bool.node(id)!, nameOf: { $0 }) == "Until {verdict} is true · up to 3 passes")
        let empty = FlowModel.setFlowConfig(graph, id, [("exit", JSONValue.parse(#"{"key":"verdict","type":"list_empty"}"#))])
        #expect(StepSummary.summary(empty, empty.node(id)!, nameOf: { $0 }) == "Until {verdict} is empty · up to 3 passes")
    }
}
