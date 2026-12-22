import Testing
import Foundation
@testable import AI_Wrapper

/// Flow, Route and Approval steps: the same input as the web's flowModel.ts, routeModel.ts and
/// approvalModel.ts gives the same JSON out (flowModel.test.tsx, RouteSteps.test.tsx and
/// ApprovalStep.test.tsx, ported).
struct FlowModelTests {
    /// Extract → Report (answers) → End.
    static func twoSteps() -> AgentGraph {
        AgentGraph(
            name: "Claims", entryPoint: "extract", maxIterations: 10,
            edges: #"{"edges":[{"from":"extract","to":"report"},{"from":"report","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                GraphNode(nodeId: "extract", nodeType: "GENERATION", name: "Extract", config: #"{"output_key":"claims"}"#),
                GraphNode(nodeId: "report", nodeType: "GENERATION", name: "Report", config: #"{"output_key":"generated_response"}"#),
            ]
        )
    }

    /// For each vendor at the start.
    static func withForEach(_ graph: AgentGraph = twoSteps()) -> (graph: AgentGraph, flowId: String, innerId: String) {
        let made = FlowModel.newFlow(graph, "FOR_EACH", "For each vendor", innerName: "Step")
        let next = StepsModel.insertStep(made.graph, made.flow, .start)
        return (next, made.flow.nodeId, FlowModel.chainsOf(made.flow)[0][0])
    }

    static func rowIds(_ graph: AgentGraph) -> [String] { StepsModel.buildSteps(graph).rows.compactMap(\.stepId) }
    static func config(_ graph: AgentGraph, _ id: String) -> String { graph.node(id)?.config ?? "" }

    @Test func aNewForEachHoldsAnLLMStepAnEmptyListAndAKeyForItsResults() {
        let (graph, flowId, innerId) = Self.withForEach()
        #expect(Self.config(graph, flowId) == #"{"steps":["\#(innerId)"],"items":[],"saves":"results"}"#)
        #expect(Self.config(graph, innerId) == #"{"input_template":"{item}","response_format":"text","output_key":"result"}"#)
        #expect(!graph.edges.contains(innerId))
        #expect(Self.rowIds(graph) == [flowId, "extract", "report"])
        #expect(GraphValidation.validate(graph).isEmpty)
    }

    @Test func flowsAroundNamesTheFlowStepsAStepSitsIn() {
        let (graph, flowId, innerId) = Self.withForEach()
        #expect(FlowModel.flowsAround(graph, innerId) == [flowId])
        #expect(FlowModel.flowsAround(graph, flowId).isEmpty)
        #expect(FlowModel.flowsAround(graph, "report").isEmpty)
    }

    @Test func movingAStepIntoAndOutOfAForEachUpdatesTheGraph() {
        let (graph, flowId, innerId) = Self.withForEach()
        #expect(FlowModel.canMoveAnyStep(graph, "extract", up: true))
        let inside = FlowModel.moveAnyStep(graph, "extract", up: true)
        #expect(inside.config(flowId).strings("steps") == [innerId, "extract"])
        #expect(FlowModel.placeOf(inside, "extract") == FlowPlace(flowId: flowId, branch: nil, index: 1))
        #expect(inside.edgesJSON.edges == [PlainEdge(from: "report", to: "__end__"), PlainEdge(from: flowId, to: "report")])
        #expect(Self.rowIds(inside) == [flowId, "report"])
        #expect(GraphValidation.validate(inside).isEmpty)
        let outside = FlowModel.moveAnyStep(inside, "extract", up: false)
        #expect(outside.config(flowId).strings("steps") == [innerId])
        #expect(Self.rowIds(outside) == [flowId, "extract", "report"])
        #expect(FlowModel.placeOf(outside, "extract") == nil)
        #expect(GraphValidation.validate(outside).isEmpty)
    }

    @Test func aStepMovesWithinItsListAndTheAnsweringStepNeverGoesInside() {
        let (graph, flowId, innerId) = Self.withForEach()
        let swapped = FlowModel.moveAnyStep(FlowModel.moveAnyStep(graph, "extract", up: true), "extract", up: true)
        #expect(swapped.config(flowId).strings("steps") == ["extract", innerId])
        let before = FlowModel.moveAnyStep(swapped, "extract", up: true)
        #expect(Self.rowIds(before) == ["extract", flowId, "report"])
        #expect(before.entryPoint == "extract")
        #expect(FlowModel.placeOf(FlowModel.moveAnyStep(graph, "report", up: true), "report") == nil)
    }

