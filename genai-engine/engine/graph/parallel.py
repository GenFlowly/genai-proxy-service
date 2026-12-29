"""Parallel step (fan-out and join).

A PARALLEL node's config holds its branches and the keys its join waits for:
  {"branches": [["NODa1", "NODa2"], ["NODb1"]], "join": ["summary", "facts"]}
Each branch is a chain of steps run by one graph node, so the branches run
side by side and a long step holds up only its own branch. A synthetic join
node waits for every branch; the Parallel step's own outgoing edges leave
from it. A branch whose step raises stops there and records the error; the
join still runs and notes which branches failed and which keys are missing.
Each step still reports as itself in the activity log.

On a durable run (/runs) every LLM call is a memoized DBOS step, matched to
its record by step id on replay. Concurrent branches would take their ids in
whatever order their calls happen to start, so a recovered run could hand one
branch another's recorded response. Instead the Parallel step, which runs on
its own, reserves CALLS_PER_STEP ids for every branch step in config order,
and each branch step's LLM calls run at its own reserved ids. A finished
branch therefore replays its recorded response and is never billed twice.
"""
import json
import logging
from collections import deque
from typing import Annotated, get_origin, get_type_hints

from langchain_core.runnables import RunnableConfig, RunnableLambda
from langchain_core.runnables.config import patch_config
from langgraph.errors import GraphBubbleUp

from content_logging import describe_error
from ports import durability
from activity.schema import error_fields
from graph import messages
from graph.credentials import provider_for_vendor
from graph.persisted_errors import error_text
from graph.state import RetrievalState

logger = logging.getLogger(__name__)

PARALLEL = "PARALLEL"

# LLM calls one branch step makes: its answer and one output-contract retry
# (steps inside a branch call no tools).
CALLS_PER_STEP = 2

# workflow id -> reservation key -> its unused reserved DBOS step ids. A key
# is a step id, or "<for each id>#<item>/<step id>" inside a For each branch.
_reserved: dict[str, dict[str, deque]] = {}


def _workflow_id():
    """The DBOS workflow this code runs in, None off the durable path."""
    if not durability.dbos_constructed():
        return None
    from dbos import DBOS
    return DBOS.workflow_id


def _reserve_step():
    from dbos import DBOS
    return DBOS.reserve_step()


def reserve(keys: list[str], count: int) -> None:
    """On a durable run, reserve `count` DBOS step ids for each key, in order."""
    workflow_id = _workflow_id()
    if not workflow_id:
        return
    reserved = _reserved.setdefault(workflow_id, {})
    for key in keys:
        reserved[key] = deque(_reserve_step() for _ in range(count))


def forget(keys: list[str]) -> None:
    reserved = _reserved.get(_workflow_id(), {})
    for key in keys:
        reserved.pop(key, None)


def take_reserved_step(key: str):
    """The next DBOS step id reserved for this LLM call, or None for a call
    nothing reserved for (it takes the next id as it calls)."""
    workflow_id = _workflow_id()
    pending = _reserved.get(workflow_id, {}).get(key) if workflow_id else None
    return pending.popleft() if pending else None


def release(workflow_id: str) -> None:
    """Drop a finished run's unused reservations."""
    _reserved.pop(workflow_id, None)


def join_id(parallel_id: str) -> str:
    return f"{parallel_id}__join"


def branch_id(parallel_id: str, index: int) -> str:
    return f"{parallel_id}__branch{index}"


def _error_key(parallel_id: str, index: int) -> str:
    return f"parallel:{parallel_id}:branch:{index}:error"


def result_key(parallel_id: str) -> str:
    """Scratch key where the join records {"failed": {branch: error}, "missing": [keys]}."""
    return f"parallel:{parallel_id}"


