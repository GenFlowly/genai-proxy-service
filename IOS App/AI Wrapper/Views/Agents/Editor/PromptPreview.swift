import Foundation

/// "See what's sent": what an LLM step sends its model, assembled the way the runtime does
/// (AgentStepsWidget/promptPreview.ts).
nonisolated enum PromptPreview {
    /// The runtime's system message for a step with no instructions.
    static let defaultSystemPrompt = "You are a helpful assistant."
    /// "Prompt" when a step sets none.
    static let defaultInputTemplate = "{original_query}"

    enum Source: Equatable { case persona, saved, own, `default` }

    enum Part: Equatable {
        case text(String)
        case value(String)
    }

    struct Preview: Equatable {
        let source: Source
        let system: String
        let history: Bool
        let message: [Part]
    }

    /// Whether a step includes the earlier chat: on unless the config says false.
    static func includesHistory(_ config: JSObject) -> Bool {
        config["include_conversation_history"]?.boolean != false
    }

    static func today() -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: Date())
    }

    static func preview(config: JSObject, answering: Bool, instructions: [InstructionOption], known: [ReadableKey], sample: String, today: String) -> Preview {
        let instructionId = config.string("instruction_id") ?? ""
        let own = config.string("system_prompt") ?? ""
        let source: Source
        let system: String
        if answering && instructionId.isEmpty && own.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            source = .persona
            system = ""
        } else if !instructionId.isEmpty {
            let saved = instructions.first { $0.id == instructionId }
            let pinned: Int? = { if case .number? = config["instruction_version"] { return config.number("instruction_version").map { Int($0) } }; return nil }()
            source = .saved
            system = saved?.text(pinned: pinned) ?? saved?.name ?? instructionId
        } else if !own.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            source = .own
            system = own
        } else {
            source = .default
            system = defaultSystemPrompt
        }
        let template = (config.string("input_template") ?? "").isEmpty ? defaultInputTemplate : config.string("input_template")!
        let message: [Part] = StepVariables.parseTemplate(template).map { part in
            switch part {
            case .text(let text): return .text(text)
            case .variable(let key):
                if key == "original_query" || key == "query" { return .text(sample) }
                if key == "current_date" { return .text(today) }
                return .value(StepVariables.variableLabel(key, known))
            }
        }
        return Preview(source: source, system: system, history: includesHistory(config), message: message)
    }
}
