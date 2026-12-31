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
    /** The engine couldn't re-wrap the account's keys for a Mac (UA-634); the Mac pulls again later. */
    KEY_STORE_UNAVAILABLE("Keys can't be read right now. Try again shortly."),
    KEY_SEALED_INVALID("The key wasn't encrypted in a form we can store ({field}). Save it again."),
    KEY_SEALING_KEY_CHANGED("This key was encrypted with an older setup. Save it again."),
    KEY_SEALING_UNAVAILABLE("Keys can't be saved right now. Try again shortly."),
    KEY_PLAINTEXT_REFUSED("This version of the app can't save keys any more. Update the app, then save the key again."),
    /** A connector key names where it may be sent (UA-810). */
    KEY_ADDRESS_INVALID("A connector's key can only be saved for public https addresses, such as https://crm.example.com ({address})."),
    KEY_NAME_RESERVED("The key name '{name}' belongs to a built-in tool. Give the connector's key another name."),
    KEY_NAME_INVALID("The key's name has an invisible character in it that can't be used. Type the name again."),
    /** A key the Mac app sent without its addresses. It says nothing about the stored one. */
    KEY_TYPE_ON_WEBSITE("The Mac app couldn't save this connector's key in the cloud. Type the key again on the website, in Settings → Connectors."),
    /** The stored key isn't the one the sender knew (UA-890): it stays. */
    KEY_CHANGED_MEANWHILE("Another key for {name} was saved in the cloud in the meantime, so this one wasn't saved there. To use it everywhere, type it again."),
    /** The same for a removal. */
    KEY_CHANGED_NOT_REMOVED("Another key for {name} was saved in the cloud in the meantime, so nothing was removed. To remove that key, try again."),
    KEY_VECTOR_DB_ENDPOINT_REFUSED("The vector database endpoint must be https on a public host name, port 443 or 19530 ({reason})."),
    KEY_DEVELOPER_NAME_LENGTH_INVALID("Key name must be between 1 and 100 characters"),
    KEY_DEVELOPER_NOT_FOUND("API key not found"),
    /** A developer API key past its expiresAt: 401, the caller makes a new key. */
    KEY_DEVELOPER_EXPIRED("This API key has expired. Create a new one in Settings → Developer."),
    KEY_REJECTED("The provider rejected this key. Check the key and your account with the provider, then try again."),
    KEY_VALIDATION_UNAVAILABLE("The key couldn't be checked with the provider right now. Try again shortly."),
}
