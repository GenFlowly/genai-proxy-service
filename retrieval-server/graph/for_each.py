"""For each step: the same steps once per item of a list, side by side.

A FOR_EACH node's config:
  {"items": [{"vendor": "openai", "model": "gpt-5.4-nano"}, ...]   # a fixed list, or
   "itemsFrom": "disputed_claims",                                  # a list an earlier step wrote
   "steps": ["NODanswer"],        # the steps each branch runs, in order
   "saves": "answers",            # where the results go, in item order
   "label": "{item.vendor} · {item.model}",   # optional: how a branch is named
   "maxParallel": 5, "maxItems": 20}

Each branch runs its steps as a small graph of their own. An LLM step there
that lists tools gets its tool rounds wired in, and its web-search budget is
the branch's own. A branch sees the item as {item} (and {item.field}) in its
templates; other string config values (vendor, model_override) have
{item.field} filled in before the branch runs. Branches write into a state of
their own, so they never overwrite each other; what comes back to the run is
the results list, the usage, the trace and any new sources and files.

A result is {"item": item, "result": value}, where value is the last step's
output fields (with an output contract) or its output_key; a failed branch is
{"item": item, "error": message} and the others still finish.

The step itself doesn't show in the activity log. Each step inside a branch
reports as itself with `forEach`, `branch` and `label`, and every finished
branch adds one `step.branch` record.

Durable runs: like a Parallel step, the For each step reserves DBOS step ids
for every LLM call each branch can make, in item order, so a recovered run
replays each branch its own recorded responses.
"""
import asyncio
import json
import logging
import re
import time

from langchain_core.callbacks.manager import adispatch_custom_event
from langchain_core.runnables import RunnableConfig
from langchain_core.runnables.config import patch_config
from langgraph.errors import GraphBubbleUp

from activity.schema import BRANCH_FINISHED_EVENT
from graph import parallel
from graph.credentials import provider_for_vendor, provider_label
from graph.state import _merge_usage

logger = logging.getLogger(__name__)

FOR_EACH = "FOR_EACH"
DEFAULT_MAX_PARALLEL = 5
DEFAULT_MAX_ITEMS = 20
# Template keys rendered with the run's state, where {item.field} resolves at
# render time; every other string value gets the item filled in up front.
_RENDERED_KEYS = {"input_template"}
_ITEM_RE = re.compile(r"\{item(?:\.(\w+))?\}")
_LABEL_FIELDS = ("label", "name", "title", "text", "claim")
_LABEL_MAX_CHARS = 80


class ForEachError(ValueError):
    """A For each step that can't run as configured; raised before any call."""


def tools_id(for_each_id: str, step_id: str) -> str:
    """The hidden Tools step that runs one inner LLM step's tool calls."""
    return f"{for_each_id}__tools__{step_id}"


def result_key(for_each_id: str) -> str:
    """Scratch key where the step records {"failed": {branch: error}}."""
    return f"for_each:{for_each_id}"


