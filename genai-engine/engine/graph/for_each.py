"""For each step: the same steps once per item of a list, side by side.

A FOR_EACH node's config:
  {"items": [{"vendor": "openai", "model": "gpt-5.4-nano"}, ...]   # a fixed list, or
   "itemsFrom": "disputed_claims",                                  # a list an earlier step wrote
   "steps": ["NODanswer"],        # the steps each branch runs, in order
   "saves": "answers",            # where the results go, in item order
   "label": "{item.vendor} · {item.model}",   # optional: how a branch is named
   "maxParallel": 5, "maxItems": 20,
   "blind": "answers_blind",      # optional: the results shuffled, without their items
   "minKeyedVendors": 2}          # optional: items name vendors; at least this many need a key

Each branch runs its steps as a small graph of their own. An LLM step there
that lists tools gets its tool rounds wired in, and its web-search budget is
the branch's own. A branch sees the item as {item} (and {item.field}) in its
templates; other string config values (vendor, model_override) have
{item.field} filled in before the branch runs. When the item names a vendor
and a model, every LLM step in its branch runs on them, whatever the step's
own vendor and model say. Branches write into a state of
their own, so they never overwrite each other; what comes back to the run is
the results list, the usage, the trace and any new sources and files.

A result is {"item": item, "result": value}, where value is the last step's
output fields (with an output contract) or its output_key; a failed branch is
{"item": item, "error": "<exception type>: <its text>"} and the others still
finish.

With "blind", the step also writes the results shuffled and labelled
"Answer A", "Answer B"…, with no item and every item's vendor and model
names taken out of the text, so a later step can judge them without knowing
whose they are; "<blind>_key" maps each label back to its item. The order is
fixed per turn, so a recovered run shuffles the same way.

With "minKeyedVendors", items name a vendor: one the account has no key for
is left out, and with fewer than that many left the run stops before any call
(see preflight).

The step itself doesn't show in the activity log. Each step inside a branch
reports as itself with `forEach`, `branch` and `label`, and every finished
branch adds one `step.branch` record.

Durable runs: like a Parallel step, the For each step reserves DBOS step ids
for every LLM call each branch can make, in item order, so a recovered run
replays each branch its own recorded responses.
"""
import asyncio
import hashlib
import json
import logging
import random
import uuid
import re
import time

from langchain_core.callbacks.manager import adispatch_custom_event
from langchain_core.runnables import RunnableConfig
from langchain_core.runnables.config import patch_config
from langgraph.errors import GraphBubbleUp

from activity.schema import BRANCH_FINISHED_EVENT, BRANCH_SOURCES_EVENT, error_fields
from graph import messages, node_types, parallel
from graph.credentials import provider_for_vendor, provider_label, resolve_credentials
from graph.persisted_errors import error_text
from graph.state import _merge_usage
import ports
from content_logging import describe_error, redact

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


class ForEachError(messages.CodedMessage, ValueError):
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
    types = {n.get("nodeId"): n.get("nodeType") or "" for n in nodes}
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
            "llmSteps": [s for s in steps if node_types.node_kind(types.get(s, ""), s) == node_types.LLM],
            "items": config.get("items"),
            "itemsFrom": config.get("itemsFrom"),
            "saves": config.get("saves") or node["nodeId"],
            "label": config.get("label"),
            "maxParallel": max(1, int(config.get("maxParallel") or DEFAULT_MAX_PARALLEL)),
            "maxItems": max(1, int(config.get("maxItems") or DEFAULT_MAX_ITEMS)),
            "blind": config.get("blind") or None,
            "minKeyedVendors": int(config.get("minKeyedVendors") or 0),
        }
    return out


_BLIND_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
# A branch's item goes into its activity record (a claim and its ids, a
# vendor and model) when it is at most this long as JSON.
_ITEM_IN_LOG_MAX_CHARS = 2000


# Names a vendor's models go by besides the vendor's and the model ids'.
_PRODUCT_NAMES = {"openai": ["ChatGPT"], "gemini": ["Google"], "anthropic": ["Claude"], "xai": ["Grok"]}


def _names_of(items: list) -> list[str]:
    """Every name that tells whose an answer is: the items' vendors, their
    labels and product names, the model ids and the family each id starts
    with ("gpt", "grok", "claude"). Longest first."""
    names = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        model = item.get("model")
        if isinstance(model, str) and model.strip():
            names.add(model.strip())
            family = re.match(r"[A-Za-z]{3,}", model.strip())
            if family:
                names.add(family.group(0))
        vendor = item.get("vendor")
        if isinstance(vendor, str) and vendor.strip():
            provider = provider_for_vendor(vendor)
            names.update({vendor.strip(), provider, provider_label(provider), *_PRODUCT_NAMES.get(provider, [])})
    return sorted((n for n in names if n), key=len, reverse=True)


def _scrub(value, pattern):
    if isinstance(value, str):
        return pattern.sub("[hidden]", value) if pattern else value
    if isinstance(value, list):
        return [_scrub(v, pattern) for v in value]
    if isinstance(value, dict):
        return {k: _scrub(v, pattern) for k, v in value.items()}
    return value


