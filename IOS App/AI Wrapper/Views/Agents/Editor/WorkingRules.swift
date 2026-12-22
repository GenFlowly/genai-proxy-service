import Foundation

// "How it works": the answering step's working rules (`harness_prompt`), as switches
// (AgentStepsWidget/workingRules.ts). Each rule is one sentence of the text; turning a switch
// on or off adds or removes exactly that sentence and leaves everything else as written.

nonisolated struct WorkingRule: Equatable, Identifiable {
    enum Group: String, CaseIterable { case before, `while`, stop, answer }

    let id: String
    let group: Group
    let sentence: String
    /// The tool the rule is about; off and disabled while that tool is off.
    var needs: String?
    /// Rules of one paragraph are joined by a space, paragraphs by a blank line.
    let paragraph: String

    var label: String { L("agentEditor.rules.\(id)") }
}

nonisolated enum WorkingRules {
    static let opening = "You are an autonomous agent. Work in a loop: plan, act with your tools, observe the results, and continue until the task is complete — then give one final, complete answer."

    /// In the order they appear in the text.
    static let all: [WorkingRule] = [
        WorkingRule(id: "todos", group: .while, sentence: "Planning: for any task with three or more steps, write your plan with write_todos before starting, keep exactly one item in_progress, and mark items completed the moment they are done.", needs: "todos", paragraph: "planning"),
        WorkingRule(id: "knowledge", group: .before, sentence: "Knowledge: when the answer may depend on the user's own data, search the knowledge base with search_knowledge_base before answering.", needs: "knowledge", paragraph: "knowledge"),
        WorkingRule(id: "refine", group: .while, sentence: "Refine the query and search again if the first results do not cover the question.", paragraph: "knowledge"),
        WorkingRule(id: "web", group: .before, sentence: "Use web_search for current public information.", needs: "web", paragraph: "knowledge"),
        WorkingRule(id: "cite", group: .answer, sentence: "Cite sources inline with their [n] markers.", paragraph: "knowledge"),
        WorkingRule(id: "files", group: .while, sentence: "Working files: fs_write/fs_read/fs_list are your private scratch space for notes and large intermediate results. Oversized tool outputs are saved there automatically — re-read them with fs_read instead of re-running the tool.", needs: "files", paragraph: "files"),
        WorkingRule(id: "helpers", group: .while, sentence: "Delegation: for substantial self-contained subtasks, spawn_agent runs a subagent that works autonomously and returns one report. Its prompt must be complete and self-contained (it sees nothing of this conversation). Prefer several spawn_agent calls in one turn for independent subtasks. Never delegate trivial work.", needs: "helpers", paragraph: "helpers"),
        WorkingRule(id: "skip", group: .stop, sentence: "Discipline: do not call tools for things you already know.", paragraph: "discipline"),
        WorkingRule(id: "stop", group: .stop, sentence: "Stop as soon as you can answer well.", paragraph: "discipline"),
        WorkingRule(id: "fail", group: .stop, sentence: "If tools fail repeatedly, say what you tried and answer with what you have, stating what is unverified.", paragraph: "discipline"),
    ]

    /// The groups as "How it works" lays them out.
    static let columns: [[WorkingRule.Group]] = [[.before, .while], [.stop, .answer]]

    /// The knowledge and refine rules as one sentence, as agents saved before the switches
    /// carry them: both on, split when either changes.
    static let joinedKnowledge = "Knowledge: when the answer may depend on the user's own data, search the knowledge base with search_knowledge_base before answering, and refine the query and search again if the first results do not cover the question."

    private static var splitKnowledge: String { "\(all[1].sentence) \(all[2].sentence)" }

    static func rule(_ id: String) -> WorkingRule? { all.first { $0.id == id } }

    static func isRuleOn(_ prompt: String, _ id: String) -> Bool {
        if (id == "knowledge" || id == "refine") && prompt.contains(joinedKnowledge) { return true }
        guard let rule = rule(id) else { return false }
        return prompt.contains(rule.sentence)
    }

    static func rulesOn(_ prompt: String) -> [String] {
        all.filter { isRuleOn(prompt, $0.id) }.map(\.id)
    }

    private static func isSpace(_ c: Character) -> Bool { c.isWhitespace }

    private static func removeSentence(_ prompt: String, _ sentence: String) -> String {
        guard let range = prompt.range(of: sentence) else { return prompt }
        if range.upperBound < prompt.endIndex, prompt[range.upperBound] == " " {
            return String(prompt[..<range.lowerBound]) + String(prompt[prompt.index(after: range.upperBound)...])
        }
        var before = range.lowerBound
        while before > prompt.startIndex, isSpace(prompt[prompt.index(before: before)]) { before = prompt.index(before: before) }
        if before < range.lowerBound {
            return String(prompt[..<before]) + String(prompt[range.upperBound...])
        }
        var after = range.upperBound
        while after < prompt.endIndex, isSpace(prompt[after]) { after = prompt.index(after: after) }
        return String(prompt[..<range.lowerBound]) + String(prompt[after...])
    }

    private static func at(_ prompt: String, _ rule: WorkingRule) -> Range<String.Index>? {
        prompt.range(of: rule.sentence)
    }

    private static func addSentence(_ prompt: String, _ rule: WorkingRule) -> String {
        guard let index = all.firstIndex(of: rule) else { return prompt }
        let previous = all[..<index].reversed().first { at(prompt, $0) != nil }
        let next = all[(index + 1)...].first { at(prompt, $0) != nil }
        if let previous, previous.paragraph == rule.paragraph, let range = at(prompt, previous) {
            return String(prompt[..<range.upperBound]) + " " + rule.sentence + String(prompt[range.upperBound...])
        }
        if let next, next.paragraph == rule.paragraph, let range = at(prompt, next) {
            return String(prompt[..<range.lowerBound]) + rule.sentence + " " + String(prompt[range.lowerBound...])
        }
        var anchor: String.Index?
        if let previous, let range = at(prompt, previous) {
            anchor = range.upperBound
        } else if let range = prompt.range(of: opening) {
            anchor = range.upperBound
        }
        if let anchor {
            return String(prompt[..<anchor]) + "\n\n" + rule.sentence + String(prompt[anchor...])
        }
        if let next, let range = at(prompt, next) {
            return String(prompt[..<range.lowerBound]) + rule.sentence + "\n\n" + String(prompt[range.lowerBound...])
        }
        return prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? rule.sentence : "\(prompt)\n\n\(rule.sentence)"
    }

    /// The text with rule `id` on or off; unchanged when it already is.
    static func setRule(_ prompt: String, _ id: String, _ on: Bool) -> String {
        if isRuleOn(prompt, id) == on { return prompt }
        guard let rule = rule(id) else { return prompt }
        let text = prompt.contains(joinedKnowledge) ? prompt.replacingOccurrences(of: joinedKnowledge, with: splitKnowledge, options: [], range: prompt.range(of: joinedKnowledge)) : prompt
        return on ? addSentence(text, rule) : removeSentence(text, rule.sentence)
    }

    /// Every rule whose tool is on, on; the rest off.
    static func recommendedRules(_ prompt: String, toolOn: (String) -> Bool) -> String {
        all.reduce(prompt) { text, rule in setRule(text, rule.id, rule.needs.map(toolOn) ?? true) }
    }

    /// Turns off the rules that need `tool`, for when that tool goes off.
    static func dropRulesOf(_ prompt: String, tool: String) -> String {
        all.filter { $0.needs == tool }.reduce(prompt) { text, rule in setRule(text, rule.id, false) }
    }

    enum TextPart: Equatable {
        case text(String)
        case rule(ids: [String], text: String)
        case off(id: String, text: String)
    }

    /// The text as "View as text" shows it: the saved text in order, its rule sentences
    /// marked, and each rule that is off placed where it would go.
    static func ruleTextParts(_ prompt: String) -> [TextPart] {
        struct Found {
            let rule: WorkingRule
            let ids: [String]
            let text: String
            let start: String.Index
        }
        var found: [Found] = all.compactMap { rule in
            at(prompt, rule).map { Found(rule: rule, ids: [rule.id], text: rule.sentence, start: $0.lowerBound) }
        }
        if let joined = prompt.range(of: joinedKnowledge) {
            found.append(Found(rule: all[2], ids: ["knowledge", "refine"], text: joinedKnowledge, start: joined.lowerBound))
        }
        found.sort { $0.start < $1.start }
        var parts: [TextPart] = []
        func offBefore(_ rule: WorkingRule?) {
            let upTo = rule.flatMap { all.firstIndex(of: $0) } ?? all.count
            for r in all[..<upTo] where !isRuleOn(prompt, r.id) {
                if !parts.contains(where: { if case .off(let id, _) = $0 { return id == r.id }; return false }) {
                    parts.append(.off(id: r.id, text: r.sentence))
                }
            }
        }
        var cursor = prompt.startIndex
        for item in found {
            if item.start < cursor { continue }
            if item.start > cursor { parts.append(.text(String(prompt[cursor..<item.start]))) }
            offBefore(item.rule)
            parts.append(.rule(ids: item.ids, text: item.text))
            cursor = prompt.index(item.start, offsetBy: item.text.count)
        }
        if cursor < prompt.endIndex { parts.append(.text(String(prompt[cursor...]))) }
        offBefore(nil)
        return parts
    }
}
