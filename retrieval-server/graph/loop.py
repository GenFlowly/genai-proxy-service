"""Loop step: its steps again and again until an exit route matches or the pass cap.

A LOOP node's config:
  {"steps": ["NODcritique", "NODrevise"],   # one pass: these in order
   "exit": {"key": "verdict", "type": "value", "value": "approved"},
   "maxPasses": 3}

The exit route is one route of the kinds graph routes use: "value" (the key's
value is `value`, or one of a list), "bool" (the key is truthy) or
"list_empty" (the key is an empty list or missing). It is checked after each
pass. At the cap the loop ends anyway; scratch "loop_capped" says which, and
"loop:<id>" holds {"passes", "capped"}. The run then goes on along the Loop
step's own edges.

Each pass runs the steps as a graph of their own (an LLM step that lists tools
loops through a hidden Tools step) on the run's state, so a pass sees what the
passes before it wrote. Steps inside report as themselves with `loop`, `pass`
and `passes`; the Loop step itself doesn't show in the activity log. Passes
run one after another, so a durable run replays their LLM calls in order.
"""
import json
import logging

from langchain_core.runnables import RunnableConfig
from langchain_core.runnables.config import patch_config

from graph.state import _merge_usage

logger = logging.getLogger(__name__)

LOOP = "LOOP"
CAPPED_KEY = "loop_capped"
EXIT_TYPES = ("value", "bool", "list_empty")
# What a pass state starts without, and what never comes back from a pass.
# A step inside binds only the tools it lists: an answering step there doesn't
# fall back to the agent's Tools steps (which may ask the person or use helpers).
_PER_PASS = {"trace": [], "usage": {}, "loop_messages": [], "generated_artifacts": [], "rounds": {},
             "tool_calls": None, "tool_step": None, "answer_tools": []}
_NOT_CARRIED = {"trace", "usage", "loop_messages", "generated_artifacts", "rounds", "tool_calls", "tool_step",
                "scratch", "tool_sources", "node_configs", "answer_tools"}


def result_key(loop_id: str) -> str:
    return f"loop:{loop_id}"


def _config(node: dict) -> dict:
    raw = node.get("config") or {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            raw = {}
    return raw if isinstance(raw, dict) else {}


def specs(nodes: list[dict]) -> dict[str, dict]:
    """loop node id -> {"name", "steps", "exit", "maxPasses"}."""
    out = {}
    for node in nodes:
        if node.get("nodeType") != LOOP:
            continue
        config = _config(node)
        steps = [s for s in config.get("steps") or [] if s]
        if not steps:
            continue
        out[node["nodeId"]] = {
            "name": node.get("name") or node["nodeId"],
            "steps": steps,
            "exit": config.get("exit") or {},
            "maxPasses": max(1, int(config.get("maxPasses") or 1)),
        }
    return out


def exits(route: dict, state: dict) -> bool:
    """Whether the exit route matches `state` (the key read from state, then scratch)."""
    key = route.get("key")
    if not key:
        return False
    value = state.get(key, (state.get("scratch") or {}).get(key))
    kind = route.get("type", "value")
    if kind == "bool":
        return bool(value)
    if kind == "list_empty":
        return not value
    wanted = route.get("value")
    wanted = wanted if isinstance(wanted, list) else [wanted]
    return value is not None and str(value) in {str(w) for w in wanted}


def node(loop_id: str, spec: dict, pass_graph, recursion_limit: int):
    cap = spec["maxPasses"]

    async def run(state, config: RunnableConfig):
        current = dict(state)
        parent_sources = list(state.get("tool_sources") or [])
        usage: dict = {}
        trace, artifacts, changed = [], [], set()
        capped, passes = True, 0
        for passes in range(1, cap + 1):
            pass_config = patch_config(config, run_name=f"{spec['name']} · pass {passes} of {cap}",
                                       recursion_limit=recursion_limit)
            pass_config["metadata"] = {**(config.get("metadata") or {}), "loop": loop_id,
                                       "loop_pass": passes, "loop_cap": cap}
            pass_state = {**current, **_PER_PASS,
                          "scratch": {**(current.get("scratch") or {}), "loop_pass": passes}}
            out = await pass_graph.ainvoke(pass_state, pass_config)
            usage = _merge_usage(usage, out.get("usage") or {})
            trace += out.get("trace") or []
            artifacts += out.get("generated_artifacts") or []
            current["scratch"] = out.get("scratch") or {}
            current["tool_sources"] = out.get("tool_sources") or current.get("tool_sources")
            for key, value in out.items():
                if key not in _NOT_CARRIED and value != current.get(key):
                    current[key] = value
                    changed.add(key)
            if exits(spec["exit"], current):
                capped = False
                break
        if capped:
            logger.info("Loop %s: hit its cap of %d passes without the exit route matching", loop_id, cap)
        update = {key: current[key] for key in changed}
        update.update({
            "scratch": {**current["scratch"], CAPPED_KEY: capped,
                        result_key(loop_id): {"passes": passes, "capped": capped}},
            "usage": usage,
            "trace": trace + [{"node": loop_id, "passes": passes, "max_passes": cap, "capped": capped}],
        })
        if artifacts:
            update["generated_artifacts"] = artifacts
        if (current.get("tool_sources") or []) != parent_sources:
            update["tool_sources"] = current["tool_sources"]
        return update

    run.__name__ = f"loop_{loop_id.lower()}"
    return run
