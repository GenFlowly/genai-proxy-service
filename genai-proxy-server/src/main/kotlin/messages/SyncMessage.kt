package com.genflowly.messages

/** The Mac app syncing its offline Build space with the account (BuildSyncActivity). */
enum class SyncMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    SYNC_BAD_ID("'{id}' in {table} isn't an id the Mac app makes (a UUID)."),
    SYNC_TOO_LARGE("A sync push can carry at most {maxRows} rows per table and {maxBytes} MB in all."),
    SYNC_CURSOR_INVALID("The sync cursor isn't one of this account's. Start the pull again."),
    SYNC_BAD_ROW("A {table} row is missing {field} or carries it in a shape the server doesn't read."),
    SYNC_UNKNOWN_PARENT("Message '{id}' names a parent the server doesn't have yet. Pull first, then push it again."),
    SYNC_UNKNOWN_CONVERSATION("Message '{id}' belongs to a conversation the server doesn't have."),
    SYNC_CONVERSATION_FULL("Message '{id}' stays on this Mac: its conversation has reached its maximum length."),
    SYNC_ROW_TOO_LARGE("'{id}' in {table} stays on this Mac: it is larger than the cloud can store."),
    SYNC_UNKNOWN_AGENT("Conversation '{id}' names an agent the server doesn't know."),
    SYNC_AGENT_INVALID("Agent '{id}' can't be imported: {detail}"),
    SYNC_UNKNOWN_PART("Instruction '{id}' places a part the server doesn't have ('{partId}'). Pull, then push it again."),
    SYNC_FORBIDDEN("'{id}' in {table} isn't yours to change or delete."),
    SYNC_TOOL_NAME_TAKEN("Connector '{id}' has a tool named '{name}', and another tool of yours already has that name."),
    SYNC_KIND_INVALID("Unknown sync kind {kind}. Use memoryOps or usage."),
    /** The Mac's vectors (UA-637): made on another model than the account's, or too many in one push. */
    SYNC_EMBEDDING_MODEL_MISMATCH("These vectors were made with {model}, but the account embeds with {expected}. The Mac re-embeds and pushes again."),
    SYNC_VECTORS_TOO_MANY("A vectors push can carry at most {maxRows} rows."),
    /** The engine's refusals of a vectors push or delete, relayed by code (VectorSyncActivity). */
    VECTORS_TOO_MANY_ROWS("A vectors push or delete can carry at most {max} rows."),
    VECTORS_COLLECTION_STALE("Your search index was made with another version of the embedding model, so new items can't be added to it."),
    VECTOR_DB_NOT_CONFIGURED("Connect a vector database in Settings first."),
    EMBEDDING_KEY_MISSING("Add an embedding key in Settings first."),
}
