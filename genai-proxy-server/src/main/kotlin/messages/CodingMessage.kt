package com.genflowly.messages

/**
 * Coding preferences (what a coding agent may do in a chat, a project, or an agent's Try it runs)
 * and the Coding agent step's validation. What happens while the step runs is the retrieval
 * server's (graph/messages.py).
 */
enum class CodingMessage(
    override val english: String,
    override val literals: Map<String, String> = emptyMap(),
) : ServerMessage {
    CODING_PREFERENCE_NOT_FOUND("No coding preference is saved for this {scope}."),
    CODING_JOB_NOT_FOUND("There's no coding job '{jobId}' in your account."),
    CODING_PREFERENCE_SCOPE_INVALID("'{scope}' isn't a chat, a project or an agent."),
    CODING_PREFERENCE_LEVEL_INVALID("'{level}' isn't a permission level. Use read, edit or edit_and_run."),
    CODING_MCP_SERVER_KIND_INVALID("'{kind}' isn't a kind of MCP server. Use connector or local."),
    CODING_MCP_SERVER_NOT_FOUND("There's no MCP server '{id}' in your account."),
    LOCAL_MCP_SERVER_NOT_FOUND("There's no local MCP server '{id}' in your account."),
    LOCAL_MCP_SERVER_NAME_TAKEN("You already have a local MCP server named '{name}'."),
    LOCAL_MCP_SERVER_NAME_INVALID("A local MCP server's name is 1 to 64 characters."),
    LOCAL_MCP_SERVER_COMMAND_INVALID("A local MCP server needs the command that starts it, up to 1,000 characters."),
    LOCAL_MCP_SERVER_ARGS_INVALID("A local MCP server takes up to 64 arguments, each up to 1,000 characters."),
    LOCAL_MCP_SERVER_ARG_SECRET("That argument looks like a key. Add a secret name for it instead."),
    LOCAL_MCP_SERVER_SECRET_NAME_INVALID("A secret is listed by its name, like GITHUB_TOKEN: capital letters, digits and _. Its value stays on your Mac."),
    CODING_MCP_CALL_INVALID("A connector call names its connector and its tool, and its arguments are an object."),
    CODING_MCP_ARGUMENTS_TOO_LARGE("A connector call's arguments can be at most {max} characters."),
    CODING_MCP_CONNECTOR_NOT_ALLOWED("This coding job may not use the connector '{connector}'. Allow it in the coding preferences."),
    CODING_MCP_CALL_LIMIT("This coding job has made {max} connector calls, the most one job may make."),
    CODING_MCP_CONNECTOR_NOT_FOUND("There's no connector '{connector}' in your account."),
    CODING_MCP_TOOL_NOT_FOUND("The connector '{connector}' has no tool '{tool}'."),
    CODING_MCP_CONNECTOR_NOT_ACTIVE("The connector '{connector}' isn't turned on. Test it and turn it on in Settings → Connectors → Tools."),
    CODING_MCP_NOT_CONNECTED("The connector '{connector}' has no key saved. Add it in Settings → Connectors."),
    CODING_MCP_KEY_NOT_FOR_ADDRESS("The address of the connector '{connector}' is {address}, and its key isn't for that address. If the address is right, type the key again in Settings → Connectors."),
    CODING_MCP_TIMEOUT("The connector '{connector}' didn't answer within {seconds} seconds."),
    CODING_MCP_UNREACHABLE("Couldn't reach the connector '{connector}'. Try again."),
    CODING_MCP_SERVERS_ALREADY_SAVED("This coding job's MCP servers come from its saved coding preference. Change them in Settings → Mac app → Coding permissions."),
    CODING_MCP_CALL_FAILED("The call to '{tool}' on the connector '{connector}' couldn't be made."),
    LOCAL_MCP_SERVER_TOOLS_INVALID("A tools report lists up to 500 tools, each with a name."),
    CODING_AGENT_IN_FLOW_STEP(
        "Node '{nodeId}': '{stepId}' runs a coding agent; only steps outside a For each, Parallel or Loop step can."
    ),
    CODING_AGENT_UNKNOWN_AGENT("Node '{nodeId}': agent is claude-code, codex or opencode, not '{agent}'."),
    CODING_AGENT_NO_WORKSPACE("Node '{nodeId}': a Coding agent step names its workspace."),
    CODING_AGENT_MAX_LEVEL_INVALID("Node '{nodeId}': max_level is read, edit or edit_and_run, not '{level}'."),
}