def config_of(node: dict) -> dict:
    raw = node.get("config") or {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            raw = {}
    return raw if isinstance(raw, dict) else {}


def specs(nodes: list[dict]) -> dict[str, dict]:
    """for each node id -> its spec (steps, items or itemsFrom, saves, label, limits)."""
    out = {}
    for node in nodes:
        if node.get("nodeType") != FOR_EACH:
            continue
        config = config_of(node)
        steps = [s for s in config.get("steps") or [] if s]
        if not steps:
            continue
        out[node["nodeId"]] = {
            "name": node.get("name") or node["nodeId"],
            "steps": steps,
            "items": config.get("items"),
            "itemsFrom": config.get("itemsFrom"),
            "saves": config.get("saves") or node["nodeId"],
            "label": config.get("label"),
            "maxParallel": max(1, int(config.get("maxParallel") or DEFAULT_MAX_PARALLEL)),
            "maxItems": max(1, int(config.get("maxItems") or DEFAULT_MAX_ITEMS)),
        }
    return out


def hidden_steps(node_configs: dict, node_type_map: dict) -> tuple[dict, dict]:
    """(types, names) of the hidden Tools steps inside For each and Loop
    steps, so the activity log shows their calls like any Tools step's."""
    types, names = {}, {}
    for node_id, node_type in node_type_map.items():
        if node_type not in (FOR_EACH, "LOOP"):
            continue
        for step in (node_configs.get(node_id) or {}).get("steps") or []:
            types[tools_id(node_id, step)] = "TOOL_EXECUTOR"
            names[tools_id(node_id, step)] = "Tools"
    return types, names


def _fill(value, item):
    """{item} / {item.field} in a config value, filled from the item."""
    if isinstance(value, str):
        def one(match):
            field = match.group(1)
            if field is None:
                return item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
            got = item.get(field) if isinstance(item, dict) else None
            return "" if got is None else str(got)
        return _ITEM_RE.sub(one, value)
    if isinstance(value, list):
        return [_fill(v, item) for v in value]
    if isinstance(value, dict):
        return {k: _fill(v, item) for k, v in value.items()}
    return value


def _fill_config(config: dict, item) -> dict:
    return {k: (v if k in _RENDERED_KEYS else _fill(v, item)) for k, v in (config or {}).items()}


def label_of(spec: dict, item, index: int) -> str:
    if spec.get("label"):
        label = _fill(spec["label"], item)
    elif isinstance(item, dict) and item.get("vendor") and item.get("model"):
        label = f"{provider_label(provider_for_vendor(str(item['vendor'])))} · {item['model']}"
    elif isinstance(item, dict):
        label = next((str(item[f]) for f in _LABEL_FIELDS if isinstance(item.get(f), (str, int, float))), "")
        label = label or json.dumps(item, ensure_ascii=False)
    else:
        label = str(item)
    label = " ".join(label.split())
    return label[:_LABEL_MAX_CHARS - 1] + "…" if len(label) > _LABEL_MAX_CHARS else label or f"Item {index}"


def items_of(spec: dict, state: dict) -> list:
    if spec.get("itemsFrom"):
        key = spec["itemsFrom"]
        value = state.get(key, (state.get("scratch") or {}).get(key))
        if value is None:
            return []
        if not isinstance(value, list):
            raise ForEachError(f"Step '{spec['name']}' runs once per item of '{key}', which isn't a list.")
        items = value
    else:
        items = spec.get("items") or []
    if len(items) > spec["maxItems"]:
        raise ForEachError(
            f"Step '{spec['name']}' has {len(items)} items; it runs at most {spec['maxItems']}."
        )
    return list(items)


def _value(state: dict, key: str):
    return state[key] if state.get(key) is not None else (state.get("scratch") or {}).get(key)


def _result_of(out: dict, last_config: dict):
    fields = last_config.get("output")
    if fields:
        return {f["key"]: _value(out, f["key"]) for f in fields if f.get("key")}
    return _value(out, last_config.get("output_key") or "")


def _branch_state(state: dict, for_each_id: str, spec: dict, index: int, item) -> dict:
    configs = dict(state.get("node_configs") or {})
    for step in spec["steps"]:
        configs[step] = _fill_config(configs.get(step) or {}, item)
    return {
        **state,
        "node_configs": configs,
        "scratch": {**(state.get("scratch") or {}), "item": item, "item_index": index},
        "trace": [],
        "usage": {},
        "loop_messages": [],
        "generated_artifacts": [],
        "rounds": {},
        "tool_calls": None,
        "tool_step": None,
        "branch_key": f"{for_each_id}#{index}",
    }


def node(for_each_id: str, spec: dict, branch_graph, calls_per_step: int, recursion_limit: int):
    """The For each step: runs `branch_graph` once per item, at most
    maxParallel at a time, and saves the results in item order."""

    async def run(state, config: RunnableConfig):
        items = items_of(spec, state)
        parent_sources = list(state.get("tool_sources") or [])
        if not items:
            return {"scratch": {spec["saves"]: [], result_key(for_each_id): {"failed": {}}},
                    "trace": [{"node": for_each_id, "branches": []}]}

        keys = [f"{for_each_id}#{i}/{step}" for i in range(1, len(items) + 1) for step in spec["steps"]]
        parallel.reserve(keys, calls_per_step)
        gate = asyncio.Semaphore(spec["maxParallel"])
        last_config = (state.get("node_configs") or {}).get(spec["steps"][-1]) or {}

        async def one(index: int, item):
            label = label_of(spec, item, index)
            async with gate:
                started = time.monotonic()
                branch_config = patch_config(config, run_name=f"{spec['name']} · {label}",
                                             recursion_limit=recursion_limit)
                branch_config["metadata"] = {**(config.get("metadata") or {}), "for_each": for_each_id,
                                             "for_each_branch": index, "for_each_label": label}
                try:
                    out = await branch_graph.ainvoke(
                        _branch_state(state, for_each_id, spec, index, item), branch_config)
                    entry, error = {"item": item, "result": _result_of(out, _fill_config(last_config, item))}, None
                except GraphBubbleUp:
                    raise
                except Exception as e:
                    out, error = None, f"{type(e).__name__}: {e}"
                    entry = {"item": item, "error": error}
                    logger.warning("For each %s branch %d (%s) failed — %s", for_each_id, index, label, error)
                record = {"branch": index, "label": label, "status": "failed" if error else "ok",
                          "duration_ms": int((time.monotonic() - started) * 1000)}
                if error:
                    record["error"] = error
                await adispatch_custom_event(BRANCH_FINISHED_EVENT, record, config=config)
                return entry, out, record

        done = await asyncio.gather(*(one(i, item) for i, item in enumerate(items, start=1)))
        parallel.forget(keys)

        usage: dict = {}
        trace, artifacts, sources = [], [], []
        for _, out, _ in done:
            if out is None:
                continue
            usage = _merge_usage(usage, out.get("usage") or {})
            trace += out.get("trace") or []
            artifacts += out.get("generated_artifacts") or []
            sources += (out.get("tool_sources") or [])[len(parent_sources):]
        failed = {record["branch"]: record["error"] for _, _, record in done if record.get("error")}
        update = {
            "scratch": {spec["saves"]: [entry for entry, _, _ in done], result_key(for_each_id): {"failed": failed}},
            "usage": usage,
            "trace": trace + [{"node": for_each_id, "branches": [record for _, _, record in done]}],
        }
        if artifacts:
            update["generated_artifacts"] = artifacts
        if sources:
            update["tool_sources"] = parent_sources + sources
        return update

    run.__name__ = f"for_each_{for_each_id.lower()}"
    return run
