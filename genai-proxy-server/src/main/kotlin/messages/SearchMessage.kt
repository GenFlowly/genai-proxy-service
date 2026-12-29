package com.genflowly.messages

enum class SearchMessage(override val english: String) : ServerMessage {
    SEARCH_INDEXED_CHATS_DELETE_FAILED("Failed to delete indexed chats"),
    SEARCH_USAGE_DATE_INVALID("from/to must be YYYY-MM-DD"),
    SEARCH_KEYWORD_ONLY("Results by keyword. Add an embedding key for meaning-based search."),
}
