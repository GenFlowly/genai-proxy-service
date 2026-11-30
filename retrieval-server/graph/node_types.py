"""The graph node types the runtime executes.

The list is data shared with the proxy: node_types.json here is a copy of
genai-proxy-server/src/main/resources/config/graph-node-types.json, kept
identical by tests/test_node_types.py.
"""
import json
from pathlib import Path

LLM = "llm"
MEMORY = "memory"
TOOLS = "tools"
HUMAN_INPUT = "human_input"
PARALLEL = "parallel"
FOR_EACH = "for_each"
LOOP = "loop"

NODE_KINDS: dict[str, str] = json.loads(
    (Path(__file__).with_name("node_types.json")).read_text(encoding="utf-8")
)["nodeTypes"]


class UnknownNodeTypeError(ValueError):
    def __init__(self, node_id: str, node_type: str):
        super().__init__(
            f"Node {node_id} has unknown node type {node_type!r}. "
            f"Allowed types: {', '.join(NODE_KINDS)}."
        )
        self.node_id = node_id
        self.node_type = node_type


def node_kind(node_type: str, node_id: str) -> str:
    kind = NODE_KINDS.get(node_type)
    if kind is None:
        raise UnknownNodeTypeError(node_id, node_type)
    return kind
