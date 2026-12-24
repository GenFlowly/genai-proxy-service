"""Tool approvals for Mac-run servers (I-9 rule 41, UA-626).

A Mac-run MCP server can reach the person's files and local databases, which a
cloud agent never could. Each server carries the person's setting "ask before
an agent uses this server's tools" as `askBeforeAgentUse` in the manifest
Electron's MCP host lists (GET /mcp/servers). Electron resolves its default
(on for a server that holds secrets, UA-571's safe default) before it sends it.

A manifest without the field (an older app) counts as on: the gate fails
closed. The engine's tool step asks with a `tool_approval` request through the
dock before such a call runs, and a call that isn't approved ends the step with
TOOL_CALL_DENIED (graph/nodes/tool_executor.py).
"""
FIELD = "askBeforeAgentUse"


def asks_before_use(server: dict) -> bool:
    value = (server or {}).get(FIELD)
    return value if isinstance(value, bool) else True
