package com.genflowly.messages

/** Coding preferences: what a coding agent may do in a chat, a project, or an agent's Try it runs. */
enum class CodingMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    CODING_PREFERENCE_NOT_FOUND("No coding preference is saved for this {scope}."),
    CODING_PREFERENCE_SCOPE_INVALID("'{scope}' isn't a chat, a project or an agent."),
    CODING_PREFERENCE_LEVEL_INVALID("'{level}' isn't a permission level. Use read, edit or edit_and_run."),
}
