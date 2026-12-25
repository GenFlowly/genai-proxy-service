import hashlib
import json
import logging
from typing import Any

from langgraph.graph import END, StateGraph

from graph import for_each, loop, node_types, parallel, route
from graph.bounded_cache import BoundedCache
from graph.nodes import approval
from graph.nodes.coding_agent import coding_agent
from graph.nodes.human_input import human_input
from graph.nodes.llm_node import DEFAULT_MAX_ROUNDS, make_llm_node
from graph.nodes.memory import memory
from graph.nodes.tool_executor import tool_executor
from graph.state import RetrievalState

logger = logging.getLogger(__name__)

_CACHE_MAX_SIZE = 128

# customer_id -> (graph_identity, compiled_graph, max_iterations). The identity
# is (graphId, latestVersion, digest of the record and steps): a mismatch means
# the customer's resolved graph changed (edit, fork, or a new System publish)
# and forces a rebuild. No TTL —
# identity mismatch is the refresh trigger; the bound alone caps memory.
_graph_cache = BoundedCache(_CACHE_MAX_SIZE)

# Same shape/keying as _graph_cache but holds the checkpointer-bound (durable)
# compilation used by the /runs path — kept separate so durable and stateless
# graphs for the same customer coexist instead of evicting each other.
_durable_graph_cache = BoundedCache(_CACHE_MAX_SIZE)

# Max rounds of each tool-calling step when the graph record sets no maxIterations.
_DEFAULT_MAX_ITERATIONS = DEFAULT_MAX_ROUNDS


def _make_condition_router(condition: dict, routes: dict[str, str]):
    """
    Return a routing function for a conditional edge.

    condition fields:
      condition_key   (str)  — state field to evaluate; first-class state
                               fields are checked first, then the free-form
                               scratch channel (custom node output_keys)
      condition_type  (str)  — "bool" (default) | "list_empty" | "value" | "tool_route" | "rules"
        "bool"       : routes["true"] when the field is truthy, else routes["false"]
        "list_empty" : routes["true"] when the field is an empty list or None
        "value"      : the field's value (as a string) is matched against the
                       route labels; "__default__" is the fallback route
        "tool_route" : inspects state["tool_calls"] — routes["builtin"] when any
                       call names a tool enabled for THIS request
                       (state["builtin_tools"]), routes["caller"] when only
                       caller-defined calls exist, routes["none"] when there
                       are no calls (condition_key is ignored)
        "rules"      : the path the edge's Route step chose (graph.route),
                       read from scratch; "__default__" is Otherwise
                       (condition_key is ignored)
        "approval"   : the person's decision at the edge's Approval step:
                       routes["approved"], routes["changes"] (back to its Send
                       back step) or routes["not_approved"], which also takes
                       Ask for changes when the edge has no "changes" route
                       (condition_key is ignored)
    """
    ctype = condition.get("condition_type", "bool")
    # tool_route, rules and approval ignore condition_key, so don't require one —
    # demanding it here made an otherwise valid edge raise at graph-build time.
    key = condition["condition_key"] if ctype not in ("tool_route", route.RULES, approval.CONDITION) else None

    def router(state: RetrievalState) -> str:
        if ctype == approval.CONDITION:
            label = approval.decision_of(state, condition.get("from") or "")
            return routes.get(label) or routes.get(approval.NOT_APPROVED) or END
        if ctype == route.RULES:
            chosen = (state.get("scratch") or {}).get(route.result_key(condition.get("from") or ""))
            return route.target(routes, chosen)
        if ctype == "tool_route":
            calls = state.get("tool_calls") or []
            # Availability is a property of the REQUEST, not the process: a
            # name counts as in-graph only when it is enabled for this run.
            # Reading state (rather than a module-global registry) is what
            # lets per-customer tools route correctly.
            enabled = set(state.get("builtin_tools") or [])
            if any(c.get("name", "") in enabled for c in calls):
                label = "builtin"
            else:
                label = "caller" if calls else "none"
            return (
                routes.get(label)
                or routes.get("__default__")
                or next(iter(routes.values()))
            )
        val = state.get(key, state.get("scratch", {}).get(key))
        if ctype == "value":
            label = "" if val is None else str(val)
            return (
                routes.get(label)
                or routes.get("__default__")
                or next(iter(routes.values()))
            )
        if ctype == "list_empty":
            triggered = not val
        else:
            triggered = bool(val)
        result = "true" if triggered else "false"
        return routes.get(result, next(iter(routes.values())))

    return router


def recursion_limit_for(max_rounds: int, node_count: int) -> int:
    """LangGraph's recursion_limit for a graph whose tool-calling steps take
    at most max_rounds rounds each. It counts every superstep, and a round is
    two (the step, then its tools), so this bound sits above anything the
    round caps allow: the caps end a run, never the recursion error."""
    return (node_count + 1) * (2 * max_rounds + 1)


