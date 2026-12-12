package com.genflowly.messages

/** The versioning system: drafts, commits, history and restore, for every versioned item. */
enum class VersionMessage(override val english: String) : ServerMessage {
    VERSION_TYPE_UNKNOWN("Unknown kind of item: '{type}'."),
    VERSION_ITEM_NOT_FOUND("That item doesn't exist, or you can't see it."),
    VERSION_NOT_FOUND("Version {version} doesn't exist."),
    VERSION_NOT_EDITABLE("You can only read this item, so you can't change it."),
    VERSION_DRAFT_INVALID("The draft can't be read: {problem}"),
    VERSION_NOTHING_TO_COMMIT("There's nothing to commit: you have no changes since v{version}."),
    VERSION_CHANGED_SINCE_DRAFT("v{current} was committed after your draft started from v{base}. Restore v{current} or discard your draft to continue."),
    VERSION_DRAFT_CHANGED("Your draft was saved somewhere else since you opened it. Reload to see it."),
    VERSION_MESSAGE_TOO_LONG("A commit message can be at most {max} characters."),
    VERSION_TOO_LARGE("This change touches {count} parts at once; at most {max} can change in one commit."),
}
