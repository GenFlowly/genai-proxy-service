import Testing
import Foundation
@testable import AI_Wrapper

/// A new agent's Save payload (GraphAgentEditorPage's handleSave) and the editor's counted wording.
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

    @Test func theSavePayloadLeavesOutWhatIsntSet() throws {
        var graph = StepsModel.blankGraph("Ask")
        graph.inputName = ""
        let data = try JSONEncoder().encode(AgentEditorModel.createRequest(graph, category: .conversation))
        let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(json["inputName"] == nil)
        #expect(json["layout"] == nil)
        #expect(json["category"] as? String == "CONVERSATION")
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
        #expect(L("agentEditor.summary.memory", ["count": "1", "recall": "4"]) == "1 core memory · recalls up to 4 related")
        #expect(L("agentEditor.summary.memory", ["count": "20", "recall": "4"]) == "20 core memories · recalls up to 4 related")
    }
}