def _build_node_fn(node_type: str, node_id: str, max_rounds: int, parallel_spec: dict | None = None,
                   config: dict | None = None, approval_spec: dict | None = None):
    # Knowledge and web search are model-triggered tools bound by
    # TOOL_EXECUTOR, so RETRIEVAL / WEB_SEARCH / RESPONSE_GENERATOR_WITH_REFLECTION
    # are not node types. A stored node of such a type still runs, as an LLM
    # step (node_kind logs it); only new nodes of these types are refused.
    kind = node_types.node_kind(node_type, node_id)
    if kind == node_types.MEMORY:
        return memory(node_id)
    if kind == node_types.TOOLS:
        return tool_executor(node_id)
    if kind == node_types.HUMAN_INPUT:
        return human_input(node_id)
    if kind == node_types.APPROVAL:
        return approval.node(node_id, approval_spec or approval.EMPTY_SPEC)
    if kind == node_types.CODING:
        return coding_agent(node_id)
    if kind in (node_types.PARALLEL, node_types.FOR_EACH, node_types.LOOP):
        return parallel.passthrough(node_id, parallel_spec)
    if kind == node_types.ROUTE:
        return route.node(node_id, (config or {}).get("paths"))
    return make_llm_node(node_type, node_id, max_rounds=max_rounds)


def _build_workflow(graph_record: dict, nodes: list[dict]) -> tuple[StateGraph, int]:
    """
    Assemble the (uncompiled) LangGraph StateGraph from graph_record + nodes
    loaded from DDB, returning (workflow, recursion_limit). Shared by the
    stateless and durable compile variants so the graph topology is defined once.

    The graph record's maxIterations (default 10) is the max rounds of each
    tool-calling step that sets no max_rounds of its own; the returned
    recursion limit is derived from the most rounds any step takes.
    """
    node_map: dict[str, str] = {n["nodeId"]: n["nodeType"] for n in nodes}
    max_rounds = int(graph_record.get("maxIterations") or _DEFAULT_MAX_ITERATIONS)
    parallels = parallel.specs(nodes)
    for_eaches = for_each.specs(nodes)
    loops = loop.specs(nodes)
    approvals_ = approval.specs(nodes)
    configs = {n["nodeId"]: for_each.config_of(n) for n in nodes}
    # A step's own max_rounds can go past the graph's, so the limit allows the
    # most rounds any LLM step takes. A Loop step's passes count once each
    # toward it, and each Approval round after the first can run the whole
    # graph once more.
    most_rounds = max([max_rounds, *(int(configs[n["nodeId"]].get("max_rounds") or 0) for n in nodes
                                     if node_types.NODE_KINDS.get(n["nodeType"], node_types.LLM) == node_types.LLM)])
    per_pass = recursion_limit_for(most_rounds, len(nodes) + len(parallels))
    max_iterations = per_pass + sum(spec["maxPasses"] for spec in loops.values()) + per_pass * sum(
        approval.ROUNDS_LIMIT - 1 for spec in approvals_.values() if spec["send_back"])
    in_branch = {step for spec in parallels.values() for branch in spec["branches"] for step in branch}
    in_branch |= {step for spec in [*for_eaches.values(), *loops.values()] for step in spec["steps"]}
    branch_fns = {}

    workflow = StateGraph(RetrievalState)

    for node_id, node_type in node_map.items():
        if node_id in for_eaches or node_id in loops:
            node_types.node_kind(node_type, node_id)
            continue  # added below, once its steps are built
        fn = _build_node_fn(node_type, node_id, max_rounds, parallels.get(node_id), configs.get(node_id),
                            approvals_.get(node_id))
        if node_id in in_branch:
            branch_fns[node_id] = fn  # run by its branch's node (graph.parallel)
        else:
            workflow.add_node(node_id, fn)

    workflow.set_entry_point(graph_record["entryPoint"])

    edges_data = graph_record.get("edges", "{}")
    if isinstance(edges_data, str):
        edges_data = json.loads(edges_data)

    # A Parallel step's own edges leave from its join, once every branch is done.
    def source(node_id: str) -> str:
        return parallel.join_id(node_id) if node_id in parallels else node_id

    for edge in edges_data.get("edges", []):
        to_node = END if edge["to"] == "__end__" else edge["to"]
        workflow.add_edge(source(edge["from"]), to_node)

    for cond in edges_data.get("conditional_edges", []):
        routes = cond["routes"]
        resolved_routes = {k: (END if v == "__end__" else v) for k, v in routes.items()}
        router_fn = _make_condition_router(cond, resolved_routes)
        # No path_map — router already returns the resolved destination (node ID or END)
        workflow.add_conditional_edges(source(cond["from"]), router_fn)

    for pid, spec in parallels.items():
        parallel.wire(workflow, pid, spec, branch_fns)
    for fid, spec in for_eaches.items():
        workflow.add_node(fid, _for_each_node(fid, spec, branch_fns, node_map, configs, max_rounds))
    for lid, spec in loops.items():
        workflow.add_node(lid, _loop_node(lid, spec, branch_fns, node_map, configs, max_rounds))

    return workflow, max_iterations


