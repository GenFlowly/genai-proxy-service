import Testing
import Foundation
@testable import AI_Wrapper

/// The agent editor's graph model: the same input as the web's stepsModel.ts and
/// serialization.ts gives the same JSON out (stepsModel.test.tsx, ported).
enum StepsFixtures {
    static func node(_ id: String, _ type: String = "GENERATION", _ config: String = "{}") -> GraphNode {
        GraphNode(nodeId: id, nodeType: type, name: id, config: config)
    }

    static func graph(_ nodes: [GraphNode], edges: String, entry: String, maxIterations: Int = 40) -> AgentGraph {
        AgentGraph(graphId: "g1", name: "Agent", entryPoint: entry, maxIterations: maxIterations, edges: edges, nodes: nodes)
    }

    /// Memory → Agent (tool loop through Tools) → END.
    static func simple() -> AgentGraph {
        graph(
            [node("mem", "MEMORY"), node("agent"), node("tools", "TOOL_EXECUTOR")],
            edges: #"{"edges":[{"from":"mem","to":"agent"},{"from":"tools","to":"agent"}],"conditional_edges":[{"from":"agent","condition_key":"tool_route","condition_type":"tool_route","routes":{"builtin":"tools","caller":"__end__","none":"__end__"}}]}"#,
            entry: "mem"
        )
    }

    /// Classify routes by value (billing, tech, default) and the lanes meet at Final.
    static func routed() -> AgentGraph {
        graph(
            [node("classify"), node("b"), node("t"), node("g"), node("final")],
            edges: #"{"edges":[{"from":"b","to":"final"},{"from":"t","to":"final"},{"from":"g","to":"final"},{"from":"final","to":"__end__"}],"conditional_edges":[{"from":"classify","condition_key":"intent","condition_type":"value","routes":{"billing":"b","tech":"t","__default__":"g"}}]}"#,
            entry: "classify"
        )
    }

    static func stepIds(_ graph: AgentGraph) -> [String] {
        StepsModel.buildSteps(graph).rows.map { $0.stepId ?? "route" }
    }

    static func plain(_ graph: AgentGraph) -> [PlainEdge] { graph.edgesJSON.edges }

    static func routes(_ graph: AgentGraph, _ from: String) -> [String: String] {
        Dictionary(uniqueKeysWithValues: (graph.edgesJSON.conditional(from: from)?.routes.pairs ?? []).map { ($0.0, $0.1.string ?? "") })
    }

    static func config(_ graph: AgentGraph, _ id: String) -> JSObject { graph.config(id) }

    static func e(_ from: String, _ to: String) -> PlainEdge { PlainEdge(from: from, to: to) }
}

struct JSJSONTests {
    @Test func numbersPrintAsJavaScriptPrintsThem() {
        #expect(JSONValue.jsNumber(0.2) == "0.2")
        #expect(JSONValue.jsNumber(1) == "1")
        #expect(JSONValue.jsNumber(1.0) == "1")
        #expect(JSONValue.jsNumber(0.85) == "0.85")
        #expect(JSONValue.jsNumber(-0.0) == "0")
        #expect(JSONValue.jsNumber(200000) == "200000")
        #expect(JSONValue.jsNumber(1e21) == "1e+21")
        #expect(JSONValue.jsNumber(1e-7) == "1e-7")
        #expect(JSONValue.jsNumber(0.000001) == "0.000001")
        #expect(JSONValue.jsNumber(123456789012345680000) == "123456789012345680000")
        #expect(JSONValue.jsNumber(1.5) == "1.5")
        #expect(JSONValue.jsNumber(-2.25) == "-2.25")
    }

