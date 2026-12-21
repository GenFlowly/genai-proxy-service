package com.genflowly.messages

enum class KeyMessage(override val english: String) : ServerMessage {
    KEY_DELETE_ALL_FAILED("Failed to delete keys"),
    KEY_VENDOR_UNKNOWN("Unknown AI vendor: {vendor}"),
    KEY_MODEL_BLANK("Model must not be blank"),
    KEY_PRIORITY_INVALID("Priority must be >= 1"),
    KEY_THINKING_LEVEL_INVALID("thinkingLevel must be one of none|low|medium|high"),
    KEY_VENDOR_KEY_MISSING("No API key stored for vendor {vendor}"),
    KEY_EMBEDDING_VENDOR_UNKNOWN("Unknown vendor"),
    KEY_EMBEDDING_KEY_NOT_DELETABLE("Only the {vendor} token can be deleted"),
    KEY_EMBEDDING_MODEL_UNKNOWN("Unknown embedding model '{model}'"),
    KEY_EMBEDDING_KEY_MISSING("No {vendor} embedding key is configured — add the key before selecting a {vendor} model"),
    KEY_EMBEDDING_KEY_CANNOT_EMBED("Your {vendor} key cannot run embeddings — update the key's permissions or save a different key"),
    KEY_EMBEDDING_MODEL_UNSUPPORTED("Embedding model '{model}' is not supported by your {vendor} key. Supported: {supported}"),
    KEY_TOOL_CREDENTIALS_EMPTY("Provide credentials and/or settings"),
    KEY_TOOL_SETTING_OUT_OF_RANGE("{setting} must be an integer between 1 and 20"),
    KEY_DEVELOPER_NAME_LENGTH_INVALID("Key name must be between 1 and 100 characters"),
    KEY_DEVELOPER_NOT_FOUND("API key not found"),
    KEY_REJECTED("The provider rejected this key. Check the key and your account with the provider, then try again."),
    KEY_VALIDATION_UNAVAILABLE("The key couldn't be checked with the provider right now. Try again shortly."),
}
