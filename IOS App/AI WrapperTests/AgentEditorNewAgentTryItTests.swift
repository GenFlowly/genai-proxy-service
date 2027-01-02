import Testing
import Foundation
@testable import AI_Wrapper

/// A new agent's Save payload (GraphAgentEditorPage's handleSave), Try it's runs
/// (useAgentTestRuns.ts) and the editor's counted wording.
@MainActor
struct NewAgentAndTryItTests {
    @Test func aNewAgentSavesItsStepsUnderTheirTempIds() {
        let model = AgentEditorModel(newAgentNamed: "New agent")
        #expect(model.isNew)
        #expect(!model.unsaved)
        #expect(!model.issues.isEmpty)
        let blank = model.graph
        let step = StepsModel.newStep(blank, "MEMORY", "Memory", #"{"max_memories":20}"#)
        let graph = StepsModel.insertStep(blank, step, .start)
        let request = AgentEditorModel.createRequest(graph, category: .memory)
        #expect(request.name == "New agent")
        #expect(request.entryPoint == step.nodeId)
        #expect(step.nodeId.hasPrefix(tempNodeIdPrefix))
        #expect(request.nodes == [CreateGraphAgentRequest.Node(tempId: step.nodeId, nodeType: "MEMORY", name: "Memory", config: #"{"max_memories":20}"#)])
        #expect(request.category == "MEMORY")
        #expect(request.inputName == nil)
        #expect(request.edges.contains(#""to":"__end__""#))
    }

    @Test func aStepSaysThatItsModelIsGoneUntilItNamesAnother() {
        let model = AgentEditorModel(newAgentNamed: "New agent")
        func step(_ name: String, _ vendor: String = "OPENAI") -> GraphNode {
            GraphNode(nodeId: "a", nodeType: "GENERATION", name: "a", config: #"{"model_preference":{"vendor":"\#(vendor)","model":"\#(name)"}}"#)
        }
        #expect(model.modelNote(step("gpt-4")) == nil)
        model.missingModels = [MissingModel(aiVendor: "OPENAI", model: "gpt-4", runsOn: "gpt-5.4-nano")]
        #expect(model.modelNote(step("gpt-4"))?.hasSuffix("this step runs on gpt-5.4-nano.") == true)
        #expect(model.modelNote(step("gpt-4", "CLAUDE")) == nil)
        #expect(model.modelNote(step("gpt-5.4-nano")) == nil)
    }

    @Test func theSavePayloadLeavesOutWhatIsntSet() throws {
        var graph = StepsModel.blankGraph("Ask")
        graph.inputName = ""
        let data = try JSONEncoder().encode(AgentEditorModel.createRequest(graph, category: .conversation))
        let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(json["inputName"] == nil)
        #expect(json["layout"] == nil)
        #expect(json["category"] as? String == "CONVERSATION")
    }

    private func event(_ json: String) -> ActivityEvent {
        ActivityEvent(json: JSONValue.parse(json)!)!
    }

    @Test func aRunThatStreamedToItsEndIsDoneStoppedOrFailed() {
        var run = AgentTryItRun(id: "r1", number: 1, question: "Hi", generationId: "g1", startedAt: Date(timeIntervalSince1970: 0))
        run.events = [event(#"{"v":2,"type":"turn.start","at":0}"#), event(#"{"v":2,"type":"turn.end","at":900,"duration_ms":850,"outcome":"done"}"#)]
        let done = run.ended(stopReason: nil)
        #expect(done.status == .done)
        #expect(done.durationMs == 850)
        #expect(run.ended(stopReason: "cancelled").status == .stopped)
        run.events = [event(#"{"v":2,"type":"turn.end","at":10,"outcome":"error"}"#)]
        let failed = run.ended(stopReason: nil, now: Date(timeIntervalSince1970: 2))
        #expect(failed.status == .failed)
        #expect(failed.durationMs == 2000)
    }

    @Test func aKeptRunReadsItsStatusAndStart() {
        let saved = SavedTestRun(id: "r#1", graphId: "GRP1", question: "Hi", version: 3, draft: true, vendor: "OPENAI", model: "gpt-5.4-nano",
                                 startedAt: "2026-12-22T21:00:00.123Z", durationMs: 1200, status: "stopped")
        let run = AgentTryItRun(saved: saved, number: 2)
        #expect(run.status == .stopped)
        #expect(run.number == 2)
        #expect(!run.loaded)
        #expect(run.startedAt == AgentTryItRun.date("2026-12-22T21:00:00.123Z"))
        #expect(AgentTryItRun.date("2026-12-22T21:00:00Z") != nil)
    }

    @Test func aKeptRunsDetailBringsItsActivityLog() throws {
        let body = #"{"run":{"id":"r#1","graphId":"GRP1","question":"Hi","version":1,"draft":false,"vendor":"OPENAI","model":"gpt-5.4-nano","startedAt":"2026-12-22T21:00:00Z","status":"done"},"response":"Hello","activity":[{"v":2,"type":"turn.start","at":0},{"v":2,"type":"step.start","at":5,"id":"s1","name":"Agent","kind":"llm"},{"v":2,"type":"turn.end","at":40,"outcome":"done"}],"error":null}"#
        let detail = try SavedTestRunDetail(data: Data(body.utf8))
        #expect(detail.response == "Hello")
        #expect(detail.activity.map(\.type) == [.turnStart, .stepStart, .turnEnd])
        #expect(detail.error == nil)
    }

    @Test func tryItRunsOnTheChatsFirstModel() {
        let configs = [AIConfig(aiVendor: AIVendor("OPENAI"), model: " "), AIConfig(aiVendor: AIVendor("XAI"), model: "grok-4.3")]
        #expect(AgentTryItModel.config(configs)?.model == "grok-4.3")
        #expect(AgentTryItModel.config([]) == nil)
    }

    @Test func countsReadInTheSingularForOne() {
        let graph = AgentGraph(
            name: "A", entryPoint: "fe", maxIterations: 1,
            edges: #"{"edges":[{"from":"fe","to":"__end__"}],"conditional_edges":[]}"#,
            nodes: [
                GraphNode(nodeId: "fe", nodeType: "FOR_EACH", name: "For each", config: #"{"steps":["s"],"items":[{"vendor":"OPENAI","model":"gpt-5.4-nano"}],"saves":"r"}"#),
                GraphNode(nodeId: "s", nodeType: "GENERATION", name: "Step", config: "{}"),
                GraphNode(nodeId: "par", nodeType: "PARALLEL", name: "Parallel", config: #"{"branches":[["s"]]}"#),
                GraphNode(nodeId: "loop", nodeType: "LOOP", name: "Loop", config: #"{"steps":["s"],"maxPasses":1}"#),
                GraphNode(nodeId: "loop2", nodeType: "LOOP", name: "Loop", config: #"{"steps":["s","s"],"exit":{"v":2,"type":"bool","key":"ok"},"maxPasses":2}"#),
                GraphNode(nodeId: "fe2", nodeType: "FOR_EACH", name: "For each", config: #"{"steps":["s","s"],"items":["a","b"],"saves":"r"}"#),
            ]
        )
        let summary = { (id: String) in StepSummary.summary(graph, graph.node(id)!, nameOf: { $0 }) }
        #expect(summary("fe") == "1 item · 1 step inside")
        #expect(summary("fe2") == "2 items · 2 steps inside")
        #expect(summary("par") == "1 branch")
        #expect(summary("loop") == "Up to 1 pass")
        #expect(summary("loop2") == "Until {ok} is true · up to 2 passes")
        #expect(L("agentEditor.flow.forEachJoin", ["count": 1]) == "When it finishes, its result becomes")
        #expect(L("agentEditor.flow.forEachJoin", ["count": 3]) == "When all 3 finish, their results become")
        #expect(L("agentEditor.summary.rounds", ["count": "1"]) == "up to 1 round")
        #expect(L("agentEditor.helpers.rounds", ["count": 4]) == "up to 4 rounds")
        #expect(L("agentsPage.graphEditorPage.tryIt.deleteAllConfirm", ["count": 1]) == "Delete 1 run?")
        #expect(L("agentEditor.summary.memory", ["count": "1", "recall": "4"]) == "1 core memory · recalls up to 4 related")
        #expect(L("agentEditor.summary.memory", ["count": "20", "recall": "4"]) == "20 core memories · recalls up to 4 related")
    }
}
