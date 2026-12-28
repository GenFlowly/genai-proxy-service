package com.genflowly.messages

/** The customer tools settings page: saving, testing and validating a tool definition. */
enum class ToolMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    TOOL_DRY_RUN_RUNNER_FAILED("The tool runner could not complete the test call ({status})."),
    TOOL_DRY_RUN_RUNNER_UNREACHABLE("The tool runner is unreachable right now. Please try again."),
    TOOL_NOT_FOUND("Tool '{name}' not found."),
    TOOL_NAME_MISMATCH("The tool definition names '{definitionName}' but the path names '{pathName}'. They must match."),
    TOOL_DRY_RUN_NOT_FOUND("Tool '{name}' not found. Save it first, or send the definition in the dry-run body."),
    TOOL_MCP_REQUEST_NOT_JSON("request is not valid JSON"),
    TOOL_MCP_REQUEST_NOT_JSON_OBJECT("request must be a JSON object."),
    TOOL_MCP_REQUEST_UNKNOWN_FIELDS(
        "An MCP tool's request may only contain url, headers and timeoutSeconds. Unexpected: {fields}."
    ),
    TOOL_MCP_URL_MISSING("An MCP tool needs the server's url."),
    TOOL_MCP_URL_NOT_HTTPS(
        "The MCP server url must start with https:// — a plaintext connection would expose the credential it carries."
    ),
    TOOL_MCP_URL_HAS_PLACEHOLDER(
        "The MCP server url cannot contain a placeholder. The server is fixed when the tool is connected, " +
            "so no value supplied at call time can redirect it."
    ),
    TOOL_MCP_HEADER_PLACEHOLDER_INVALID(
        "Header '{header}' contains '{placeholder}', which is not a valid placeholder. Use {credentialExample}.",
        mapOf("credentialExample" to "{{credential.some_key}}"),
    ),
    TOOL_MCP_HEADER_ARGS_PLACEHOLDER(
        "Header '{header}' uses '{placeholder}'. An MCP server's headers are sent when the connection opens, " +
            "before any arguments exist, so only {credentialPattern} may appear there.",
        mapOf("credentialPattern" to "{{credential.*}}"),
    ),
    TOOL_HEADER_PLAIN_TEXT_SECRET(
        "Header '{header}' holds a key in plain text, so it would be stored with the tool as it is. Save the key once " +
            "under a credential name, then write the header as \"Bearer {credentialExample}\": the key is kept encrypted " +
            "and filled in only when the call is made.",
        mapOf("credentialExample" to "{{credential.some_key}}"),
    ),
    TOOL_MCP_TOOL_LIST_MISSING(
        "This MCP server has no approved tool list yet. Connect it and approve the tools it offers before saving, " +
            "so the agent binds a list you have seen."
    ),
    TOOL_MCP_TOOL_LIST_NOT_JSON("The MCP tool list is not valid JSON."),
    TOOL_MCP_TOOL_LIST_NOT_ARRAY("The MCP tool list must be a JSON array."),
    TOOL_MCP_TOOL_LIST_EMPTY("The MCP tool list is empty, so this server would contribute nothing."),
    TOOL_MCP_TOOL_LIST_ENTRY_NOT_OBJECT("Entry {index} in the MCP tool list is not an object."),
    TOOL_MCP_TOOL_LIST_ENTRY_NO_NAME("Entry {index} in the MCP tool list has no name."),
    TOOL_NAME_INVALID(
        "Tool name '{name}' is not valid. Use 3 to 64 characters: start with a lowercase letter, " +
            "then lowercase letters, digits or underscores (for example: create_linear_issue)."
    ),
    TOOL_NAME_RESERVED(
        "Tool name '{name}' is reserved by a built-in tool. Built-in names are: {builtInNames}. " +
            "Please choose a different name."
    ),
    TOOL_DESCRIPTION_TOO_SHORT(
        "Tool description is too short ({length} characters). The model only sees this description, " +
            "so it must be at least {min} characters explaining when to use the tool."
    ),
    TOOL_DESCRIPTION_TOO_LONG("Tool description is too long ({length} characters). The maximum is {max} characters."),
    TOOL_PROVIDER_UNSUPPORTED("Tool provider '{provider}' is not supported. Supported providers: {allowed}."),
    TOOL_STATUS_INVALID("Tool status '{status}' is not valid. Use one of: {allowed}."),
    TOOL_ORIGIN_INVALID("Tool origin '{origin}' is not valid. Use one of: {allowed}."),
    TOOL_NOT_DRY_RUN(
        "This tool cannot be activated yet: run a test call first. A tool may only leave draft " +
            "once it has completed at least one successful dry run."
    ),
    TOOL_PARAMETERS_NOT_JSON("Tool parameters is not valid JSON"),
    TOOL_PARAMETERS_NOT_JSON_OBJECT("Tool parameters must be a JSON object."),
    TOOL_PARAMETERS_UNKNOWN_FIELDS(
        "Tool parameters contain unsupported field(s): {fields}. " +
            "Only 'type', 'properties' and 'required' are allowed at the top level."
    ),
    TOOL_PARAMETERS_TYPE_MISSING("Tool parameters must have \"type\": \"object\" at the top level."),
    TOOL_PARAMETERS_TYPE_WRONG("Tool parameters must have \"type\": \"object\" at the top level, not \"{type}\"."),
    TOOL_PARAMETERS_ADDITIONAL_PROPERTIES(
        "Tool parameters may not use an 'additionalProperties' schema object. " +
            "Every argument the model may send must be declared in 'properties'."
    ),
    TOOL_PARAMETERS_PROPERTIES_MISSING(
        "Tool parameters must contain a 'properties' object listing the arguments the model may send " +
            "(use an empty object {} for a tool that takes no arguments)."
    ),
    TOOL_PARAMETERS_TOO_MANY(
        "Tool parameters declare {count} properties; the maximum is {max}. " +
            "Consider splitting this into more than one tool."
    ),
    TOOL_PARAMETERS_REQUIRED_NOT_ARRAY("Tool parameters 'required' must be an array of property names."),
    TOOL_PARAMETERS_REQUIRED_ENTRY_NOT_STRING("Tool parameters 'required' entry #{index} must be a property name string."),
    TOOL_PARAMETERS_REQUIRED_UNDECLARED(
        "Tool parameters mark '{name}' as required, but no such property is declared. " +
            "Declared properties: {declared}."
    ),
    TOOL_PARAMETERS_REQUIRED_NONE_DECLARED(
        "Tool parameters mark '{name}' as required, but no such property is declared. " +
            "Declared properties: (none)."
    ),
    TOOL_PARAMETER_NAME_INVALID(
        "Parameter name '{name}' is not valid. Use letters, digits and underscores, " +
            "starting with a letter or underscore."
    ),
    TOOL_PARAMETER_NOT_OBJECT(
        "Parameter '{name}' must be described by an object such as {\"type\": \"string\", \"description\": \"...\"}."
    ),
    TOOL_PARAMETER_UNKNOWN_FIELDS(
        "Parameter '{name}' uses unsupported field(s): {fields}. Only 'type', 'description' and 'enum' " +
            "are allowed — nested objects, arrays and \$ref are not supported."
    ),
    TOOL_PARAMETER_TYPE_MISSING("Parameter '{name}' is missing a 'type'. Use one of: {allowed}."),
    TOOL_PARAMETER_TYPE_UNSUPPORTED("Parameter '{name}' has unsupported type '{type}'. Use one of: {allowed}."),
    TOOL_PARAMETER_DESCRIPTION_NOT_TEXT("Parameter '{name}' has a non-text 'description'."),
    TOOL_PARAMETER_ENUM_INVALID("Parameter '{name}' has an 'enum' that is not a non-empty array of allowed values."),
    TOOL_PARAMETER_ENUM_NOT_SCALAR(
        "Parameter '{name}' has an 'enum' containing a non-scalar value. " +
            "Enum values must be plain strings, numbers or booleans."
    ),
    TOOL_REQUEST_NOT_JSON("Tool request is not valid JSON"),
    TOOL_REQUEST_NOT_JSON_OBJECT("Tool request must be a JSON object."),
    TOOL_REQUEST_UNKNOWN_FIELDS(
        "Tool request contains unsupported field(s): {fields}. Allowed fields: method, url, headers, query, body, bodyType."
    ),
    TOOL_REQUEST_METHOD_MISSING("Tool request is missing a 'method'."),
    TOOL_METHOD_NOT_ALLOWED("HTTP method '{method}' is not allowed. Use one of: {allowed}."),
    TOOL_REQUEST_URL_MISSING("Tool request is missing a 'url'."),
    TOOL_REQUEST_BODY_NOT_OBJECT(
        "Tool request 'body' must be an object of field names to values, or null for no body."
    ),
    TOOL_REQUEST_BODY_TYPE_INVALID("Tool request 'bodyType' must be one of: {allowed}."),
    TOOL_URL_NOT_ABSOLUTE("Tool request url '{url}' is not an absolute URL. It must start with https://"),
    TOOL_URL_NOT_HTTPS("Tool request url '{url}' must use https. Plain http is not allowed for customer tools."),
    TOOL_URL_HOST_PLACEHOLDER(
        "Tool request url has a placeholder in its scheme or host ('{authority}'). " +
            "The host is fixed when the tool is defined — only the path, query values, header " +
            "values and body values may be templated."
    ),
    TOOL_URL_NO_HOST("Tool request url '{url}' has no host."),
    TOOL_URL_HOST_REFUSED(
        "Tool request url '{url}' must name a public host ({reason}). IP addresses, local names and hosts " +
            "inside a private network aren't allowed."
    ),
    TOOL_MCP_URL_HOST_REFUSED(
        "The MCP server url must name a public host ({reason}). IP addresses, local names and hosts inside a " +
            "private network aren't allowed."
    ),
    TOOL_HEADER_ARGS_PLACEHOLDER(
        "Header '{header}' uses '{placeholder}'. Header values may hold only {credentialPattern}: a value the model " +
            "chooses can't go into a header.",
        mapOf("credentialPattern" to "{{credential.*}}"),
    ),
    TOOL_HEADER_NAME_NOT_ALLOWED("Header '{header}' can't be set by a tool: the connection or the platform sets it."),
    TOOL_KEY_PLACE_NOT_ALLOWED(
        "{placeholder} stands where a key can't go. Put it in a header, or in a query parameter named for a key, such as api_key."
    ),
    TOOL_HEADER_INVALID("Header '{header}' has a name or value that can't be sent (for example a line break)."),
    TOOL_PLACEHOLDER_INVALID(
        "Placeholder '{placeholder}' is not valid. Placeholders are spelled " +
            "{argsExample} or {credentialExample}.",
        mapOf("credentialExample" to "{{credential.some_key}}", "argsExample" to "{{args.some_parameter}}"),
    ),
    TOOL_PLACEHOLDER_UNDECLARED(
        "Placeholder '{placeholder}' refers to a parameter that is not declared. Declared parameters: {declared}."
    ),
    TOOL_PLACEHOLDER_NONE_DECLARED(
        "Placeholder '{placeholder}' refers to a parameter that is not declared. Declared parameters: (none)."
    ),
    TOOL_RESPONSE_TRANSFORM_NOT_JSON("Tool response transform is not valid JSON"),
    TOOL_RESPONSE_TRANSFORM_NOT_JSON_OBJECT("Tool response transform must be a JSON object."),
    TOOL_RESPONSE_TRANSFORM_UNKNOWN_FIELDS(
        "Tool response transform contains unsupported field(s): {fields}. Allowed fields: mode, path, maxChars."
    ),
    TOOL_RESPONSE_TRANSFORM_MODE_MISSING("Tool response transform is missing a 'mode'."),
    TOOL_RESPONSE_TRANSFORM_MODE_INVALID("Tool response transform mode '{mode}' is not valid. Use one of: {allowed}."),
    TOOL_RESPONSE_TRANSFORM_PATH_MISSING(
        "Tool response transform mode 'json_path' needs a dotted 'path', " +
            "for example data.issueCreate.issue.identifier."
    ),
    TOOL_RESPONSE_TRANSFORM_MAX_CHARS_NOT_INTEGER("Tool response transform 'maxChars' must be a whole number."),
    TOOL_RESPONSE_TRANSFORM_MAX_CHARS_OUT_OF_RANGE(
        "Tool response transform 'maxChars' is {value}; it must be between 1 and {max}."
    ),
    TOOL_REQUEST_FIELD_NOT_OBJECT("Tool request '{field}' must be an object mapping names to text values."),
    TOOL_REQUEST_FIELD_VALUE_NOT_TEXT(
        "Tool request '{field}.{key}' must be a text value — templates such as \"{argsLimitExample}\" are strings.",
        mapOf("argsLimitExample" to "{{args.limit}}"),
    ),
}