    @Test func removingAStepInsideTakesItOffTheList() {
        let (graph, flowId, innerId) = Self.withForEach()
        let removed = FlowModel.removeAnyStep(graph, innerId)
        #expect(removed.config(flowId).strings("steps") == [])
        #expect(!removed.nodes.contains { $0.nodeId == innerId })
        #expect(GraphValidation.validate(removed).map { "\($0.code) \($0.nodeId ?? "")" } == ["flow-steps-missing \(flowId)"])
    }

    @Test func aLoopWithoutAPassCapIsAnIssueOnTheLoop() {
        let made = FlowModel.newFlow(Self.twoSteps(), "LOOP", "Review loop", innerName: "Review")
        let graph = StepsModel.insertStep(made.graph, made.flow, .start)
        #expect(Self.config(graph, made.flow.nodeId) == #"{"steps":["\#(FlowModel.chainsOf(made.flow)[0][0])"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}"#)
        #expect(GraphValidation.validate(graph).isEmpty)
        let capless = FlowModel.setFlowConfig(graph, made.flow.nodeId, [("maxPasses", nil)])
        #expect(GraphValidation.validate(capless) == [GraphIssue(code: "loop-cap-missing", message: "Review loop needs a pass cap from 1 to 10.", nodeId: made.flow.nodeId)])
    }

    @Test func aParallelJoinsOnTheKeysItsBranchesWriteAndANewBranchJoinsToo() {
        let made = FlowModel.newFlow(Self.twoSteps(), "PARALLEL", "Research", innerName: "Step")
        var graph = StepsModel.insertStep(made.graph, made.flow, .start)
        let flowId = made.flow.nodeId
        #expect(graph.config(flowId).strings("join") == ["branch_1", "branch_2"])
        #expect(GraphValidation.validate(graph).isEmpty)
        graph = FlowModel.addBranch(graph, flowId, innerName: "Step")
        #expect(FlowModel.chainsOf(graph.node(flowId)).count == 3)
        #expect(graph.config(flowId).strings("join") == ["branch_1", "branch_2", "branch_3"])
        let second = FlowModel.chainsOf(graph.node(flowId))[1]
        graph = FlowModel.withJoin(FlowModel.removeAnyStep(graph, second[0]), flowId)
        #expect(graph.config(flowId).strings("join") == ["branch_1", "branch_3"])
        #expect(GraphValidation.validate(graph).map(\.code) == ["parallel-branches"])
    }

    /// A For each saving "answers", and Report reading its blind results.
    static func withReader() -> (graph: AgentGraph, flowId: String) {
        let (graph, flowId, _) = withForEach()
        let saved = FlowModel.setFlowConfig(graph, flowId, [("saves", .string("answers"))])
        return (saved.settingConfig("report", JSObject([("input_template", .string("{answers_blind}\n{answers_blind_key}\n{answers_blind.label} {answers} {answers_blindness}"))]).jsonText), flowId)
    }

    @Test func blindResultsAreNamedAfterTheResultsAvoidingANameInUse() {
        let (graph, flowId) = Self.withReader()
        #expect(FlowModel.blindOn(graph, flowId).config(flowId).string("blind") == "answers_blind")
        let taken = FlowModel.setFlowConfig(graph, "report", [("output_key", .string("answers_blind"))])
        #expect(FlowModel.blindOn(taken, flowId).config(flowId).string("blind") == "answers_blind_2")
    }

    @Test func renamingTheBlindResultsRenamesTheStepsThatReadThemAndItsKey() {
        let (graph, flowId) = Self.withReader()
        let renamed = FlowModel.renameBlind(FlowModel.blindOn(graph, flowId), flowId, "Shuffled answers")
        #expect(renamed.config(flowId).string("blind") == "shuffled_answers")
        #expect(renamed.config("report").string("input_template") == "{shuffled_answers}\n{shuffled_answers_key}\n{shuffled_answers.label} {answers} {answers_blindness}")
    }

    @Test func aBlankOrUnchangedBlindNameChangesNothing() {
        let (graph, flowId) = Self.withReader()
        let on = FlowModel.blindOn(graph, flowId)
        #expect(FlowModel.renameBlind(on, flowId, "   ") == on)
        #expect(FlowModel.renameBlind(on, flowId, "Answers blind") == on)
    }

