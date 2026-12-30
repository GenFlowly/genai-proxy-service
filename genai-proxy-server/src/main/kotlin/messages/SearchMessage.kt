package com.genflowly.messages

enum class SearchMessage(override val english: String) : ServerMessage {
    SEARCH_INDEXED_CHATS_DELETE_FAILED("Failed to delete indexed chats"),
    SEARCH_USAGE_DATE_INVALID("from/to must be YYYY-MM-DD"),
    SEARCH_KEYWORD_ONLY("Results by keyword. Add an embedding key for meaning-based search."),
    /** Asked to embed older items again, and there is nothing to: they are on the account's model, or it can't embed. */
    SEARCH_OLDER_ITEMS_UP_TO_DATE("Your older items don't need to be processed again."),
    SEARCH_OLDER_ITEMS_FAILED("Your older items couldn't be sent. Try again."),
}