def _steps_graph(owner: str, steps: list[str], step_fns: dict, node_map: dict):
    """The steps a For each or Loop step runs, as a graph of their own: each
    in order, an LLM step looping through a hidden Tools step while it calls
    tools. No checkpointer: it runs inside its owner's node (For each
    branches side by side), and a durable run replays its LLM calls instead."""
    graph = StateGraph(RetrievalState)
    for i, step in enumerate(steps):
        graph.add_node(step, step_fns[step])
        after = steps[i + 1] if i + 1 < len(steps) else END
        if node_types.node_kind(node_map[step], step) == node_types.LLM:
            tools = for_each.tools_id(owner, step)
            graph.add_node(tools, tool_executor(tools))
            graph.add_conditional_edges(step, _make_condition_router(
                {"condition_type": "tool_route"}, {"builtin": tools, "caller": after, "none": after}))
            graph.add_edge(tools, step)
        else:
            graph.add_edge(step, after)
    graph.set_entry_point(steps[0])
    return graph.compile(checkpointer=False)


def _for_each_node(fid: str, spec: dict, step_fns: dict, node_map: dict, configs: dict, max_rounds: int):
    steps = spec["steps"]
    rounds = max(int(configs.get(step, {}).get("max_rounds") or max_rounds) for step in steps)
    return for_each.node(fid, spec, _steps_graph(fid, steps, step_fns, node_map), calls_per_step=rounds + 2,
                         recursion_limit=recursion_limit_for(rounds, len(steps)))


def _loop_node(lid: str, spec: dict, step_fns: dict, node_map: dict, configs: dict, max_rounds: int):
    steps = spec["steps"]
    rounds = max(int(configs.get(step, {}).get("max_rounds") or max_rounds) for step in steps)
    return loop.node(lid, spec, _steps_graph(lid, steps, step_fns, node_map),
                     recursion_limit=recursion_limit_for(rounds, len(steps)))


def build_graph_for_customer(graph_record: dict, nodes: list[dict]):
    """Compile the stateless graph (no checkpointer) for the /retrieve fast path."""
    workflow, max_iterations = _build_workflow(graph_record, nodes)
    compiled = workflow.compile()
    logger.info(
        "Built graph=%s with %d nodes, max_iterations=%d",
        graph_record.get("graphId"), len(nodes), max_iterations,
    )
    return compiled, max_iterations


def build_durable_graph_for_customer(graph_record: dict, nodes: list[dict], checkpointer):
    """Compile the durable graph — same topology, bound to the Postgres
    checkpointer so every super-step is persisted and the run can resume after a
    crash/redeploy. Used only by the /runs path; requires a thread_id per call."""
    workflow, max_iterations = _build_workflow(graph_record, nodes)
    compiled = workflow.compile(checkpointer=checkpointer)
    logger.info(
        "Built DURABLE graph=%s with %d nodes, max_iterations=%d",
        graph_record.get("graphId"), len(nodes), max_iterations,
    )
    return compiled, max_iterations


def _identity(graph_record: dict, nodes: list[dict]) -> tuple:
    """What a cached compilation was built from: the graph and its version, and a
    digest of the record and its steps, so an edit that keeps the version (a Code
    agent the Mac app holds, edited in place) builds again too."""
    digest = hashlib.sha256(json.dumps([graph_record, nodes], sort_keys=True, default=str).encode()).hexdigest()
    return graph_record.get("graphId"), int(graph_record.get("latestVersion") or 0), digest


def get_or_build_graph(customer_id: str, graph_record: dict, nodes: list[dict]) -> tuple[Any, int]:
    """Return (compiled_graph, max_iterations), building and caching if needed."""
    identity = _identity(graph_record, nodes)
    cached = _graph_cache.get(customer_id)
    if cached is None or cached[0] != identity:
        compiled, max_iterations = build_graph_for_customer(graph_record, nodes)
        _graph_cache.set(customer_id, (identity, compiled, max_iterations))
        return compiled, max_iterations
    return cached[1], cached[2]


def get_or_build_durable_graph(
    customer_id: str, graph_record: dict, nodes: list[dict], checkpointer
) -> tuple[Any, int]:
    """Like get_or_build_graph but returns the checkpointer-bound variant, cached
    separately so the durable and stateless compilations don't evict each other.
    The checkpointer is the process singleton (durable_runtime), stable across
    calls, so it isn't part of the cache key."""
    identity = _identity(graph_record, nodes)
    cached = _durable_graph_cache.get(customer_id)
    if cached is None or cached[0] != identity:
        compiled, max_iterations = build_durable_graph_for_customer(graph_record, nodes, checkpointer)
        _durable_graph_cache.set(customer_id, (identity, compiled, max_iterations))
        return compiled, max_iterations
    return cached[1], cached[2]


def invalidate_graph_cache(customer_id: str) -> None:
    """Force rebuild on next request (e.g. after user edits their graph)."""
    _graph_cache.pop(customer_id, None)
    _durable_graph_cache.pop(customer_id, None)