    @Test func renameKeyReferencesLeavesAStepThatReadsNothingOfItUntouched() {
        let (graph, _) = Self.withReader()
        let renamed = FlowModel.renameKeyReferences(graph, "answers_blind", "other")
        for node in graph.nodes where node.nodeId != "report" { #expect(renamed.node(node.nodeId) == node) }
    }

    /// Extract writes "claims"; Report reads it, and a For each lists it.
    static func reading() -> AgentGraph {
        let (graph, flowId, _) = withForEach()
        var next = graph.settingConfig("report", #"{"output_key":"generated_response","input_template":"Claims: {claims} first: {claims.text} {claimsx}"}"#)
        next = FlowModel.setFlowConfig(next, flowId, [("itemsFrom", .string("claims"))])
        return next
    }

    @Test func renamingAValueRenamesEveryStepThatReadsIt() throws {
        let graph = Self.reading()
        let flowId = try #require(graph.nodes.first { $0.nodeType == "FOR_EACH" }?.nodeId)
        let renamed = FlowModel.renameValue(graph, "claims", "Key facts")
        #expect(renamed.config("extract").string("output_key") == "key_facts")
        #expect(renamed.config("report").string("input_template") == "Claims: {key_facts} first: {key_facts.text} {claimsx}")
        #expect(renamed.config(flowId).string("itemsFrom") == "key_facts")
    }

    @Test func aRenameNeverTakesANameInUseOrOneOfTheRunsOwn() throws {
        let graph = Self.reading()
        #expect(FlowModel.renameValue(graph, "claims", "Original query").config("extract").string("output_key") == "original_query_2")
        let flowId = try #require(graph.nodes.first { $0.nodeType == "FOR_EACH" }?.nodeId)
        let saves = graph.config(flowId).string("saves") ?? ""
        #expect(FlowModel.renameValue(graph, "claims", saves).config("extract").string("output_key") == "\(saves)_2")
    }

    @Test func aBlankOrSameNameChangesNothing() {
        let graph = Self.reading()
        #expect(FlowModel.renameValue(graph, "claims", "  ") == graph)
        #expect(FlowModel.renameValue(graph, "claims", "Claims") == graph)
    }

    @Test func forEachItemsEditedInPlaceKeepTheirOtherFields() {
        let edit = ForEachBody.ItemForm(index: 0, vendorMode: true, vendor: "OPENAI", modelName: "gpt-5.4-nano")
        #expect(ForEachBody.itemOf(edit, before: JSONValue.parse(#"{"vendor":"XAI","model":"grok-4.3","note":"keep"}"#)).jsStringify == #"{"vendor":"OPENAI","model":"gpt-5.4-nano","note":"keep"}"#)
        let named = ForEachBody.ItemForm(index: 0, vendorMode: false, text: " Paris ")
        #expect(ForEachBody.itemOf(named, before: JSONValue.parse(#"{"name":"Rome","id":7}"#)).jsStringify == #"{"name":"Paris","id":7}"#)
        #expect(ForEachBody.itemOf(named, before: .string("Rome")) == .string("Paris"))
        #expect(ForEachBody.itemOf(ForEachBody.ItemForm(index: 0, vendorMode: false, text: "12"), before: .num(3)).jsStringify == "12")
        #expect(ForEachBody.itemOf(named, before: nil).jsStringify == #"{"name":"Paris"}"#)
        #expect(ForEachBody.itemLabel(JSONValue.parse(#"{"vendor":"OPENAI","model":"gpt-5.4-nano"}"#)!, vendorLabel: { $0 == "OPENAI" ? "OpenAI" : $0 }) == "OpenAI · gpt-5.4-nano")
    }
}

struct RouteModelTests {
    /// Review (writes verdict) → Report → End.
    static func twoSteps() -> AgentGraph {
        AgentGraph(
            name: "Review", entryPoint: "review", maxIterations: 10,
            edges: #"{"edges":[{"from":"review","to":"report"},{"from":"report","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                GraphNode(nodeId: "review", nodeType: "GENERATION", name: "Review", config: #"{"output_key":"verdict"}"#),
                GraphNode(nodeId: "report", nodeType: "GENERATION", name: "Report", config: #"{"output_key":"generated_response"}"#),
            ]
        )
    }

    static func routedBy(_ cond: String) -> AgentGraph {
        var graph = twoSteps()
        graph.edges = #"{"edges":[{"from":"report","to":"__end__"}],"conditional_edges":[{"from":"review",\#(cond)}]}"#
        return graph
    }

    static func route(_ graph: AgentGraph) -> GraphNode { graph.nodes.first { $0.nodeType == "ROUTE" }! }

    @Test func aNewRouteComesWithOnePathAndOtherwiseBothGoingOn() {
        let made = RouteModel.insertRouteStep(Self.twoSteps(), "Route", .after("review"))
        let graph = made.graph
        #expect(RouteModel.pathsOf(Self.route(graph)) == [RoutePath(id: "path_1", key: "", op: "is", value: "")])
        #expect(Self.route(graph).config == #"{"paths":[{"id":"path_1","key":"","op":"is","value":""}]}"#)
        let edge = graph.edgesJSON.conditional(from: made.node.nodeId)
        #expect(edge?.conditionType == "rules")
        #expect(edge?.routes.jsonText == #"{"path_1":"report","__default__":"report"}"#)
        #expect(graph.edgesJSON.plain(from: "review")?.to == made.node.nodeId)
        #expect(RouteSettingsView.ruleText(RouteModel.pathsOf(Self.route(graph))[0], []) == "… is …")
    }

    @Test func rulesReadTheValuesSoFarAndEmptinessComparesWithNothing() {
        let made = RouteModel.insertRouteStep(Self.twoSteps(), "Route", .after("review"))
        let id = made.node.nodeId
        let set = RouteModel.setRoutePaths(made.graph, id, [RoutePath(id: "path_1", key: "verdict", op: "is", value: "approved")])
        #expect(Self.route(set).config == #"{"paths":[{"id":"path_1","key":"verdict","op":"is","value":"approved"}]}"#)
        let empty = RouteModel.setRoutePaths(set, id, [RoutePath(id: "path_1", key: "verdict", op: "is_empty")])
        #expect(RouteModel.pathsOf(Self.route(empty)) == [RoutePath(id: "path_1", key: "verdict", op: "is_empty")])
        #expect(StepSummary.summary(empty, Self.route(empty), nameOf: { $0 }) == "1 path and Otherwise")
    }

    @Test func pathsAreAddedReorderedAndRemovedWithTheirLanes() {
        let made = RouteModel.insertRouteStep(Self.twoSteps(), "Route", .after("review"))
        let id = made.node.nodeId
        var paths = RouteModel.pathsOf(made.node)
        paths.append(RoutePath(id: RouteModel.freshPathId(paths), key: "", op: "is", value: ""))
        var graph = RouteModel.setRoutePaths(made.graph, id, paths)
        #expect(RouteModel.pathsOf(Self.route(graph)).map(\.id) == ["path_1", "path_2"])
        #expect(graph.edgesJSON.conditional(from: id)?.target("path_2") == "report")
        graph = RouteModel.setRoutePaths(graph, id, [paths[1], paths[0]])
        #expect(graph.edgesJSON.conditional(from: id)?.routes.keys == ["path_2", "path_1", "__default__"])
        graph = RouteModel.setRoutePaths(graph, id, [paths[0]])
        #expect(graph.edgesJSON.conditional(from: id)?.routes.jsonText == #"{"path_1":"report","__default__":"report"}"#)
    }

    @Test func routingByAValueBecomesARouteStepWithAPathPerValue() {
        let graph = RouteModel.withRouteSteps(Self.routedBy(#""condition_key":"verdict","condition_type":"value","routes":{"approved":"__end__","fixable":"report"}"#))
        let route = Self.route(graph)
        #expect(route.nodeId == "new-1")
        #expect(route.name == "Route by Verdict")
        #expect(RouteModel.pathsOf(route) == [
            RoutePath(id: "approved", key: "verdict", op: "is", value: "approved"),
            RoutePath(id: "fixable", key: "verdict", op: "is", value: "fixable"),
        ])
        #expect(graph.edgesJSON.edges.contains(PlainEdge(from: "review", to: "new-1")))
        #expect(graph.edgesJSON.conditionalEdges == [ConditionalEdge(from: "new-1", conditionKey: "", conditionType: "rules", routes: JSObject([("approved", .str("__end__")), ("fixable", .str("report")), ("__default__", .str("__end__"))]))])
    }

    @Test func yesNoAndAnEmptyListBecomeOnePathAndOtherwise() {
        let yes = RouteModel.withRouteSteps(Self.routedBy(#""condition_key":"needs_more","routes":{"true":"report","false":"__end__"}"#))
        #expect(RouteModel.pathsOf(Self.route(yes)) == [RoutePath(id: "true", key: "needs_more", op: "is_not_empty")])
        #expect(yes.edgesJSON.conditional(from: Self.route(yes).nodeId)?.routes.jsonText == #"{"true":"report","__default__":"__end__"}"#)
        let empty = RouteModel.withRouteSteps(Self.routedBy(#""condition_key":"claims","condition_type":"list_empty","routes":{"true":"__end__","false":"report"}"#))
        #expect(RouteModel.pathsOf(Self.route(empty))[0].op == "is_empty")
    }

    @Test func aToolLoopARouteStepAndAGraphWithNeitherStayAsTheyAre() {
        let plain = Self.twoSteps()
        #expect(RouteModel.withRouteSteps(plain) == plain)
        let tools = Self.routedBy(#""condition_key":"","condition_type":"tool_route","routes":{"builtin":"report","caller":"__end__","none":"__end__"}"#)
        #expect(RouteModel.withRouteSteps(tools) == tools)
        let once = RouteModel.withRouteSteps(Self.routedBy(#""condition_key":"verdict","condition_type":"value","routes":{"approved":"__end__"}"#))
        #expect(RouteModel.withRouteSteps(once) == once)
    }

    @Test func setRoutePathsKeepsEachTargetAndANewOneGoesWhereTheLanesMeet() {
        let graph = RouteModel.withRouteSteps(Self.routedBy(#""condition_key":"verdict","condition_type":"value","routes":{"approved":"report","fixable":"report"}"#))
        let id = Self.route(graph).nodeId
        let paths = RouteModel.pathsOf(Self.route(graph)) + [RoutePath(id: RouteModel.freshPathId(RouteModel.pathsOf(Self.route(graph))), key: "verdict", op: "is_empty")]
        let next = RouteModel.setRoutePaths(graph, id, paths)
        #expect(next.edgesJSON.conditional(from: id)?.routes.jsonText == #"{"approved":"report","fixable":"report","path_3":"report","__default__":"report"}"#)
        #expect(RouteModel.pathsOf(Self.route(next)) == paths)
    }

    @Test func ruleTextNamesTheValueAndLeavesBlanksVisible() {
        let known = [ReadableKey(key: "original_query", label: "Question", sourceType: "BUILTIN"), ReadableKey(key: "verdict", label: "Verdict", sourceStepId: "review", sourceType: "GENERATION")]
        #expect(RouteSettingsView.ruleText(RoutePath(id: "a", key: "verdict", op: "is_not", value: "unsafe"), known) == "Verdict is not unsafe")
        #expect(RouteSettingsView.ruleText(RoutePath(id: "a", key: "verdict", op: "is_not_empty"), known) == "Verdict has a value")
        #expect(RouteSettingsView.ruleText(RoutePath(id: "a", key: "", op: "greater_than"), known) == "… is more than …")
    }
}

struct ApprovalModelTests {
    /// Draft (writes draft) → Send (writes the answer) → End.
    static func emailAgent() -> AgentGraph {
        AgentGraph(
            name: "Email draft", entryPoint: "draft", maxIterations: 10,
            edges: #"{"edges":[{"from":"draft","to":"send"},{"from":"send","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                GraphNode(nodeId: "draft", nodeType: "GENERATION", name: "Draft", config: #"{"output_key":"draft"}"#),
                GraphNode(nodeId: "send", nodeType: "GENERATION", name: "Send", config: #"{"output_key":"generated_response"}"#),
            ]
        )
    }

    static func withApproval() -> (graph: AgentGraph, node: GraphNode) {
        ApprovalModel.insertApprovalStep(emailAgent(), "Approval", .after("draft"))
    }

    @Test func aNewStepShowsTheStepBeforeItSendsBackToItAndGoesOn() {
        let (graph, node) = Self.withApproval()
        #expect(node.config == #"{"question":"Approve this?","max_rounds":3,"show":"draft","send_back":"draft"}"#)
        let edge = graph.edgesJSON.conditional(from: node.nodeId)
        #expect(edge == ConditionalEdge(from: node.nodeId, conditionKey: "", conditionType: "approval", routes: JSObject([("approved", .str("send")), ("not_approved", .str("send")), ("changes", .str("draft"))])))
        #expect(graph.edgesJSON.edges.contains(PlainEdge(from: "draft", to: node.nodeId)))
    }

    @Test func askForChangesJumpsBackUpAndApprovedAndNotApprovedMeetAgain() throws {
        let (graph, node) = Self.withApproval()
        let route = try #require(StepsModel.buildSteps(graph).rows.compactMap(\.routeRow).first)
        #expect(route.fromId == node.nodeId && route.conditionType == "approval" && route.mergeId == "send")
        #expect(route.lanes.map { "\($0.label):\($0.jumpsTo ?? "-")" } == ["approved:-", "changes:draft", "not_approved:-"])
    }

    @Test func itCanShowEarlierStepsOnlyAndSendBackOnlyUpToTheOneItShows() {
        let (graph, node) = Self.withApproval()
        let choices = ApprovalModel.choices(graph, node.nodeId, show: "draft")
        #expect(choices.show.map(\.nodeId) == ["draft"])
        #expect(choices.sendBack.map(\.nodeId) == ["draft"])
        #expect(ApprovalModel.choices(graph, "send", show: "").show.map(\.nodeId) == ["draft"])
    }

    @Test func sendBackToNowhereDropsTheAskForChangesRouteAndPickingOnePutsItBack() {
        let (graph, node) = Self.withApproval()
        let id = node.nodeId
        var value = ApprovalModel.approvalOf(node)
        value.sendBack = ""
        let none = ApprovalModel.setApproval(graph, id, value)
        #expect(none.config(id)["send_back"] == nil)
        #expect(none.edgesJSON.conditional(from: id)?.routes.jsonText == #"{"approved":"send","not_approved":"send"}"#)
        let back = ApprovalModel.setApproval(none, id, ApprovalSettingsValue(show: "draft", question: "Send this email?", sendBack: "draft", rounds: 5))
        #expect(back.config(id).jsonText == #"{"question":"Send this email?","max_rounds":5,"show":"draft","send_back":"draft"}"#)
        #expect(back.edgesJSON.conditional(from: id)?.target("changes") == "draft")
    }

    @Test func aStepWithoutItsDecisionsEdgeGetsOne() {
        var graph = Self.emailAgent()
        graph.nodes.append(GraphNode(nodeId: "ok", nodeType: approvalNodeType, name: "OK", config: "{}"))
        graph.edges = #"{"edges":[{"from":"draft","to":"ok"},{"from":"ok","to":"send"},{"from":"send","to":"__end__"}],"conditional_edges":[]}"#
        let next = ApprovalModel.setApproval(graph, "ok", ApprovalSettingsValue(show: "draft", question: "", sendBack: "draft", rounds: 3))
        #expect(next.edgesJSON.conditional(from: "ok")?.routes.jsonText == #"{"approved":"send","not_approved":"send","changes":"draft"}"#)
        #expect(next.edgesJSON.plain(from: "ok") == nil)
    }

    @Test func removingTheStepItShowsClearsItsSettingsAndItsWayBack() {
        let (graph, node) = Self.withApproval()
        let next = StepsModel.removeStep(graph, "draft")
        #expect(next.config(node.nodeId)["show"] == nil)
        #expect(next.config(node.nodeId)["send_back"] == nil)
        #expect(next.edgesJSON.conditional(from: node.nodeId)?.routes.jsonText == #"{"approved":"send","not_approved":"send"}"#)
    }

    @Test func openingASavedAgentKeepsItsDecisionsOnTheApprovalStep() {
        let (graph, _) = Self.withApproval()
        #expect(RouteModel.withRouteSteps(graph) == graph)
    }

    @Test func itsWayBackIsNoCycleButAMissingNotApprovedRouteIsAnIssue() {
        let (graph, _) = Self.withApproval()
        #expect(GraphValidation.validate(graph).isEmpty)
        var edges = graph.edgesJSON
        edges.conditionalEdges[0].routes = JSObject([("approved", .str("send")), ("changes", .str("draft"))])
        let issues = GraphValidation.validate(graph.withEdges(edges)).map(\.code)
        #expect(issues.contains("condition-routes-invalid"))
        #expect(!issues.contains("cycle-needs-tools-step"))
    }
}