def _config(node: dict) -> dict:
    raw = node.get("config") or {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            raw = {}
    return raw if isinstance(raw, dict) else {}


def specs(nodes: list[dict]) -> dict[str, dict]:
    """parallel node id -> {"branches": [[node ids]], "join": [keys]}."""
    out = {}
    for node in nodes:
        if node.get("nodeType") == PARALLEL:
            config = _config(node)
            branches = [list(b) for b in config.get("branches") or [] if b]
            if branches:
                out[node["nodeId"]] = {"branches": branches, "join": list(config.get("join") or [])}
    return out


def branch_map(node_configs: dict, node_type_map: dict) -> dict[str, dict]:
    """step id -> {"parallel": parallel id, "branch": 1-based index} for every
    step inside a Parallel step (labels its activity events)."""
    out = {}
    for node_id, node_type in node_type_map.items():
        if node_type != PARALLEL:
            continue
        for index, branch in enumerate((node_configs.get(node_id) or {}).get("branches") or [], start=1):
            for step in branch or []:
                out[step] = {"parallel": node_id, "branch": index}
    return out


_REDUCERS = {
    key: hint.__metadata__[0]
    for key, hint in get_type_hints(RetrievalState, include_extras=True).items()
    if get_origin(hint) is Annotated
}


def _apply(state: dict, update: dict) -> dict:
    """`update` applied to `state` the way the graph applies a node's update."""
    out = dict(state)
    for key, value in (update or {}).items():
        reducer = _REDUCERS.get(key)
        out[key] = reducer(out[key], value) if reducer and out.get(key) is not None else value
    return out


def _recording_failure(fn, error_key: str, parallel_id: str, index: int, step_id: str):
    async def step(state):
        try:
            return await fn(state)
        except GraphBubbleUp:
            raise
        except Exception as e:
            message = error_text(e)
            logger.warning("Parallel %s branch %d: step %s failed — %s", parallel_id, index, step_id, describe_error(e))
            shown = error_fields(messages.of_failure(e, _provider_of(state, step_id)))
            return {"scratch": {error_key: message}, "trace": [{"node": step_id, **shown}]}

    return step


def _provider_of(state: dict, step_id: str) -> str:
    """The provider a step runs on: its own vendor's, else the run's."""
    vendor = ((state.get("node_configs") or {}).get(step_id) or {}).get("vendor")
    return (provider_for_vendor(vendor) if isinstance(vendor, str) else "") or state.get("llm_provider") or ""


def branch(parallel_id: str, index: int, steps: list[tuple[str, object]]):
    """One branch: its steps in order, each run as a child named after the
    step (so its activity reads as that step), each seeing the ones before.
    Returns the branch's combined update; stops at a failed step."""
    error_key = _error_key(parallel_id, index)
    runnables = [
        (step_id, RunnableLambda(_recording_failure(fn, error_key, parallel_id, index, step_id), name=step_id))
        for step_id, fn in steps
    ]

    async def node(state, config: RunnableConfig):
        seen, update = dict(state), {}
        for step_id, runnable in runnables:
            step_config = patch_config(config, run_name=step_id)
            step_config["metadata"] = {**(config.get("metadata") or {}), "langgraph_node": step_id}
            out = await runnable.ainvoke(seen, step_config) or {}
            seen, update = _apply(seen, out), _apply(update, out)
            if (out.get("scratch") or {}).get(error_key):
                break
        return update

    node.__name__ = branch_id(parallel_id, index)
    return node


def passthrough(parallel_id: str, spec: dict | None = None):
    async def node(state):
        if spec:
            reserve([step for branch in spec["branches"] for step in branch], CALLS_PER_STEP)
        return {}

    node.__name__ = f"parallel_{parallel_id.lower()}"
    return node


def join(parallel_id: str, spec: dict):
    branches = len(spec["branches"])

    async def node(state):
        scratch = state.get("scratch") or {}
        failed = {i: scratch[_error_key(parallel_id, i)] for i in range(1, branches + 1)
                  if scratch.get(_error_key(parallel_id, i))}
        missing = [k for k in spec["join"] if state.get(k) is None and scratch.get(k) is None]
        if failed or missing:
            logger.info("Parallel %s joined: failed branches %s, missing keys %s", parallel_id, sorted(failed), missing)
        forget([step for branch in spec["branches"] for step in branch])
        return {"scratch": {result_key(parallel_id): {"failed": failed, "missing": missing}}}

    node.__name__ = f"join_{parallel_id.lower()}"
    return node


def wire(workflow, parallel_id: str, spec: dict, step_fns: dict) -> None:
    """One Parallel step's insides: a node per branch, fanned out from the
    Parallel step, and a join that waits for every branch."""
    branches = []
    for index, steps in enumerate(spec["branches"], start=1):
        node_id = branch_id(parallel_id, index)
        workflow.add_node(node_id, branch(parallel_id, index, [(s, step_fns[s]) for s in steps]))
        workflow.add_edge(parallel_id, node_id)
        branches.append(node_id)
    workflow.add_node(join_id(parallel_id), join(parallel_id, spec))
    workflow.add_edge(branches, join_id(parallel_id))
