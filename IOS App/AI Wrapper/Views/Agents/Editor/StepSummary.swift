import Foundation

/// A step's one-line summary in the Steps view (AgentSteps.tsx summaryOf). An LLM step's
/// tools and helpers are its own lists, else those of the Tools step its tool loop runs.
nonisolated enum StepSummary {
    /// Tools as their switches count them: the scratch-file tools are one.
    static func toolCount(_ names: [String]) -> Int {
        let known = StepTools.all.flatMap(\.names)
        return StepTools.all.filter { StepTools.isOn(names, $0) }.count + names.filter { !known.contains($0) }.count
    }

    static func modelOf(_ config: JSObject) -> String {
        let preference = config.object("model_preference")
        let candidates = [preference?.string("model"), config.string("model_override"), config.string("model")]
        return candidates.compactMap { $0 }.first { !$0.isEmpty } ?? ""
    }

    static func summary(_ graph: AgentGraph, _ node: GraphNode, nameOf: (String) -> String) -> String {
        let config = AgentGraph.config(of: node)
        guard let kind = StepTypeInfo.kind(node.nodeType) else {
            return L("agentEditor.summary.unknownType", ["type": node.nodeType])
        }
        let id = node.nodeId
        if kind == "llm" {
            let loop = (StepsModel.buildSteps(graph).toolsOf[id] ?? []).compactMap { graph.node($0) }
            let loopConfigs = loop.map { AgentGraph.config(of: $0) }
            let hasToolLoop = !loop.isEmpty
            let ownList = config["tools"]?.array != nil
            var parts = [FlowModel.runsOnItemModel(graph, id) ? L("agentEditor.summary.selectedModel") : (modelOf(config).isEmpty ? L("agentEditor.platformDefault") : modelOf(config))]
            switch OutputContract.creativityOf(config["temperature"]) {
            case "custom": parts.append(L("agentEditor.summary.customCreativity", ["value": config["temperature"]?.jsStringify ?? ""]))
            case "default": break
            case let preset: parts.append(L("agentEditor.summary.creativity.\(preset)"))
            }
            if !OutputContract.outputFieldsOf(config).isEmpty { parts.append(L("agentEditor.summary.formattedResponse")) }
            let lists = { (key: String) -> [String] in
                (ownList ? [config] : loopConfigs).flatMap { $0.strings(key) ?? [] }
            }
            let tools = toolCount(lists("tools"))
            let asked = toolCount(lists("ask_before"))
            if tools > 0 {
                let toolsPart = tools == 1 ? L("agentEditor.summary.oneTool") : L("agentEditor.summary.tools", ["n": tools])
                parts.append(asked > 0 ? "\(toolsPart), \(asked == 1 ? L("agentEditor.summary.oneAsksFirst") : L("agentEditor.summary.asksFirst", ["n": asked]))" : toolsPart)
            } else if hasToolLoop {
                parts.append(L("agentEditor.summary.toolsOn"))
            }
            let helperIds = Set(config.strings("helperIds") ?? []).count
            let inline = config["subagents"]?.array != nil
                ? config["subagents"]?.array?.count ?? 0
                : loopConfigs.reduce(0) { $0 + ($1["subagents"]?.array?.count ?? 0) }
            let helpers = helperIds + inline
            if helpers > 0 { parts.append(helpers == 1 ? L("agentEditor.summary.oneHelper") : L("agentEditor.summary.helpers", ["n": helpers])) }
            let prompt = config.string("harness_prompt") ?? ""
            let rules = StepTools.isAnsweringStep(graph, id) ? WorkingRules.all.filter { WorkingRules.isRuleOn(prompt, $0.id) }.count : 0
            if rules > 0 { parts.append(rules == 1 ? L("agentEditor.summary.oneRule") : L("agentEditor.summary.rules", ["n": rules])) }
            let maxRounds = config.number("max_rounds") ?? 0
            let rounds = maxRounds != 0 && maxRounds.isFinite ? JSONValue.jsNumber(maxRounds) : String(graph.maxIterations)
            if hasToolLoop || (config["tools"]?.array?.count ?? 0) > 0 {
                parts.append(L("agentEditor.summary.rounds", ["count": rounds]))
            }
            return parts.joined(separator: " · ")
        }
        switch node.nodeType {
        case RouteModel.nodeType:
            let paths = RouteModel.pathsOf(node).count
            return paths == 1 ? L("agentEditor.summary.routeOne") : L("agentEditor.summary.route", ["n": paths])
        case "MEMORY":
            let core = config.number("max_memories").flatMap { $0 == 0 ? nil : $0 } ?? 20
            let recall = config.number("recall_top_k") ?? 4
            return L("agentEditor.summary.memory", ["count": JSONValue.jsNumber(core), "recall": JSONValue.jsNumber(recall)])
        case approvalNodeType:
            let approval = ApprovalModel.approvalOf(node)
            if approval.show.isEmpty { return L("agentEditor.summary.approvalNoShow") }
            let question = approval.question.isEmpty ? ApprovalModel.defaultQuestion : approval.question
            return approval.sendBack.isEmpty
                ? L("agentEditor.summary.approvalNoRounds", ["name": nameOf(approval.show), "question": question])
                : L("agentEditor.summary.approval", ["name": nameOf(approval.show), "question": question, "count": approval.rounds])
        case "HUMAN_INPUT":
            return L("agentEditor.summary.human", ["prompt": config.string("prompt") ?? ""])
        case Agent.codingAgentNodeType:
            let agentValue = config.string("agent") ?? ""
            let agent = ["claude-code": "Claude Code", "codex": "Codex", "opencode": "OpenCode"][agentValue] ?? agentValue
            let workspace = (config.string("workspace") ?? "").trimmingCharacters(in: .whitespaces)
            let model = (config.string("model") ?? "").trimmingCharacters(in: .whitespaces)
            if workspace.isEmpty { return L("agentEditor.summary.codingNoWorkspace", ["agent": agent]) }
            return model.isEmpty
                ? L("agentEditor.summary.coding", ["agent": agent, "workspace": workspace])
                : L("agentEditor.summary.codingModel", ["agent": agent, "model": model, "workspace": workspace])
        case toolExecutorNodeType:
            return L("agentEditor.summary.toolsStep")
        case "PARALLEL":
            return L("agentEditor.summary.parallel", ["count": config["branches"]?.array?.count ?? 0])
        case "FOR_EACH":
            let inside = L("agentEditor.summary.stepsInside", ["count": config["steps"]?.array?.count ?? 0])
            if let from = config.string("itemsFrom"), !from.isEmpty {
                return L("agentEditor.summary.forEachList", ["list": "{\(from)}", "inside": inside])
            }
            if let items = config["items"]?.array {
                return L("agentEditor.summary.forEachItems", ["items": L("agentEditor.summary.items", ["count": items.count]), "inside": inside])
            }
            return L("agentEditor.summary.forEach", ["inside": inside])
        case "LOOP":
            let exit = config.object("exit")
            let passes = config.number("maxPasses").flatMap { $0 == 0 ? nil : $0 }
            if let key = exit?.string("key"), !key.isEmpty {
                let value: String
                if let list = exit?["value"]?.array {
                    value = list.map { $0.string ?? $0.jsStringify }.joined(separator: " / ")
                } else {
                    value = exit?["value"].map { $0.string ?? $0.jsStringify } ?? ""
                }
                let template = exit?.string("type") == "bool" ? "agentEditor.summary.loopTrue" : exit?.string("type") == "list_empty" ? "agentEditor.summary.loopEmpty" : "agentEditor.summary.loopUntil"
                return L(template, ["key": "{\(key)}", "value": value, "count": passes.map(JSONValue.jsNumber) ?? "?"])
            }
            return L("agentEditor.summary.loop", ["count": passes.map(JSONValue.jsNumber) ?? "1"])
        default:
            return ""
        }
    }
}
