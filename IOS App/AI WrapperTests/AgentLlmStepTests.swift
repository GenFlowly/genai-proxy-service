import Testing
import Foundation
@testable import AI_Wrapper

/// The LLM step's writers: the same input as the web's stepTools.ts, workingRules.ts and
/// outputContract.ts gives the same JSON out (their tests, ported).
enum LlmFixtures {
    static func node(_ id: String, _ type: String, _ name: String, _ config: String) -> GraphNode {
        GraphNode(nodeId: id, nodeType: type, name: name, config: config)
    }

    /// The System agent: Memory → Agent (answers, tool loop through Tools) → End.
    static func systemAgent(_ toolsConfig: String = #"{"tools":["search_knowledge_base","web_search","fs_write","fs_read","fs_list"]}"#) -> AgentGraph {
        AgentGraph(
            name: "Agent", entryPoint: "mem", maxIterations: 40,
            edges: #"{"edges":[{"from":"mem","to":"agent"},{"from":"tools","to":"agent"}],"conditional_edges":[{"from":"agent","condition_key":"tool_calls","condition_type":"tool_route","routes":{"builtin":"tools","caller":"__end__","none":"__end__"}}]}"#,
            nodes: [
                node("mem", "MEMORY", "Memory", "{}"),
                node("agent", "RESPONSE_GENERATOR", "Agent", #"{"output_key":"generated_response"}"#),
                node("tools", "TOOL_EXECUTOR", "Tools", toolsConfig),
            ]
        )
    }

    /// Classify (writes `intent`) → Answer → End.
    static func twoSteps() -> AgentGraph {
        AgentGraph(
            name: "Two steps", entryPoint: "classify", maxIterations: 12,
            edges: #"{"edges":[{"from":"classify","to":"answer"},{"from":"answer","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                node("classify", "GENERATION", "Classify", #"{"output_key":"intent"}"#),
                node("answer", "GENERATION", "Answer", #"{"output_key":"generated_response"}"#),
            ]
        )
    }

    /// A For each over claims (Check inside) and a Parallel (Facts, Tips).
    static func flows() -> AgentGraph {
        AgentGraph(
            name: "Flows", entryPoint: "each", maxIterations: 10,
            edges: #"{"edges":[{"from":"each","to":"both"},{"from":"both","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                node("each", "FOR_EACH", "Each claim", #"{"itemsFrom":"claims","steps":["check"]}"#),
                node("check", "GENERATION", "Check", #"{"output_key":"verdict"}"#),
                node("both", "PARALLEL", "Both", #"{"branches":[["facts"],["tips"]]}"#),
                node("facts", "GENERATION", "Facts", "{}"),
                node("tips", "GENERATION", "Tips", "{}"),
            ]
        )
    }

    static func tool(_ id: String) -> StepTool { StepTools.tool(id) }
    static func config(_ graph: AgentGraph, _ id: String) -> String { graph.node(id)?.config ?? "" }
}

struct StepToolsTests {
    typealias F = LlmFixtures

    @Test func theAnsweringStepWithoutAListReadsAndWritesItsLoopsToolsStep() {
        let graph = F.systemAgent()
        #expect(StepTools.source(graph, "agent") == .loop(["tools"]))
        let names = StepTools.names(graph, "agent")
        #expect(StepTools.isOn(names, F.tool("files")))
        #expect(!StepTools.isOn(names, F.tool("pdf")))
        let off = StepTools.setTool(graph, "agent", F.tool("files"), false)
        #expect(F.config(off, "tools") == #"{"tools":["search_knowledge_base","web_search"]}"#)
        #expect(F.config(off, "agent") == #"{"output_key":"generated_response"}"#)
        let on = StepTools.setTool(off, "agent", F.tool("pdf"), true)
        #expect(F.config(on, "tools") == #"{"tools":["search_knowledge_base","web_search","generate_pdf"]}"#)
    }

    @Test func earlierTurnsNamesReadConversationTurnAndKeepsTheRest() {
        let graph = F.systemAgent()
        #expect(!StepTools.isOn(StepTools.names(graph, "agent"), F.tool("turns")))
        let on = StepTools.setTool(graph, "agent", F.tool("turns"), true)
        #expect(F.config(on, "tools") == #"{"tools":["search_knowledge_base","web_search","fs_write","fs_read","fs_list","read_conversation_turn"]}"#)
        let off = StepTools.setTool(on, "agent", F.tool("turns"), false)
        #expect(F.config(off, "tools") == F.config(graph, "tools"))
    }

    @Test func aToolsStepWithNoListRunsTheDefaultsUntilASwitchNamesThem() {
        let graph = F.systemAgent("{}")
        #expect(StepTools.names(graph, "agent") == ["generate_pdf", "web_search", "search_knowledge_base"])
        let next = StepTools.setTool(graph, "agent", F.tool("todos"), true)
        #expect(F.config(next, "tools") == #"{"tools":["generate_pdf","web_search","search_knowledge_base","write_todos"]}"#)
    }

    @Test func aNonAnsweringStepsSwitchesSaveItsOwnListAndGiveItAToolLoop() throws {
        let on = StepTools.setTool(F.twoSteps(), "classify", F.tool("web"), true)
        #expect(F.config(on, "classify") == #"{"output_key":"intent","tools":["web_search"]}"#)
        let loop = try #require(on.nodes.first { $0.nodeType == "TOOL_EXECUTOR" })
        #expect(loop.config == #"{"tools":[]}"#)
        #expect(loop.name == "Tools")
        let cond = try #require(on.edgesJSON.conditional(from: "classify"))
        #expect(cond.conditionKey == "tool_calls" && cond.conditionType == "tool_route")
        #expect(cond.routes.jsonText == #"{"builtin":"\#(loop.nodeId)","caller":"answer","none":"answer"}"#)
        #expect(on.edgesJSON.edges.contains(PlainEdge(from: loop.nodeId, to: "classify")))
        #expect(StepsModel.buildSteps(on).rows.compactMap(\.stepId) == ["classify", "answer"])
        #expect(StepsModel.buildSteps(on).toolsOf["classify"] == [loop.nodeId])

        let off = StepTools.setTool(on, "classify", F.tool("web"), false)
        #expect(F.config(off, "classify") == #"{"output_key":"intent","tools":[]}"#)
        #expect(off.nodes.map(\.nodeId) == ["classify", "answer"])
        #expect(off.edges == #"{"edges":[{"from":"answer","to":"__end__"},{"from":"classify","to":"answer"}],"conditional_edges":[]}"#)
    }

    @Test func theAnsweringStepsNewLoopEndsTheTurnForCallerTools() throws {
        let on = StepTools.setTool(F.twoSteps(), "answer", F.tool("knowledge"), true)
        let route = try #require(on.edgesJSON.conditional(from: "answer"))
        #expect(route.target("caller") == "__end__")
        #expect(route.target("none") == "__end__")
        #expect(F.config(on, "answer") == #"{"output_key":"generated_response","tools":["search_knowledge_base"]}"#)
    }

    @Test func stepsInsideAForEachKeepAListAndParallelBranchesAndRoutingStepsCanNotCallTools() {
        let graph = F.flows()
        let on = StepTools.setTool(graph, "check", F.tool("web"), true)
        #expect(F.config(on, "check") == #"{"output_key":"verdict","tools":["web_search"]}"#)
        #expect(on.nodes.count == graph.nodes.count)
        #expect(F.config(StepTools.setTool(on, "check", F.tool("web"), false), "check") == #"{"output_key":"verdict","tools":[]}"#)
        #expect(StepTools.source(graph, "facts") == .blocked(.parallel))
        #expect(StepTools.setTool(graph, "facts", F.tool("web"), true) == graph)

        var routing = F.twoSteps()
        routing.edges = #"{"edges":[{"from":"answer","to":"__end__"}],"conditional_edges":[{"from":"classify","condition_key":"intent","condition_type":"value","routes":{"billing":"answer","__default__":"answer"}}]}"#
        #expect(StepTools.source(routing, "classify") == .blocked(.routes))
    }

    @Test func everyStepCanTurnOnEveryToolButHelpersAndAskingInsideAForEach() {
        func blocked(_ graph: AgentGraph, _ id: String) -> [String: ToolUnavailable] {
            Dictionary(uniqueKeysWithValues: StepTools.all.compactMap { tool in StepTools.unavailable(graph, id, tool).map { (tool.id, $0) } })
        }
        #expect(blocked(F.systemAgent(), "agent").isEmpty)
        #expect(blocked(F.flows(), "check") == ["helpers": .innerHelpers, "askUser": .innerAskUser])
        #expect(Set(blocked(F.flows(), "facts").values) == [.parallel])
        #expect(blocked(F.flows(), "facts").count == StepTools.all.count)
    }

    @Test func searchesPerTurnAreTheStepsOwnOrItsLoops() {
        let graph = F.systemAgent()
        #expect(StepTools.searchesPerTurn(graph, "agent") == 3)
        let loop = StepTools.setSearchesPerTurn(graph, "agent", 4)
        #expect(F.config(loop, "tools").hasSuffix(#","max_web_searches":4}"#))
        #expect(StepTools.searchesPerTurn(loop, "agent") == 4)
        let own = StepTools.setSearchesPerTurn(StepTools.setTool(F.flows(), "check", F.tool("web"), true), "check", 2)
        #expect(F.config(own, "check") == #"{"output_key":"verdict","tools":["web_search"],"maxWebSearches":2}"#)
        #expect(StepTools.searchesPerTurn(own, "check") == 2)
    }

    @Test func theSimilarityThresholdIsTheStepsOwnOrItsLoops() {
        let graph = F.systemAgent()
        #expect(StepTools.similarityThreshold(graph, "agent") == 0.85)
        let loop = StepTools.setSimilarityThreshold(graph, "agent", 0.9)
        #expect(F.config(loop, "tools").hasSuffix(#","similarity_threshold":0.9}"#))
        #expect(StepTools.similarityThreshold(loop, "agent") == 0.9)
        let own = StepTools.setSimilarityThreshold(StepTools.setTool(F.flows(), "check", F.tool("similarity"), true), "check", 0.7)
        #expect(F.config(own, "check") == #"{"output_key":"verdict","tools":["similarity"],"similarityThreshold":0.7}"#)
        #expect(StepTools.setSimilarityThreshold(F.flows(), "facts", 0.7) == F.flows())
    }

    /// Ask before using (ApprovalStep.test.tsx).
    static func toolAgent(_ extra: String) -> AgentGraph {
        AgentGraph(
            name: "Ask", entryPoint: "agent", maxIterations: 10,
            edges: #"{"edges":[{"from":"agent","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [GraphNode(nodeId: "agent", nodeType: "GENERATION", name: "Agent", config: #"{"output_key":"generated_response",\#(extra)}"#)]
        )
    }

    @Test func askBeforeWritesNextToTheToolsAndTurningTheToolOffDropsIt() {
        let graph = Self.toolAgent(#""tools":["web_search","generate_pdf"]"#)
        let asked = StepTools.setAskBefore(graph, "agent", F.tool("web"), true)
        #expect(StepTools.askBeforeNames(asked, "agent") == ["web_search"])
        #expect(F.config(asked, "agent") == #"{"output_key":"generated_response","tools":["web_search","generate_pdf"],"ask_before":["web_search"]}"#)
        #expect(F.config(StepTools.setTool(asked, "agent", F.tool("web"), false), "agent") == #"{"output_key":"generated_response","tools":["generate_pdf"]}"#)
        #expect(F.config(StepTools.setAskBefore(asked, "agent", F.tool("web"), false), "agent") == #"{"output_key":"generated_response","tools":["web_search","generate_pdf"]}"#)
    }

    @Test func askThePersonAndStepsInsideAFlowStepGetNoAskSwitch() {
        var graph = Self.toolAgent(#""tools":["web_search","ask_user"]"#)
        #expect(StepTools.canAskBefore(graph, "agent", F.tool("web")))
        #expect(!StepTools.canAskBefore(graph, "agent", F.tool("askUser")))
        graph.nodes += [
            GraphNode(nodeId: "each", nodeType: "FOR_EACH", name: "For each", config: #"{"steps":["inner"]}"#),
            GraphNode(nodeId: "inner", nodeType: "GENERATION", name: "Inner", config: #"{"tools":["web_search"]}"#),
        ]
        #expect(!StepTools.canAskBefore(graph, "inner", F.tool("web")))
    }

    @Test func turningAToolOffOnTheAnsweringStepDropsTheRulesThatNeedIt() {
        let prompt = WorkingRulesTests.allOn
        let graph = StepTools.setHarnessPrompt(F.systemAgent(), "agent", prompt)
        let next = StepTools.setHarnessPrompt(StepTools.setTool(graph, "agent", F.tool("web"), false), "agent", WorkingRules.dropRulesOf(prompt, tool: "web"))
        #expect(!WorkingRules.isRuleOn(StepTools.harnessPrompt(next, "agent"), "web"))
        #expect(StepTools.setHarnessPrompt(next, "agent", "").config("agent")["harness_prompt"] == nil)
    }

    @Test func theSummaryCountsToolsAsTheirSwitchesDo() {
        let graph = Self.toolAgent(#""tools":["web_search","fs_write","fs_read","fs_list","my_http_tool"],"ask_before":["web_search"],"temperature":0.2"#)
        let summary = StepSummary.summary(graph, graph.nodes[0], nameOf: { $0 })
        #expect(summary == "Platform default · low creativity · 3 tools, 1 asks first · up to 10 rounds")
    }
}

struct WorkingRulesTests {
    static func sentence(_ id: String) -> String { WorkingRules.rule(id)!.sentence }

    /// The agent template's working rules, every rule on.
    static var allOn: String {
        [
            WorkingRules.opening,
            sentence("todos"),
            [sentence("knowledge"), sentence("refine"), sentence("web"), sentence("cite")].joined(separator: " "),
            sentence("files"),
            sentence("helpers"),
            [sentence("skip"), sentence("stop"), sentence("fail")].joined(separator: " "),
        ].joined(separator: "\n\n")
    }

    /// Rules saved before they were switches: knowledge and refine in one sentence.
    static var joined: String {
        allOn.replacingOccurrences(of: "\(sentence("knowledge")) \(sentence("refine"))", with: WorkingRules.joinedKnowledge)
    }

    @Test func theAgentTemplateReadsAsAllTenRulesOn() {
        #expect(WorkingRules.rulesOn(Self.allOn) == WorkingRules.all.map(\.id))
        #expect(WorkingRules.all.count == 10)
    }

    @Test(arguments: WorkingRules.all.map(\.id))
    func turningARuleOffRemovesExactlyItsSentenceAndOnPutsItBack(id: String) {
        let off = WorkingRules.setRule(Self.allOn, id, false)
        #expect(!WorkingRules.isRuleOn(off, id))
        let removed = Self.allOn.count - off.count - Self.sentence(id).count
        #expect([1, 2].contains(removed))
        for rule in WorkingRules.all where rule.id != id { #expect(WorkingRules.isRuleOn(off, rule.id)) }
        #expect(WorkingRules.setRule(off, id, true) == Self.allOn)
    }

    @Test func aRuleAlreadyInTheStateAskedForLeavesTheTextAlone() {
        #expect(WorkingRules.setRule(Self.allOn, "web", true) == Self.allOn)
        let off = WorkingRules.setRule(Self.allOn, "web", false)
        #expect(WorkingRules.setRule(off, "web", false) == off)
    }

    @Test func customTextIsKeptAndARuleGoesBackNextToItsNeighbours() {
        let custom = "\(Self.allOn)\n\nAnswer in British English."
        let off = WorkingRules.setRule(custom, "stop", false)
        #expect(off.contains("Answer in British English."))
        #expect(WorkingRules.setRule(off, "stop", true) == custom)
    }

    @Test func turningARuleOnInAnEmptyTextWritesJustThatSentence() {
        #expect(WorkingRules.setRule("", "stop", true) == Self.sentence("stop"))
        #expect(WorkingRules.setRule(Self.sentence("stop"), "skip", true) == "\(Self.sentence("skip")) \(Self.sentence("stop"))")
    }

    @Test func theJoinedKnowledgeSentenceReadsAsBothOnAndSplitsWhenOneChanges() {
        #expect(WorkingRules.isRuleOn(Self.joined, "knowledge"))
        #expect(WorkingRules.isRuleOn(Self.joined, "refine"))
        let off = WorkingRules.setRule(Self.joined, "knowledge", false)
        #expect(!WorkingRules.isRuleOn(off, "knowledge"))
        #expect(off.contains(Self.sentence("refine")))
        #expect(WorkingRules.setRule(off, "knowledge", true) == Self.allOn)
    }

    @Test func recommendedIsEveryRuleWhoseToolIsOn() {
        let text = WorkingRules.recommendedRules("", toolOn: { $0 != "helpers" })
        #expect(WorkingRules.rulesOn(text) == WorkingRules.all.filter { $0.id != "helpers" }.map(\.id))
    }

    @Test func aToolGoingOffTakesItsRulesWithIt() {
        let text = WorkingRules.dropRulesOf(Self.allOn, tool: "web")
        #expect(!WorkingRules.isRuleOn(text, "web"))
        #expect(WorkingRules.rulesOn(text).count == 9)
    }

    @Test func theTextPartsGiveBackTheSavedTextWithEachOffRulePlaced() throws {
        let text = WorkingRules.setRule(WorkingRules.setRule(Self.allOn, "helpers", false), "todos", false)
        let parts = WorkingRules.ruleTextParts(text)
        let joined = parts.compactMap { part -> String? in
            switch part {
            case .text(let t): return t
            case .rule(_, let t): return t
            case .off: return nil
            }
        }.joined()
        #expect(joined == text)
        let order = parts.flatMap { part -> [String] in
            switch part {
            case .off(let id, _): return ["off:\(id)"]
            case .rule(let ids, _): return ids
            case .text: return []
            }
        }
        #expect(order == ["off:todos", "knowledge", "refine", "web", "cite", "files", "off:helpers", "skip", "stop", "fail"])
        let firstRule = try #require(WorkingRules.ruleTextParts(Self.joined).first { if case .rule = $0 { return true }; return false })
        #expect(firstRule == .rule(ids: ["todos"], text: Self.sentence("todos")))
        #expect(WorkingRules.ruleTextParts(Self.joined).contains(.rule(ids: ["knowledge", "refine"], text: WorkingRules.joinedKnowledge)))
    }
}

struct OutputContractTests {
    static func field(_ json: String) -> OutputField { OutputField(raw: JSObject(JSONValue.parse(json))!) }

    /// The board's "Answer + claims" contract.
    static let answerAndClaims: [OutputField] = [
        field(#"{"key":"answer","label":"Answer","type":"text","description":"the vendor’s full answer"}"#),
        field(#"{"key":"claims","label":"Claims","type":"list","description":"one row per fact","fields":[{"key":"claim","label":"Claim","type":"text","description":"one fact, one sentence"},{"key":"confidence","label":"Confidence","type":"number","description":"how sure the vendor is"},{"key":"source","label":"Source","type":"choice","choices":["Training","Web","Unknown"]}]}"#),
        field(#"{"key":"tags","label":"Tags","type":"list"}"#),
    ]

    @Test func rowsToSchemaToRowsGivesTheSameRows() throws {
        let schema = OutputContract.fieldsToSchema(Self.answerAndClaims)
        #expect(try OutputContract.schemaToFields(JSONValue.parse(schema.jsonText)!) == Self.answerAndClaims)
    }

    @Test func theSchemaIsTheOneTheRuntimeChecksWithLabelsAsTitles() {
        #expect(OutputContract.fieldsToSchema(Self.answerAndClaims).jsonText == #"{"type":"object","properties":{"answer":{"title":"Answer","type":"string","description":"the vendor’s full answer"},"claims":{"title":"Claims","type":"array","items":{"type":"object","properties":{"claim":{"title":"Claim","type":"string","description":"one fact, one sentence"},"confidence":{"title":"Confidence","type":"number","description":"how sure the vendor is"},"source":{"title":"Source","type":"string","enum":["Training","Web","Unknown"]}},"required":["claim","confidence","source"],"additionalProperties":false},"description":"one row per fact"},"tags":{"title":"Tags","type":"array","items":{"type":"string"}}},"required":["answer","claims","tags"],"additionalProperties":false}"#)
    }

    @Test func aSchemaWithoutTitlesGetsLabelsFromItsKeysAndIntegersAreNumbers() throws {
        let fields = try OutputContract.schemaToFields(JSONValue.parse(#"{"type":"object","properties":{"disputed_claims":{"type":"array","items":{"type":"string"}},"score":{"type":"integer"}}}"#)!)
        #expect(fields.map(\.raw.jsonText) == [#"{"key":"disputed_claims","label":"Disputed claims","type":"list"}"#, #"{"key":"score","label":"Score","type":"number"}"#])
    }

    @Test(arguments: [
        ("[]", "The schema must be an object with \"type\": \"object\"."),
        (#"{"type":"object","properties":{}}"#, "The schema needs at least one property."),
        (#"{"type":"object","properties":{"1st":{"type":"string"}}}"#, "\"1st\" isn't a valid name"),
        (#"{"type":"object","properties":{"pick":{"type":"string","enum":[]}}}"#, "\"pick\" needs choices."),
        (#"{"type":"object","properties":{"ok":{"type":"boolean"}}}"#, "\"ok\" has type \"boolean\""),
    ])
    func anUnusableSchemaSaysWhatIsWrong(schema: String, message: String) {
        do {
            _ = try OutputContract.schemaToFields(JSONValue.parse(schema)!)
            Issue.record("expected an error")
        } catch {
            #expect(error.localizedDescription.contains(message))
        }
    }

    @Test func keysComeFromLabelsUniqueAtTheirLevel() {
        #expect(OutputContract.keyFromLabel("Answer") == "answer")
        #expect(OutputContract.keyFromLabel("Disputed claims!") == "disputed_claims")
        #expect(OutputContract.keyFromLabel("Field", taken: ["field", "field_2"]) == "field_3")
        #expect(OutputContract.keyFromLabel("3 vendors") == "_3_vendors")
        #expect(OutputContract.keyFromLabel("  ") == "field")
    }

    @Test func aStepsConfigReadsBackAsRows() {
        let config = JSObject([("output", .array(Self.answerAndClaims.map(\.raw.json)))])
        #expect(OutputContract.outputFieldsOf(config) == Self.answerAndClaims)
        #expect(OutputContract.outputFieldsOf(JSObject()).isEmpty)
    }

    @Test func claimIdsAndAuditStayOnAFieldThroughRowsConfigAndJSON() throws {
        let claims = [
            Self.field(#"{"key":"atomic_claims","label":"Atomic claims","type":"list","fields":[{"key":"answer","label":"Answer","type":"text"},{"key":"claim","label":"Claim","type":"text"}],"ids":["answer","claim"],"audit":true}"#),
            Self.field(#"{"key":"verdict","label":"Verdict","type":"text","audit":true}"#),
        ]
        #expect(OutputContract.outputFieldsOf(JSObject([("output", .array(claims.map(\.raw.json)))])) == claims)
        let schema = OutputContract.fieldsToSchema(claims)
        let atomic = try #require(schema.object("properties")?.object("atomic_claims"))
        #expect(atomic["x-ids"]?.jsStringify == #"["answer","claim"]"#)
        #expect(atomic["x-audit"] == .bool(true))
        let back = try OutputContract.schemaToFields(schema.json)
        #expect(back.map { OutputContract.fieldsToSchema([$0]).jsonText } == claims.map { OutputContract.fieldsToSchema([$0]).jsonText })
    }

    @Test func creativityPresetsAreTheirNumbersAndAnyOtherNumberIsCustom() {
        #expect(OutputContract.Creativity.allCases.map { "\($0.rawValue):\($0.value)" } == ["none:0.0", "low:0.2", "medium:0.7", "high:1.0"])
        for preset in OutputContract.Creativity.allCases { #expect(OutputContract.creativityOf(.num(preset.value)) == preset.rawValue) }
        #expect(OutputContract.creativityOf(.num(0.4)) == "custom")
        #expect(OutputContract.creativityOf(nil) == "default")
    }

    @Test func aRenamedListFieldFollowsInTheClaimIdsAndARemovedOneDropsOut() {
        let list = Self.field(#"{"key":"claims","label":"Claims","type":"list","fields":[{"key":"answer","label":"Answer","type":"text"},{"key":"claim","label":"Claim","type":"text"}],"ids":["answer","claim"]}"#)
        let renamed = [Self.field(#"{"key":"reply","label":"Reply","type":"text"}"#), Self.field(#"{"key":"claim","label":"Claim","type":"text"}"#)]
        #expect(OutputFieldRow.idsAfter(list, renamed) == ["reply", "claim"])
        #expect(OutputFieldRow.idsAfter(list, [Self.field(#"{"key":"answer","label":"Answer","type":"text"}"#)]) == ["answer"])
        #expect(OutputFieldRow.idsAfter(list, []) == nil)
    }
}

struct PromptPreviewTests {
    @Test func theMessageFillsThePromptAndTodayAndNamesTheRest() {
        let config = JSObject(JSONValue.parse(#"{"input_template":"Q: {original_query} on {current_date} with {draft}","include_conversation_history":false}"#))!
        let preview = PromptPreview.preview(config: config, answering: false, instructions: [], known: [ReadableKey(key: "draft", label: "Draft", sourceType: "GENERATION")], sample: "hi", today: "2026-12-22")
        #expect(preview.source == .default)
        #expect(preview.system == PromptPreview.defaultSystemPrompt)
        #expect(!preview.history)
        #expect(preview.message == [.text("Q: "), .text("hi"), .text(" on "), .text("2026-12-22"), .text(" with "), .value("Draft")])
        #expect(PromptPreview.preview(config: JSObject(), answering: true, instructions: [], known: [], sample: "", today: "").source == .persona)
    }
}
