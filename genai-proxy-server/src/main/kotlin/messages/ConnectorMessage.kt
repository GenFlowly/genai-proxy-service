package com.genflowly.messages

/** Connecting an API spec or an MCP server, and disconnecting it. */
enum class ConnectorMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    CONNECTOR_SPEC_URL_MISSING("Paste the API's OpenAPI document url to see what it offers."),
    CONNECTOR_IMPORT_SPEC_URL_MISSING("The import is missing the spec url the operations came from."),
    CONNECTOR_IMPORT_NOTHING_SELECTED("No operations were selected, so there is nothing to import."),
    CONNECTOR_IMPORT_TOO_MANY_OPERATIONS(
        "You selected {count} operations; at most {max} can be imported at once. Every tool's description " +
            "is placed in the model's context, so a long list costs the agent more than it gives it."
    ),
    CONNECTOR_IMPORT_DUPLICATE_NAMES(
        "Nothing was imported: these tool names appear more than once in the selection — {names}. " +
            "Each tool needs its own name."
    ),
    CONNECTOR_IMPORT_OPERATION_INVALID(
        "Nothing was imported: {failed} of {total} selected operation could not be turned into a tool. {failures}"
    ),
    CONNECTOR_IMPORT_OPERATIONS_INVALID(
        "Nothing was imported: {failed} of {total} selected operations could not be turned into a tool. {failures}"
    ),
    CONNECTOR_MCP_URL_MISSING("Paste the MCP server's url to see the tools it offers."),
    CONNECTOR_MCP_CONNECT_URL_MISSING("Paste the MCP server's url before connecting it."),
    CONNECTOR_MCP_NO_TOOLS_APPROVED(
        "Approve at least one of the server's tools before connecting it — a server with an empty " +
            "list would give the agent nothing."
    ),
    CONNECTOR_NAME_TAKEN("Too many connectors are already named like '{name}'. Give this one a different name."),
    CONNECTOR_SERVICE_FAILED("The connector service could not read that url ({status})."),
    CONNECTOR_SERVICE_UNREACHABLE("The connector service is unreachable right now. Please try again."),
    CONNECTOR_NOT_FOUND("Connector '{id}' not found. It may already have been disconnected."),
    CONNECTOR_HEADER_PLAIN_TEXT_KEY(
        "Header '{header}' would send a key in plain text. Save the key once under a credential name, " +
            "then write the header as \"Bearer {credentialExample}\" so the value never travels with this request.",
        mapOf("credentialExample" to "{{credential.some_key}}"),
    ),
}
