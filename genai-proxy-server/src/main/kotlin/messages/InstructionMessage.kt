package com.genflowly.messages

enum class InstructionMessage(override val english: String) : ServerMessage {
    INSTRUCTION_DELETE_FORBIDDEN("You do not have permission to delete this instruction"),
    INSTRUCTION_LIST_FETCH_FAILED("Failed to fetch instructions"),
    INSTRUCTION_NOT_FOUND("Instruction not found"),
    INSTRUCTION_USAGE_READ_FAILED("Failed to read instruction usage"),
    INSTRUCTION_ID_OR_VERSION_INVALID("Missing or invalid instructionId/version"),
    INSTRUCTION_VERSION_NOT_FOUND("Instruction version not found"),
    INSTRUCTION_RECENT_FETCH_FAILED("Failed to fetch recent instructions"),
    INSTRUCTION_SEARCH_FAILED("Failed to search instructions"),
    INSTRUCTION_TEXT_BLANK("An instruction needs some text."),
    INSTRUCTION_EDIT_FORBIDDEN("Customer {customerId} does not own or have EDIT rights to instruction {instructionId}"),
}
