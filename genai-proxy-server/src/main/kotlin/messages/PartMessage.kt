package com.genflowly.messages

/** Parts: named, versioned pieces of prompt text placed in instructions. */
enum class PartMessage(override val english: String) : ServerMessage {
    PART_NOT_FOUND("The part \"{name}\" doesn't exist any more, or you can't see it."),
    PART_VERSION_NOT_FOUND("The part \"{name}\" has no version {version}."),
    PART_IN_USE("Instructions still use this part, so it can't be deleted: {names}."),
    PART_DELETE_BUSY("An instruction that uses this part is being changed right now, so the part wasn't deleted. Try again shortly."),
    PART_DELETE_FORBIDDEN("Only the person who made a part can delete it."),
    PART_SHARE_FORBIDDEN("Only the part's creator and people it's shared with to edit can share it."),
    PART_NAME_BLANK("A part needs a name."),
    PART_NAME_TOO_LONG("A part's name can be at most {max} characters."),
    PART_TEXT_BLANK("A part needs some text."),
    PART_TEXT_TOO_LONG("A part's text can be at most {max} characters."),
    /** Past what the server lists at once ([com.genflowly.config.ConversationLimits.readHeapBytes]). */
    PARTS_TOO_LARGE("You have too many parts to list together. Delete ones you no longer use."),
    PART_SCOPE_UNKNOWN("Unknown list of parts: '{scope}'. Use mine, shared, library or all."),
}
