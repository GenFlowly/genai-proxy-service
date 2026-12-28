package com.genflowly.messages

/** Generating a reply, durable runs, AI usage and the AI config preferences. */
enum class GenerationMessage(override val english: String) : ServerMessage {
    GENERATION_NO_AI_VENDOR("At least one AI vendor must be provided"),
    GENERATION_TOO_MANY_MODELS("A message can be sent to at most {max} models."),
    GENERATION_FIELD_TOO_LONG("{field} can be at most {max} characters."),
    GENERATION_USAGE_NOT_FOUND("Message not found or usage not available"),
    GENERATION_RUN_NOT_ACTIVE("run is not active for this conversation"),
    GENERATION_RUN_NOT_FOUND("run not found"),
    GENERATION_RUN_ANSWER_FORBIDDEN("Only the owner or an editor can answer this"),
    /** A developer API key answering a run a Mac app or a test started: the answer may approve a Coding step on the user's Mac. */
    GENERATION_RUN_ANSWER_NEEDS_SESSION("This run can go on to run code on your Mac: answer it in the app, not with an API key."),
    GENERATION_ONE_EMBEDDING_MODEL("One embedding model is used for all data; send a single embeddingModel."),
    GENERATION_EMBEDDING_MODEL_UNSUPPORTED("Unsupported embedding model"),
    GENERATION_EMBEDDING_MODEL_LOCKED("The embedding model is locked and can't be changed."),
    GENERATION_AGENT_NOT_FOUND("Agent '{agentId}' not found."),
    GENERATION_SCHEMA_WITH_TOOLS(
        "responseSchema and tools are mutually exclusive — structured output reserves the vendor's tool channel"
    ),
    GENERATION_API_KEY_NOT_FOUND("API key not found for vendor: {vendor}"),
    GENERATION_TOO_MANY_ATTACHMENTS("At most {max} attachments are allowed per message"),
    GENERATION_TOO_MANY_PDFS("At most {max} PDFs are allowed per message"),
    GENERATION_ATTACHMENT_NOT_OWNED("Attachment {attachmentId} does not belong to the authenticated customer"),
    GENERATION_ATTACHMENT_TYPE_UNSUPPORTED(
        "Attachment {attachmentId} has an unsupported type (mediaType '{mediaType}'); only images and PDFs can be attached"
    ),
    GENERATION_ATTACHMENT_NOT_UPLOADED("Attachment {attachmentId} has not been uploaded"),
    GENERATION_ATTACHMENT_NOT_PDF("Attachment {attachmentId} is not stored as a PDF (content type '{contentType}')"),
    GENERATION_PDF_TOO_LARGE("PDF {attachmentId} exceeds the {maxMb} MB limit"),
    GENERATION_ATTACHMENT_TOO_LARGE("Attachment {attachmentId} exceeds the {maxMb} MB limit"),
    GENERATION_NATIVE_TOOLS_CLAUDE_ONLY(
        "Native tool types {types} are supported on Claude only — use function tools for other vendors"
    ),
    GENERATION_TOOL_RESULT_IMAGE_EMPTY("Tool result image must provide either data or s3Key"),
    GENERATION_TOOL_RESULT_IMAGE_NOT_OWNED("Tool result image s3Key does not belong to the authenticated customer"),
    GENERATION_TEST_RUN_NEEDS_AGENT("testRun needs an agentId."),
    GENERATION_TEST_RUN_IN_CONVERSATION("A test run can't continue a conversation."),
    GENERATION_CONTEXT_SUMMARIZE_AT_INVALID("Summarize at must be one of {choices} percent."),
    GENERATION_CONTEXT_TURNS_PER_SNAPSHOT_INVALID("Turns per snapshot must be between {min} and {max}."),
    GENERATION_CONTEXT_SNAPSHOT_SIZE_INVALID("Snapshot size must be one of {choices}."),
    GENERATION_CONTEXT_REBUILD_EVERY_INVALID("Rebuild every must be between {min} and {max} snapshots."),
    GENERATION_CONTEXT_SNAPSHOT_MODEL_NO_KEY("The snapshot model needs a {vendor} key. Add one, or pick a model from a vendor you have a key for."),
    /** More than one row of the Message table holds, with the instruction, tool results and files stored beside the text. */
    GENERATION_MESSAGE_TOO_LONG("This message is too long. Shorten it, or attach the text as a file."),
    GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL("This message is too long for {model} to read at once. Shorten it or attach less."),
}
