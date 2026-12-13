"""The graph node types the runtime executes, and the key a step of a type
writes when its config names none.

Both are data shared with the proxy: node_types.json here is a copy of
genai-proxy-server/src/main/resources/config/graph-node-types.json, kept
identical by tests/test_node_types.py.
"""
import json
import logging
from pathlib import Path

logger = logging.getLogger(__name__)

LLM = "llm"
MEMORY = "memory"
TOOLS = "tools"
HUMAN_INPUT = "human_input"
APPROVAL = "approval"
PARALLEL = "parallel"
FOR_EACH = "for_each"
LOOP = "loop"
ROUTE = "route"
CODING = "coding"

_SHARED = json.loads((Path(__file__).with_name("node_types.json")).read_text(encoding="utf-8"))
NODE_KINDS: dict[str, str] = _SHARED["nodeTypes"]
DEFAULT_OUTPUT_KEYS: dict[str, str] = _SHARED.get("defaultOutputKeys", {})


def default_output_key(node_type: str, config: dict) -> str | None:
    """The key a step writes when its config has neither an output_key nor
    output fields (a GENERATION step gives the answer); None otherwise."""
    named = isinstance(config.get("output_key"), str) and config["output_key"].strip()
    fields = isinstance(config.get("output"), list) and any(isinstance(f, dict) for f in config["output"])
    if named or fields:
        return None
    return DEFAULT_OUTPUT_KEYS.get(node_type)


def node_kind(node_type: str, node_id: str) -> str:
    """What a stored node runs as. The proxy refuses types outside the list on
    every write, but graphs saved before that (RETRIEVAL, WEB_SEARCH, ...) still
    run: such a node runs as an LLM step, as it always did."""
    kind = NODE_KINDS.get(node_type)
    if kind is None:
        logger.warning(
            "Node %s has node type %r outside the allowed list (%s); running it as an LLM step",
            node_id, node_type, ", ".join(NODE_KINDS),
        )
        return LLM
    return kind
