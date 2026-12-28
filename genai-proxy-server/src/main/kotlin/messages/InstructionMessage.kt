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
    INSTRUCTION_SHARE_FORBIDDEN("Only the instruction's creator and people it's shared with to edit can change who it's shared with."),
    INSTRUCTION_HAS_PARTS("This instruction has parts, so it can only be saved with its blocks. Update the app to change it."),
    INSTRUCTION_NEW_PART_EMPTY("A new part needs a name and some text before you commit."),
    INSTRUCTION_PART_DUPLICATE("An instruction can hold each part only once."),
    /** Past what the server lists at once ([com.genflowly.config.ConversationLimits.readHeapBytes]). */
    INSTRUCTIONS_TOO_LARGE("Your instructions, with the ones shared with you, are too large to list together. Search for the one you need, or delete ones you no longer use."),
}