    @Test func parsingNormalizesNumbersAndPutsIndexKeysFirst() {
        let object = JSObject(JSONValue.parse(#"{"b":1.50,"2":0,"a":1e2,"1":3,"b":7}"#))!
        #expect(object.jsonText == #"{"1":3,"2":0,"b":7,"a":100}"#)
    }

    @Test func stringsEscapeAsJSONStringifyDoes() {
        let value = JSONValue.string("a\"b\\c\n\t\u{08}\u{0C}\u{01}é/—")
        #expect(value.jsStringify == "\"a\\\"b\\\\c\\n\\t\\b\\f\\u0001é/—\"")
    }

    @Test func settingAKeyKeepsItsPlaceAndNilRemovesIt() {
        var object = JSObject([("a", .num(1)), ("b", .num(2))])
        object["a"] = .num(3)
        object["c"] = .str("x")
        object["b"] = nil
        #expect(object.jsonText == #"{"a":3,"c":"x"}"#)
    }
}

struct BuildStepsTests {
    typealias F = StepsFixtures

    @Test func listsStepsTopToBottomAndAToolLoopBelongsToItsLLMStep() {
        let layout = StepsModel.buildSteps(F.simple())
        #expect(F.stepIds(F.simple()) == ["mem", "agent"])
        #expect(layout.toolsOf == ["agent": ["tools"]])
        #expect(layout.unplaced.isEmpty)
    }

    @Test func aRoutingStepIsFollowedByOneLanePerRoute() throws {
        let layout = StepsModel.buildSteps(F.routed())
        #expect(layout.rows.map { $0.stepId == nil ? "route" : "step" } == ["step", "route", "step"])
        let route = try #require(layout.rows[1].routeRow)
        #expect(route.conditionKey == "intent")
        #expect(route.mergeId == "final")
        #expect(route.lanes.map(\.label) == ["billing", "tech", "__default__"])
        #expect(route.lanes.map(\.rows) == [[.step("b")], [.step("t")], [.step("g")]])
        #expect(route.lanes.allSatisfy { !$0.endsRun })
    }

    @Test func lanesThatNeverMeetEndTheRunAndALaneBackJumpsToIt() throws {
        let graph = F.graph(
            [F.node("writer"), F.node("reviewer"), F.node("revise")],
            edges: #"{"edges":[{"from":"writer","to":"reviewer"},{"from":"revise","to":"__end__"}],"conditional_edges":[{"from":"reviewer","condition_key":"verdict","condition_type":"value","routes":{"approved":"__end__","fixable":"revise","redo":"writer"}}]}"#,
            entry: "writer"
        )
        let route = try #require(StepsModel.buildSteps(graph).rows[2].routeRow)
        #expect(route.mergeId == nil)
        #expect(route.lanes == [
            RouteLane(label: "approved", rows: [], jumpsTo: nil, endsRun: true),
            RouteLane(label: "fixable", rows: [.step("revise")], jumpsTo: nil, endsRun: true),
            RouteLane(label: "redo", rows: [], jumpsTo: "writer", endsRun: false),
        ])
    }

    @Test func boolRoutesRenderTrueAndFalseLanes() throws {
        let graph = F.graph(
            [F.node("check"), F.node("fix")],
            edges: #"{"edges":[{"from":"fix","to":"__end__"}],"conditional_edges":[{"from":"check","condition_key":"ok","routes":{"true":"__end__","false":"fix"}}]}"#,
            entry: "check"
        )
        let route = try #require(StepsModel.buildSteps(graph).rows[1].routeRow)
        #expect(route.conditionType == "bool")
        #expect(route.lanes.map { "\($0.label):\($0.rows.count)" } == ["true:0", "false:1"])
    }

