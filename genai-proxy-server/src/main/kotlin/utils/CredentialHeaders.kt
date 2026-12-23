package com.genflowly.utils

/**
 * Request headers in custom tools and connectors never spell a key out. A
 * key is stored once, encrypted, under a credential name and a header names
 * it as `{{credential.<name>}}`; the value is filled in only when the call
 * is made. So a tool or connector record never holds a key in plain text
 * (UA-512).
 */
object CredentialHeaders {
    /** Headers whose value is a credential often enough to insist on a placeholder. */
    val NAMES = setOf(
        "authorization", "proxy-authorization", "cookie",
        "x-api-key", "api-key", "apikey", "x-auth-token", "x-access-token",
    )
    const val PLACEHOLDER_PREFIX = "{{credential."

    /** What a refusal suggests writing instead. */
    const val PLACEHOLDER_EXAMPLE = "{{credential.some_key}}"

    private val PLACEHOLDER = Regex("\\{\\{[^}]*}}")

    /**
     * Whether header [name]'s [value] spells a credential out: a credential
     * header that names no `{{credential.…}}`, or any header whose text,
     * placeholders aside, holds a key-shaped token ([SecretRedaction.redactLog],
     * which leaves ids such as uuids and hashes alone).
     */
    fun holdsPlainSecret(name: String, value: String): Boolean {
        if (name.trim().lowercase() in NAMES && !value.contains(PLACEHOLDER_PREFIX)) return true
        return holdsPlainSecret(value)
    }

    /**
     * Whether [text], placeholders aside, holds a key-shaped token: the rule a header of any
     * name is held to, also used for a local MCP server's arguments (UA-571).
     */
    fun holdsPlainSecret(text: String): Boolean = SecretRedaction.redactLog(PLACEHOLDER.replace(text, "")) != null
}
