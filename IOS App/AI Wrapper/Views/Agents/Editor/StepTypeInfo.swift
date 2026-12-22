import SwiftUI

/// A config key a step type edits with its own field (GraphEditorWidget/types.ts NodeConfigField).
nonisolated struct StepConfigField: Equatable {
    enum Kind: Equatable { case number, text }
    let key: String
    let labelKey: String
    var hintKey: String?
    var kind: Kind = .number
    var placeholder: String = ""
    var min: Double?
    var max: Double?
    /// Whole numbers only.
    var integer = true

    var label: String { L(labelKey) }
    var hint: String? { hintKey.map { L($0) } }
}

/// What each step type is, as the editor labels and colors it (GraphEditorWidget/nodeTypeInfo.ts).
nonisolated enum StepTypeInfo {
    static let llmTypes = ["GENERATION", "QUERY_ANALYZER", "QUERY_REWRITER", "RESULT_RANKER", "RESPONSE_GENERATOR"]

    /// What the step runs as; nil for a type the editor doesn't know.
    static func kind(_ nodeType: String) -> String? {
        if llmTypes.contains(nodeType) { return "llm" }
        switch nodeType {
        case "MEMORY": return "memory"
        case toolExecutorNodeType: return "tools"
        case "HUMAN_INPUT": return "human_input"
        case approvalNodeType: return "approval"
        case Agent.codingAgentNodeType: return "coding"
        case "PARALLEL", "FOR_EACH", "LOOP": return "flow"
        case RouteModel.nodeType: return "route"
        default: return nil
        }
    }

    static func isKnown(_ nodeType: String) -> Bool { kind(nodeType) != nil }

    /// Runs only in the Mac app: read-only anywhere else.
    static func desktopOnly(_ nodeType: String) -> Bool { nodeType == Agent.codingAgentNodeType }

    static func label(_ nodeType: String) -> String {
        switch kind(nodeType) {
        case "llm": return L("agentEditor.type.llm")
        case "memory": return L("agentEditor.type.memory")
        case "tools": return L("agentEditor.type.tools")
        case "human_input": return L("agentEditor.type.humanInput")
        case "approval": return L("agentEditor.type.approval")
        case "coding": return L("agentEditor.type.coding")
        case "route": return L("agentEditor.type.route")
        case "flow":
            switch nodeType {
            case "PARALLEL": return L("agentEditor.type.parallel")
            case "FOR_EACH": return L("agentEditor.type.forEach")
            default: return L("agentEditor.type.loop")
            }
        default: return nodeType
        }
    }

    static func color(_ nodeType: String) -> Color {
        switch kind(nodeType) {
        case "llm": return AppTheme.accentViolet
        case "memory": return AppTheme.accentAmber
        case "tools": return AppTheme.danger
        case "human_input", "approval": return AppTheme.accentTeal
        case "coding": return AppTheme.accentFuchsia
        case "route": return AppTheme.accentGreen
        case "flow": return nodeType == "FOR_EACH" ? AppTheme.primary : AppTheme.accentGreen
        default: return AppTheme.danger
        }
    }

    /// The color of a variable tag: the run's own values are green.
    static func tagColor(_ sourceType: String) -> Color {
        sourceType == StepVariables.builtinSource ? AppTheme.success : color(sourceType)
    }

    static func defaultConfig(_ nodeType: String) -> String {
        switch nodeType {
        case "GENERATION": return #"{"input_template":"{original_query}","response_format":"text"}"#
        case approvalNodeType: return #"{"question":"Approve this?","max_rounds":3}"#
        default: return "{}"
        }
    }

    /// The config keys a type's settings edit with their own fields.
    static func configFields(_ nodeType: String) -> [StepConfigField] {
        switch nodeType {
        case "GENERATION":
            return [StepConfigField(key: "max_tokens", labelKey: "agentEditor.field.maxTokens", hintKey: "agentEditor.field.maxTokensHint", placeholder: "4096", min: 16, max: 200_000)]
        case "MEMORY":
            return [
                StepConfigField(key: "max_memories", labelKey: "agentEditor.field.maxMemories", hintKey: "agentEditor.field.maxMemoriesHint", placeholder: "20", min: 1, max: 100),
                StepConfigField(key: "recall_top_k", labelKey: "agentEditor.field.recallTopK", hintKey: "agentEditor.field.recallTopKHint", placeholder: "4", min: 0, max: 20),
                StepConfigField(key: "recall_min_score", labelKey: "agentEditor.field.recallMinScore", hintKey: "agentEditor.field.recallMinScoreHint", placeholder: "0.5", min: 0, max: 1, integer: false),
                StepConfigField(key: "recall_recency_weight", labelKey: "agentEditor.field.recencyWeight", hintKey: "agentEditor.field.recencyWeightHint", placeholder: "0.2", min: 0, max: 5, integer: false),
                StepConfigField(key: "recall_half_life_days", labelKey: "agentEditor.field.halfLife", hintKey: "agentEditor.field.halfLifeHint", placeholder: "30", min: 0.1, max: 3650, integer: false),
            ]
        default:
            return []
        }
    }
}