    @Test func stepsOnNoPathAreUnplacedButStepsInsideAFlowStepAreNot() {
        let graph = F.graph(
            [F.node("a"), F.node("orphan"), F.node("each", "FOR_EACH", #"{"steps":["inner"]}"#), F.node("inner")],
            edges: #"{"edges":[{"from":"a","to":"each"},{"from":"each","to":"__end__"}],"conditional_edges":[]}"#,
            entry: "a"
        )
        #expect(F.stepIds(graph) == ["a", "each"])
        #expect(StepsModel.buildSteps(graph).unplaced == ["orphan"])
    }

    @Test func anEmptyAgentHasNoRows() {
        let graph = F.graph([], edges: #"{"edges":[],"conditional_edges":[]}"#, entry: "")
        #expect(StepsModel.buildSteps(graph) == StepsLayout(rows: [], toolsOf: [:], unplaced: []))
    }
}

struct AddingAndRemovingStepsTests {
    typealias F = StepsFixtures

    @Test func atTheStartItBecomesTheEntryPoint() {
        let g = F.simple()
        let next = StepsModel.insertStep(g, StepsModel.newStep(g, "HUMAN_INPUT", "Human check"), .start)
        #expect(next.entryPoint == "new-1")
        #expect(F.plain(next).contains(F.e("new-1", "mem")))
        #expect(F.stepIds(next) == ["new-1", "mem", "agent"])
        #expect(next.node("new-1") == GraphNode(nodeId: "new-1", nodeType: "HUMAN_INPUT", name: "Human check", config: "{}"))
    }

    @Test func betweenTwoStepsItRelinksTheEdge() {
        let g = F.simple()
        let next = StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "LLM step"), .after("mem"))
        #expect(F.plain(next) == [F.e("mem", "new-1"), F.e("tools", "agent"), F.e("new-1", "agent")])
        #expect(F.stepIds(next) == ["mem", "new-1", "agent"])
    }

    @Test func afterAnLLMStepWithToolsItContinuesItsWayOut() {
        let g = F.simple()
        let next = StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "Check"), .after("agent"))
        #expect(F.routes(next, "agent") == ["builtin": "tools", "caller": "__end__", "none": "new-1"])
        #expect(F.plain(next).contains(F.e("new-1", "__end__")))
        #expect(F.plain(next).contains(F.e("tools", "agent")))
        #expect(F.stepIds(next) == ["mem", "agent", "new-1"])
    }

    @Test func intoAnEmptyAgentItMakesTheFirstStep() {
        let g = F.graph([], edges: #"{"edges":[],"conditional_edges":[]}"#, entry: "")
        let next = StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "LLM step"), .start)
        #expect(next.entryPoint == "new-1")
        #expect(F.plain(next) == [F.e("new-1", "__end__")])
    }

    @Test func atTheStartOfALaneItGoesBetweenTheRoutingStepAndTheLane() throws {
        let g = F.routed()
        let next = StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "Refund"), .lane(fromId: "classify", label: "billing"))
        #expect(F.routes(next, "classify")["billing"] == "new-1")
        #expect(F.plain(next).contains(F.e("new-1", "b")))
        let route = try #require(StepsModel.buildSteps(next).rows[1].routeRow)
        #expect(route.lanes[0].rows.compactMap(\.stepId) == ["new-1", "b"])
    }

    @Test func afterARouteBlockItGoesWhereTheLanesMeet() {
        let g = F.routed()
        let next = StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "Summarize"), .afterRoute(fromId: "classify"))
        for lane in ["b", "t", "g"] { #expect(F.plain(next).contains(F.e(lane, "new-1"))) }
        #expect(F.plain(next).contains(F.e("new-1", "final")))
        #expect(F.stepIds(next) == ["classify", "route", "new-1", "final"])
    }

    @Test func rightAfterARoutingStepIsRefused() {
        let g = F.routed()
        #expect(StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "X"), .after("classify")) == g)
    }

    @Test func removingRelinksAroundIt() {
        let g = F.simple()
        let withCheck = StepsModel.insertStep(g, StepsModel.newStep(g, "GENERATION", "Check"), .after("mem"))
        let next = StepsModel.removeStep(withCheck, "new-1")
        #expect(next.edgesJSON == g.edgesJSON)
        #expect(next.nodes == g.nodes)
    }

    @Test func theFirstStepHandsTheEntryPointOn() {
        let next = StepsModel.removeStep(F.simple(), "mem")
        #expect(next.entryPoint == "agent")
        #expect(next.nodes.map(\.nodeId) == ["agent", "tools"])
    }

    @Test func anLLMStepGoesWithItsToolLoop() {
        let next = StepsModel.removeStep(F.simple(), "agent")
        #expect(next.nodes.map(\.nodeId) == ["mem"])
        #expect(next.edges == #"{"edges":[{"from":"mem","to":"__end__"}],"conditional_edges":[]}"#)
    }

    @Test func aFlowStepGoesWithTheStepsInsideIt() {
        let g = F.graph(
            [F.node("a"), F.node("each", "FOR_EACH", #"{"steps":["inner"]}"#), F.node("inner")],
            edges: #"{"edges":[{"from":"a","to":"each"},{"from":"each","to":"__end__"}],"conditional_edges":[]}"#,
            entry: "a"
        )
        let next = StepsModel.removeStep(g, "each")
        #expect(next.nodes.map(\.nodeId) == ["a"])
        #expect(F.plain(next) == [F.e("a", "__end__")])
    }

    @Test func aRoutingStepContinuesWhereItsLanesMeet() {
        #expect(StepsModel.removeStep(F.routed(), "classify").entryPoint == "final")
    }

    @Test func theLastStepLeavesAnEmptyAgent() {
        let g = F.graph([F.node("only")], edges: #"{"edges":[{"from":"only","to":"__end__"}],"conditional_edges":[]}"#, entry: "only")
        let next = StepsModel.removeStep(g, "only")
        #expect(next.entryPoint == "")
        #expect(next.nodes.isEmpty)
        #expect(next.edges == #"{"edges":[],"conditional_edges":[]}"#)
    }
}

struct ReorderingAndEditingStepsTests {
    typealias F = StepsFixtures

    @Test func movingAStepDownSwapsItAndKeepsTheToolLoop() {
        let next = StepsModel.moveStep(F.simple(), "mem", up: false)
        #expect(F.stepIds(next) == ["agent", "mem"])
        #expect(next.entryPoint == "agent")
        #expect(F.routes(next, "agent") == ["builtin": "tools", "caller": "__end__", "none": "mem"])
        #expect(F.plain(next).contains(F.e("tools", "agent")))
        #expect(F.plain(next).contains(F.e("mem", "__end__")))
    }

    @Test func movingUpIsTheInverse() {
        let back = StepsModel.moveStep(StepsModel.moveStep(F.simple(), "mem", up: false), "mem", up: true)
        #expect(F.stepIds(back) == ["mem", "agent"])
        #expect(back.entryPoint == "mem")
    }

    @Test func theMiddleOfThreeMovesUpToTheTop() {
        let g = StepsModel.insertStep(F.simple(), StepsModel.newStep(F.simple(), "GENERATION", "Plan"), .after("mem"))
        let next = StepsModel.moveStep(g, "new-1", up: true)
        #expect(F.stepIds(next) == ["new-1", "mem", "agent"])
        #expect(next.entryPoint == "new-1")
    }

    @Test func theEndsAndRoutingStepsDoNotMove() {
        #expect(!StepsModel.canMoveStep(F.simple(), "mem", up: true))
        #expect(!StepsModel.canMoveStep(F.simple(), "agent", up: false))
        #expect(!StepsModel.canMoveStep(F.routed(), "classify", up: false))
        #expect(!StepsModel.canMoveStep(F.routed(), "final", up: true))
        #expect(StepsModel.moveStep(F.simple(), "mem", up: true) == F.simple())
    }

    @Test func renamesAndConfigChangesTouchOnlyThatStep() {
        let renamed = StepsModel.renameStep(F.simple(), "mem", "Recall")
        #expect(renamed.nodes[0].name == "Recall")
        let configured = renamed.settingConfig("agent", #"{"model":"gpt-5.4-nano"}"#)
        #expect(configured.nodes[1].config == #"{"model":"gpt-5.4-nano"}"#)
        #expect(configured.edges == F.simple().edges)
    }

    @Test func routingOnKeepsWhereTheStepWentAndOffContinuesToItsFirstRoute() {
        let on = StepsModel.applyConditional(F.simple(), "mem", .init(key: "needs_memory", type: "bool", routes: ["true", "false"]))
        #expect(StepsModel.conditionalOf(on, "mem") == .init(key: "needs_memory", type: "bool", routes: ["true", "false"]))
        #expect(F.routes(on, "mem") == ["true": "agent", "false": "agent"])
        #expect(on.edgesJSON.conditional(from: "mem")?.conditionType == nil)
        #expect(!F.plain(on).contains { $0.from == "mem" })
        let off = StepsModel.applyConditional(on, "mem", nil)
        #expect(F.plain(off).contains(F.e("mem", "agent")))
        #expect(StepsModel.conditionalOf(off, "mem") == nil)
    }

    @Test func renamedRoutesKeepTheirTargets() {
        let next = StepsModel.applyConditional(F.routed(), "classify", .init(key: "intent", type: "value", routes: ["money", "tech", "__default__"]), renames: ["billing": "money"])
        #expect(F.routes(next, "classify") == ["money": "b", "tech": "t", "__default__": "g"])
    }

    @Test func aNewRouteGoesBeforeTheDefaultRouteAndEndsTheRun() {
        let next = StepsModel.addRoute(F.routed(), "classify", "sales")
        #expect(next.edgesJSON.conditional(from: "classify")?.routes.jsonText == #"{"billing":"b","tech":"t","sales":"__end__","__default__":"g"}"#)
        #expect(StepsModel.addRoute(next, "classify", "sales") == next)
        #expect(StepsModel.addRoute(next, "classify", "  ") == next)
    }

    @Test func uniqueStepNamesCountUp() {
        #expect(StepChoice.uniqueStepName("LLM Loop", taken: ["LLM Loop", "LLM Loop 2"]) == "LLM Loop 3")
        #expect(StepChoice.uniqueStepName("Memory", taken: ["LLM Loop"]) == "Memory")
    }
}

struct CanonicalGraphTests {
    typealias F = StepsFixtures

    @Test func matchesWhatTheGraphViewSerializes() {
        var g = F.simple()
        g.layout = #"{"positions":{"mem":{"x":0,"y":0},"agent":{"x":300.4,"y":0},"tools":{"x":300,"y":199.5}}}"#
        let canonical = GraphCanonical.canonical(g)
        #expect(canonical.edges == #"{"edges":[{"from":"mem","to":"agent"},{"from":"tools","to":"agent"}],"conditional_edges":[{"from":"agent","condition_key":"tool_route","routes":{"builtin":"tools","caller":"__end__","none":"__end__"},"condition_type":"tool_route"}]}"#)
        #expect(canonical.layout == #"{"positions":{"mem":{"x":0,"y":0},"agent":{"x":300,"y":0},"tools":{"x":300,"y":200},"__end__":{"x":0,"y":0}}}"#)
        #expect(canonical.nodes == g.nodes)
    }

    @Test func plainEdgesFollowTheStepOrderAndBoolConditionsOmitTheirType() {
        let g = F.graph(
            [F.node("a"), F.node("b"), F.node("c")],
            edges: #"{"edges":[{"from":"c","to":"__end__"},{"from":"zzz","to":"a"},{"from":"b","to":"c"}],"conditional_edges":[{"from":"a","condition_key":"ok","condition_type":"bool","routes":{"false":"c","true":"b"}}]}"#,
            entry: "a"
        )
        #expect(GraphCanonical.canonical(g).edges == #"{"edges":[{"from":"b","to":"c"},{"from":"c","to":"__end__"}],"conditional_edges":[{"from":"a","condition_key":"ok","routes":{"true":"b","false":"c"}}]}"#)
    }

    @Test func aStoredToolRouteWithoutAConditionKeyStaysWithoutOne() {
        let g = StepsFixtures.graph(
            [StepsFixtures.node("mem", "MEMORY"), StepsFixtures.node("agent"), StepsFixtures.node("tools", "TOOL_EXECUTOR")],
            edges: #"{"edges":[{"from":"mem","to":"agent"},{"from":"tools","to":"agent"}],"conditional_edges":[{"from":"agent","condition_type":"tool_route","routes":{"builtin":"tools","caller":"__end__","none":"__end__"}}]}"#,
            entry: "mem"
        )
        #expect(GraphCanonical.canonical(g).edges == #"{"edges":[{"from":"mem","to":"agent"},{"from":"tools","to":"agent"}],"conditional_edges":[{"from":"agent","routes":{"builtin":"tools","caller":"__end__","none":"__end__"},"condition_type":"tool_route"}]}"#)
    }

    @Test func isStable() {
        let once = GraphCanonical.canonical(F.routed())
        #expect(GraphCanonical.canonical(once) == once)
    }

    @Test func aStepWithNoPositionGetsOneAndArrangedOnesStay() throws {
        var arranged = F.simple()
        arranged.layout = #"{"positions":{"mem":{"x":11,"y":22},"agent":{"x":333,"y":44},"tools":{"x":555,"y":666},"__end__":{"x":777,"y":88}}}"#
        let next = GraphCanonical.canonical(StepsModel.insertStep(arranged, StepsModel.newStep(arranged, "GENERATION", "Check"), .after("mem")))
        let positions = try #require(JSObject(JSONValue.parse(next.layout ?? ""))?.object("positions"))
        #expect(positions["mem"]?.jsStringify == #"{"x":11,"y":22}"#)
        #expect(positions["agent"]?.jsStringify == #"{"x":333,"y":44}"#)
        #expect(positions["tools"]?.jsStringify == #"{"x":555,"y":666}"#)
        #expect(positions.object("new-1")?.number("x") != nil)
        #expect(positions.keys == ["mem", "agent", "tools", "new-1", "__end__"])
    }

    @Test func anEmptyInputNameIsLeftOut() {
        var g = F.simple()
        g.inputName = ""
        #expect(GraphCanonical.canonical(g).inputName == nil)
        g.inputName = "Question"
        #expect(GraphCanonical.canonical(g).inputName == "Question")
    }
}

struct AgentSnapshotTests {
    @Test func aSnapshotSendsEveryKeyNullsIncluded() throws {
        let graph = StepsFixtures.simple()
        let data = try JSONEncoder().encode(AgentSnapshot(graph, category: "CONVERSATION"))
        let object = try #require(JSObject(JSONValue.parse(data)))
        #expect(Set(object.keys) == ["name", "category", "maxIterations", "inputName", "entryPoint", "edges", "layout", "nodes"])
        #expect(object["inputName"]?.isNull == true)
        #expect(object["layout"]?.isNull == true)
    }

    @Test func aSettingSwitchedOffAndBackOnIsNoChange() {
        let a = AgentSnapshot(StepsFixtures.simple().settingConfig("agent", #"{"a":1,"b":2}"#), category: "CONVERSATION")
        let b = AgentSnapshot(StepsFixtures.simple().settingConfig("agent", #"{"b":2,"a":1}"#), category: "CONVERSATION")
        #expect(AgentSnapshot.sameAgent(a, b))
        #expect(!AgentSnapshot.sameAgent(a, AgentSnapshot(StepsFixtures.simple(), category: "CONVERSATION")))
        #expect(!AgentSnapshot.sameAgent(a, AgentSnapshot(StepsFixtures.simple().settingConfig("agent", #"{"a":1,"b":2}"#), category: "MEMORY")))
    }
}
