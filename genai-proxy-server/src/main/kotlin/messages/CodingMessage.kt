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
    LOCAL_MCP_SERVER_SECRET_NAME_INVALID("A secret is listed by its name, like GITHUB_TOKEN: capital letters, digits and _. Its value stays on your Mac."),
    LOCAL_MCP_SERVER_TOOLS_INVALID("A tools report lists up to 500 tools, each with a name."),
    CODING_AGENT_IN_FLOW_STEP(
        "Node '{nodeId}': '{stepId}' runs a coding agent; only steps outside a For each, Parallel or Loop step can."
    ),
    CODING_AGENT_UNKNOWN_AGENT("Node '{nodeId}': agent is claude-code, codex or opencode, not '{agent}'."),
    CODING_AGENT_NO_WORKSPACE("Node '{nodeId}': a Coding agent step names its workspace."),
    CODING_AGENT_MAX_LEVEL_INVALID("Node '{nodeId}': max_level is read, edit or edit_and_run, not '{level}'."),
}