def shuffle_seed(state: dict, config) -> str:
    """The run's own id, so the blind order is the same when a durable run
    recovers and differs between runs, Try it runs and regenerations included
    (they carry no turn_id): its thread_id, else the turn's, else a fresh one."""
    thread_id = ((config or {}).get("configurable") or {}).get("thread_id")
    return thread_id or state.get("turn_id") or uuid.uuid4().hex


def blind(entries: list[dict], seed: str) -> tuple[list[dict], dict]:
    """The finished results shuffled and labelled "Answer A"…, without their
    items and with every item's vendor and model names taken out, and the
    key from each label back to its item."""
    done = [e for e in entries if "result" in e]
    order = list(range(len(done)))
    random.Random(hashlib.sha256(seed.encode()).hexdigest()).shuffle(order)
    names = _names_of([e.get("item") for e in done])
    pattern = re.compile(
        "(?<![A-Za-z0-9])(?:" + "|".join(re.escape(n) for n in names) + ")(?![A-Za-z0-9])", re.IGNORECASE,
    ) if names else None
    shown, key = [], {}
    for position, index in enumerate(order):
        label = f"Answer {_BLIND_LABELS[position % 26]}{'' if position < 26 else position // 26}"
        shown.append({"label": label, "result": _scrub(done[index]["result"], pattern)})
        key[label] = done[index].get("item")
    return shown, key


def _has_key(customer_id: str, vendor: str) -> bool:
    provider = provider_for_vendor(vendor)
    if (port := ports.installed("credentials")) is not None:
        return port.has_key(customer_id, provider)
    try:
        return bool((resolve_credentials(customer_id, provider) or {}).get(f"{provider}_api_key"))
    except Exception:
        logger.warning("For each: could not read the %s key for customer=%s", provider, customer_id, exc_info=True)
        return False


def keyed_items(spec: dict, items: list, customer_id: str) -> list:
    """The items whose vendor the account has a key for (all items without minKeyedVendors)."""
    if not spec.get("minKeyedVendors"):
        return items
    known: dict[str, bool] = {}
    out = []
    for item in items:
        vendor = item.get("vendor") if isinstance(item, dict) else None
        if not isinstance(vendor, str) or not vendor.strip():
            continue
        if vendor not in known:
            known[vendor] = _has_key(customer_id, vendor)
        if known[vendor]:
            out.append(item)
    return out


def preflight(nodes: list[dict], customer_id: str) -> dict | None:
    """Why the run can't start, before any call, as the error event's message
    fields (graph.messages.payload): a For each step that needs answers from
    more vendors with keys than the account has."""
    for for_each_id, spec in specs(nodes).items():
        needed = spec.get("minKeyedVendors") or 0
        if not needed or spec.get("itemsFrom"):
            continue
        items = spec.get("items") or []
        keyed = keyed_items(spec, items, customer_id)
        if len(keyed) < needed:
            have = [provider_label(provider_for_vendor(i["vendor"])) for i in keyed]
            missing = sorted({provider_label(provider_for_vendor(i["vendor"])) for i in items
                              if isinstance(i, dict) and isinstance(i.get("vendor"), str) and i not in keyed})
            code = {
                (True, True): "FOR_EACH_NEEDS_KEYS",
                (False, True): "FOR_EACH_NEEDS_KEYS_NONE_KEYED",
                (True, False): "FOR_EACH_NEEDS_KEYS_ANOTHER_VENDOR",
                (False, False): "FOR_EACH_NEEDS_KEYS_NONE_KEYED_ANOTHER_VENDOR",
            }[(bool(have), bool(missing))]
            params = {"step": spec["name"], "needed": needed}
            if have:
                params.update(count=len(keyed), keyed=", ".join(have))
            if missing:
                params["missing"] = ", ".join(missing)
            return messages.payload(code, params)
    return None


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
        label = label or next((v for v in item.values() if isinstance(v, str) and v.strip()), "")
        label = label or json.dumps(item, ensure_ascii=False)
    else:
        label = str(item)
    label = " ".join(label.split())
    return label[:_LABEL_MAX_CHARS - 1] + "…" if len(label) > _LABEL_MAX_CHARS else label or f"Item {index}"


def _provider_of(state: dict, item) -> str:
    """The provider a branch ran on: its item's vendor, else the run's."""
    vendor = item.get("vendor") if isinstance(item, dict) else None
    return (provider_for_vendor(vendor) if isinstance(vendor, str) else "") or state.get("llm_provider") or ""


def items_of(spec: dict, state: dict) -> list:
    if spec.get("itemsFrom"):
        key = spec["itemsFrom"]
        value = state.get(key, (state.get("scratch") or {}).get(key))
        if value is None:
            return []
        if not isinstance(value, list):
            raise ForEachError("FOR_EACH_ITEMS_NOT_A_LIST", step=spec["name"], key=key)
        items = value
    else:
        items = spec.get("items") or []
    if len(items) > spec["maxItems"]:
        raise ForEachError("FOR_EACH_TOO_MANY_ITEMS", step=spec["name"], count=len(items), max=spec["maxItems"])
    return list(items)


