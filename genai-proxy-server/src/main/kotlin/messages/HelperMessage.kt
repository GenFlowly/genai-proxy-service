package com.genflowly.messages

/** The helper library: helpers an account's agents may call, and the built-ins every account sees. */
enum class HelperMessage(override val english: String) : ServerMessage {
    HELPER_NOT_FOUND("Helper '{helperId}' not found."),
    HELPER_BUILT_IN_READ_ONLY("Built-in helpers can't be changed or deleted."),
    HELPER_IN_USE("This helper is used by {count} agent(s); remove it from them first."),
    HELPER_NAME_TAKEN("There is already a helper named '{name}'."),
    HELPER_INSTRUCTION_NOT_FOUND("Instruction {instructionId} not found."),
    HELPER_INSTRUCTION_VERSION_NOT_FOUND("Instruction {instructionId} v{version} not found."),
    HELPER_NAME_MISSING("A helper needs a name."),
    HELPER_NAME_TOO_LONG("A helper's name is at most {max} characters."),
    HELPER_NAME_INVALID("A helper's name uses only letters, digits, spaces, brackets, '-' and '_'."),
    HELPER_DESCRIPTION_MISSING("Say when to use the helper: the agent reads this to decide."),
    HELPER_TOOLS_NOT_ALLOWED("A helper can't use {tools}. Tools a helper can use: {allowed}."),
    HELPER_VENDOR_NEEDS_MODEL("A helper on its own vendor needs a model."),
    HELPER_MAX_ROUNDS_OUT_OF_RANGE("maxRounds must be between 1 and 100 (got {maxRounds})."),
    HELPER_MAX_TURN_TOKENS_OUT_OF_RANGE("maxTurnTokens must be between 1000 and 500000 (got {maxTurnTokens})."),
}