def _value(state: dict, key: str):
    return state[key] if state.get(key) is not None else (state.get("scratch") or {}).get(key)


def _result_of(out: dict, last_config: dict):
    fields = last_config.get("output")
    if fields:
        return {f["key"]: _value(out, f["key"]) for f in fields if f.get("key")}
    return _value(out, last_config.get("output_key") or "")


def _item_model(item) -> tuple[str, str] | None:
    """The vendor and model an item names, if it names both."""
    if isinstance(item, dict):
        vendor, model = item.get("vendor"), item.get("model")
        if isinstance(vendor, str) and vendor and isinstance(model, str) and model:
            return vendor, model
    return None


def _branch_state(state: dict, for_each_id: str, spec: dict, index: int, item) -> dict:
    configs = dict(state.get("node_configs") or {})
    on_item = _item_model(item)
    for step in spec["steps"]:
        configs[step] = _fill_config(configs.get(step) or {}, item)
        if on_item and step in spec["llmSteps"]:
            configs[step] = {**configs[step], "vendor": on_item[0], "model_override": on_item[1]}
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


_MARKER_RE = re.compile(r"\[(\d+)\]")


def _renumbered(found: list, after: int) -> tuple[list, dict]:
    """A branch's new sources numbered after `after` (every branch numbers
    its own from where the run's left off), and old index -> new index."""
    out, renumber = [], {}
    for position, source in enumerate(found, start=1):
        source = dict(source) if isinstance(source, dict) else source
        if isinstance(source, dict):
            old = source.get("index")
            source["index"] = after + position
            if isinstance(old, int) and old != after + position:
                renumber[old] = after + position
        out.append(source)
    return out, renumber


def _remark(value, renumber: dict):
    """[n] markers in a branch's result, pointing at its renumbered sources."""
    if isinstance(value, str):
        return _MARKER_RE.sub(lambda m: f"[{renumber.get(int(m.group(1)), int(m.group(1)))}]", value)
    if isinstance(value, list):
        return [_remark(v, renumber) for v in value]
    if isinstance(value, dict):
        return {k: _remark(v, renumber) for k, v in value.items()}
    return value


def node(for_each_id: str, spec: dict, branch_graph, calls_per_step: int, recursion_limit: int):
    """The For each step: runs `branch_graph` once per item, at most
    maxParallel at a time, and saves the results in item order."""

    async def run(state, config: RunnableConfig):
        items = items_of(spec, state)
        if spec.get("minKeyedVendors"):
            items = await asyncio.to_thread(keyed_items, spec, items, state.get("customer_id") or "")
            if len(items) < spec["minKeyedVendors"]:
                raise ForEachError("FOR_EACH_TOO_FEW_KEYED_VENDORS", step=spec["name"], needed=spec["minKeyedVendors"])
        parent_sources = list(state.get("tool_sources") or [])
        if not items:
            empty = {spec["saves"]: [], result_key(for_each_id): {"failed": {}}}
            if spec.get("blind"):
                empty.update({spec["blind"]: [], f"{spec['blind']}_key": {}})
            return {"scratch": empty, "trace": [{"node": for_each_id, "branches": []}]}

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
                    out, error = None, e
                    entry = {"item": item, "error": error_text(e)}
                    logger.warning("For each %s branch %d (%s) failed — %s", for_each_id, index, redact(label), describe_error(e))
                record = {"branch": index, "label": label, "status": "failed" if error else "ok",
                          "duration_ms": int((time.monotonic() - started) * 1000)}
                if error:
                    record.update(error_fields(messages.of_failure(error, _provider_of(state, item))))
                if len(json.dumps(item, ensure_ascii=False, default=str)) <= _ITEM_IN_LOG_MAX_CHARS:
                    record["item"] = item
                await adispatch_custom_event(BRANCH_FINISHED_EVENT, record, config=config)
                return entry, out, record

        done = await asyncio.gather(*(one(i, item) for i, item in enumerate(items, start=1)))
        parallel.forget(keys)

        usage: dict = {}
        trace, artifacts, sources = [], [], []
        for entry, out, record in done:
            if out is None:
                continue
            usage = _merge_usage(usage, out.get("usage") or {})
            trace += out.get("trace") or []
            artifacts += out.get("generated_artifacts") or []
            found, renumber = _renumbered(
                (out.get("tool_sources") or [])[len(parent_sources):], len(parent_sources) + len(sources))
            sources += found
            if renumber and "result" in entry:
                entry["result"] = _remark(entry["result"], renumber)
            if renumber:
                await adispatch_custom_event(
                    BRANCH_SOURCES_EVENT, {"branch": record["branch"], "renumber": renumber}, config=config)
        failed = {record["branch"]: entry["error"] for entry, _, record in done if "error" in entry}
        entries = [entry for entry, _, _ in done]
        saved = {spec["saves"]: entries, result_key(for_each_id): {"failed": failed}}
        if spec.get("blind"):
            shown, key = blind(entries, f"{shuffle_seed(state, config)}:{for_each_id}")
            saved.update({spec["blind"]: shown, f"{spec['blind']}_key": key})
        update = {
            "scratch": saved,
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
