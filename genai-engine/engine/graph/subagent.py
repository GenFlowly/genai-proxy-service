"""Child agent-loop runner — the engine behind the spawn_agent tool.

A subagent is NOT a new runtime: it is the same generator ⇄ TOOL_EXECUTOR loop
every agent graph runs, compiled once here as a static two-node workflow and
invoked with a fresh child state. That buys the two properties that make
delegation work:

  * Context isolation — the child starts from ONLY the delegated prompt (no
    parent conversation, no parent loop messages) and the parent receives one
    string back: the child's final answer. A child can burn 40 tool rounds of
    intermediate noise without any of it entering the parent's context.
  * Uniformity — the child goes through the same llm_node and tool_executor,
    so durable LLM steps, credential resolution, usage metering, budgets and
    compaction all apply unchanged at every depth.

Profiles (which tools, which persona/instruction, which model) are DATA — they
live in the TOOL_EXECUTOR node config's "subagents" list, exactly like Claude
Code's agent definitions live in editable files, with GENERAL_PROFILE as the
built-in default. The scratch filesystem namespace is shared down the tree, so
a child can leave files the parent then reads.

On the durable /runs path each child runs as its own DBOS child workflow
(subagent_run), so a round's children run concurrently there too: every LLM
step a child takes is memoized against the CHILD's workflow, never the
parent's, so concurrent children cannot interleave the parent's step order.
The parent records only the children's starts and results, in call order
(tool_executor's _ChildWorkflowOrder).

Import note: tool_executor imports this module lazily (inside the node
function), so the module-level imports here never form an import cycle.
runs.py imports it eagerly so subagent_run is registered before DBOS.launch()
(recovery looks a pending child up by that name).
"""
import asyncio
import logging

from langgraph.graph import END, StateGraph

from ports import durability
from content_logging import redact

from encoding_library.utils.paygo import PaygoRefusal
from graph.agent_names import AGENT_NAME_KEY, agent_name_of
from graph.credentials import provider_for_vendor, provider_label, resolve_credentials
from graph.entitlements import entitled_tools
from graph.model_capabilities import max_output_tokens
from graph.persisted_errors import error_text
from graph.state import RetrievalState
from graph_tools.base import UNAVAILABLE_TOOLS_KEY

logger = logging.getLogger(__name__)

_GENERATOR_ID = "subagent_generator"
_EXECUTOR_ID = "subagent_tools"

# Helpers never call helpers (as with Claude Code subagents): the root run is
# depth 0 and only it may spawn; its depth-1 children never get spawn_agent.
MAX_DEPTH = 1

# A helper never gets these, whatever its profile lists: delegation stays
# with the main agent, learned memories belong to the person's own turn, and
# only the main agent asks the person anything.
_HELPER_BLOCKED_TOOLS = frozenset({"spawn_agent", "search_memories", "ask_user"})

DEFAULT_SUBAGENT_TOOLS = [
    "search_knowledge_base", "web_search", "fs_write", "fs_read", "fs_list",
    "write_todos",
]

# The built-in default profile, always available (Claude Code's
# "general-purpose" analog). Customer-configured profiles extend, never
# replace, this one.
GENERAL_PROFILE = {
    "name": "general",
    "description": (
        "General-purpose agent for research and multi-step work over the "
        "knowledge base and the web. Use when no specialist profile fits."
    ),
    "tools": DEFAULT_SUBAGENT_TOOLS,
}

_DEFAULT_CHILD_MAX_ITERATIONS = 24
_DEFAULT_CHILD_MAX_TURN_TOKENS = 30_000

_DEFAULT_CHILD_HARNESS = (
    "You are a subagent working on one delegated task. Your final message is "
    "returned verbatim to the agent that delegated to you — it is NOT shown "
    "to the end user — so make it a complete, self-contained report of what "
    "you found or produced: the delegator sees nothing of your intermediate "
    "work. Be thorough in your research but distilled in your answer. If you "
    "cannot complete the task, say exactly what you tried and what is missing."
)

_child_graph = None


def _get_child_graph():
    """The compiled two-node child loop, built once per process. Imports are
    deferred to keep module import light and cycle-free."""
    global _child_graph
    if _child_graph is None:
        from graph.dynamic_graph import _make_condition_router
        from graph.nodes.llm_node import make_llm_node
        from graph.nodes.tool_executor import tool_executor

        builder = StateGraph(RetrievalState)
        builder.add_node(_GENERATOR_ID, make_llm_node("RESPONSE_GENERATOR", _GENERATOR_ID))
        builder.add_node(_EXECUTOR_ID, tool_executor(_EXECUTOR_ID))
        builder.set_entry_point(_GENERATOR_ID)
        builder.add_conditional_edges(
            _GENERATOR_ID,
            _make_condition_router(
                {"condition_type": "tool_route"},
                {"builtin": _EXECUTOR_ID, "caller": END, "none": END},
            ),
        )
        builder.add_edge(_EXECUTOR_ID, _GENERATOR_ID)
        _child_graph = builder.compile()
    return _child_graph


def resolve_profile(profiles: list | None, agent_type: str | None, implicit_general: bool = True) -> dict | None:
    """The configured profile named agent_type (no type: one named general);
    otherwise the built-in general profile for no/`general` type, unless the
    agent's helpers come from the library and it didn't list general; None
    for an unknown name (the tool reports it)."""
    wanted = agent_type or "general"
    for profile in profiles or []:
        if isinstance(profile, dict) and profile.get("name") == wanted:
            return profile
    if wanted == "general" and implicit_general:
        return GENERAL_PROFILE
    return None


def _profile_persona(profile: dict, customer_id: str | None) -> str | None:
    """The profile's persona text: inline `prompt` first, else its instruction
    record (same precedence instructions have elsewhere), if `customer_id` may
    use it."""
    persona = profile.get("prompt")
    if persona:
        return persona
    instruction_id = profile.get("instruction_id")
    if instruction_id:
        from graph.instruction_loader import get_instruction_text

        version = profile.get("instruction_version")
        return get_instruction_text(
            instruction_id, int(version) if version is not None else None, customer_id
        )
    return None


async def run_subagent(
    parent_state: RetrievalState, profile: dict, prompt: str, depth: int,
    child_slot=None,
) -> dict:
    """Run one child loop to completion.

    Returns {"content", "usage", "trace", "artifacts", "sources", "error",
    UNAVAILABLE_TOOLS_KEY} — never raises, so a failed child becomes an
    actionable tool result for the parent model rather than an aborted parent
    turn. "sources" is the child's accumulated tool_sources ({index, title,
    url} with CHILD-local indices); the spawn tool folds them into the
    parent's turn-global numbering. UNAVAILABLE_TOOLS_KEY carries the tools
    the child found unavailable, which stay unavailable for the parent.

    child_slot is given only on the durable /runs path: the child then runs
    as a DBOS child workflow, its start and its result taken in the turns the
    slot gives (call order across the round's children).
    """
    blocked = _HELPER_BLOCKED_TOOLS | set(parent_state.get("ask_before_tools") or [])
    tools = [t for t in (profile.get("tools") or DEFAULT_SUBAGENT_TOOLS) if t and t not in blocked]
    # A child is the same customer: it gets no tool the root couldn't bind.
    tools = entitled_tools(tools, parent_state.get("entitlements"))

    name = profile.get("name")
    parent_provider = parent_state["llm_provider"]
    provider = provider_for_vendor(profile.get("vendor") or "") or parent_provider
    model = profile.get("model") or (parent_state.get("llm_model") if provider == parent_provider else None)
    if provider != parent_provider:
        label = provider_label(provider)
        if not model:
            return _refused(f"The '{name}' helper runs on {label} but names no model. Do this task yourself.")
        try:
            keyed = bool(await asyncio.to_thread(resolve_credentials, parent_state["customer_id"], provider))
        except PaygoRefusal:
            keyed = False
        if not keyed:
            return _refused(
                f"No {label} key on this account, so the '{name}' helper can't run. "
                "Do this task yourself or use another helper."
            )

    max_rounds = int(profile.get("max_iterations") or _DEFAULT_CHILD_MAX_ITERATIONS)
    # A helper asks in the name of the agent that started it.
    agent_name = agent_name_of(parent_state.get("node_configs"))
    child_configs = {
        _GENERATOR_ID: {
            "output_key": "generated_response",
            "response_format": "text",
            "input_template": "{original_query}",
            "include_conversation_history": False,
            "harness_prompt": profile.get("harness_prompt") or _DEFAULT_CHILD_HARNESS,
            "max_turn_tokens": int(
                profile.get("max_turn_tokens") or _DEFAULT_CHILD_MAX_TURN_TOKENS
            ),
            "max_rounds": max_rounds,
        },
        _EXECUTOR_ID: {"tools": tools, **({AGENT_NAME_KEY: agent_name} if agent_name else {})},
    }

    parent_scratch = parent_state.get("scratch") or {}
    child_state: dict = {
        # Identity / metering — the child is the same tenant and request source.
        "customer_id": parent_state["customer_id"],
        "client": parent_state.get("client", ""),
        "data_type": parent_state.get("data_type", ""),
        "request_source": parent_state.get("request_source") or "conversation",
        "model_type": parent_state.get("model_type"),
        "model_name": parent_state.get("model_name"),
        # The delegated task IS the child's whole world: no parent history.
        "original_query": prompt,
        "rewritten_query": None,
        "needs_rewrite": False,
        "query_intent": None,
        "top_n": parent_state.get("top_n", 5),
        "search_params": parent_state.get("search_params") or {},
        "similarity_threshold": parent_state.get("similarity_threshold", 0.6),
        # A helper on another vendor resolves its own key (graph.credentials.credentials_for).
        "platform_key_id": parent_state.get("platform_key_id") if provider == parent_provider else None,
        "llm_provider": provider,
        "llm_model": model,
        "llm_max_tokens": _child_max_tokens(parent_state, provider, model),
        "conversation_history": [],
        "query_images": [],
        # Subagents start from the delegated task only; the root's attached
        # documents aren't re-fed into every child (mirrors query_images).
        "query_files": [],
        "tools": [],
        "tool_choice": None,
        "query_tool_results": [],
        "builtin_tools": tools,
        "loop_messages": [],
        "generated_artifacts": [],
        "tool_sources": [],
        "response_schema": None,
        "node_configs": child_configs,
        "request_system_prompt": await asyncio.to_thread(_profile_persona, profile, parent_state.get("customer_id")),
        "retrieval_results": [],
        "ranked_results": [],
        "web_search_results": [],
        "web_search_answer": None,
        "usage": {
            "input_tokens": 0, "output_tokens": 0, "total_tokens": 0,
            "cache_read_tokens": 0, "cache_creation_tokens": 0,
            "reasoning_tokens": 0,
        },
        "memory_enabled": False,  # learned user memories are the root agent's
        "entitlements": parent_state.get("entitlements"),
        "memories_block": None,
        "core_memories_block": None,
        "recalled_memories_block": None,
        "trace": [],
        # Share the parent's scratch-FS namespace so files flow down AND up
        # the agent tree (a child's report can say "details in fs://…"), and
        # the tools this turn already found unavailable, so a child never
        # calls a provider that has refused this account.
        "scratch": {
            key: parent_scratch[key]
            for key in ("fs_namespace", UNAVAILABLE_TOOLS_KEY)
            if parent_scratch.get(key)
        },
        "generated_response": None,
        "tool_calls": None,
        "error": None,
        "agent_depth": depth,
        "turn_id": parent_state.get("turn_id"),
        "turn_provider": parent_state.get("turn_provider") or parent_state.get("llm_provider"),
        "turn_model": parent_state.get("turn_model") or parent_state.get("llm_model"),
    }

    from graph.dynamic_graph import recursion_limit_for

    recursion_limit = recursion_limit_for(max_rounds, 2)
    logger.info(
        "Subagent '%s' START — depth=%d vendor=%s model=%s tools=%s prompt='%s'",
        name, depth, provider, model, tools, redact(prompt, 120),
    )
    if child_slot is not None:
        out = await _run_as_child_workflow(child_state, recursion_limit, name, child_slot)
    else:
        out = await _run_child_loop(child_state, recursion_limit, name)
    return {**out, "vendor": provider, "model": model}


# A helper's output limit when its model isn't the parent's and the price map
# doesn't know the model's own cap.
_FALLBACK_CHILD_MAX_TOKENS = 4096


def _child_max_tokens(parent_state: dict, provider: str, model: str | None) -> int | None:
    """The parent's output limit was resolved for the parent's model. A helper
    on the same model keeps it; on another model it takes that model's own cap,
    never more than the parent's."""
    parent_tokens = parent_state.get("llm_max_tokens")
    if provider == parent_state.get("llm_provider") and model == parent_state.get("llm_model"):
        return parent_tokens
    cap = max_output_tokens(provider, model) or _FALLBACK_CHILD_MAX_TOKENS
    return min(cap, parent_tokens) if parent_tokens else cap


def _refused(message: str) -> dict:
    """A helper that can't start: `message` goes to the parent as the tool
    result, word for word."""
    logger.warning("Subagent refused — %s", message)
    return {"content": "", "usage": None, "trace": [], "artifacts": [], "sources": [],
            "error": message, "refusal": message}


def _failed(e: BaseException) -> dict:
    return {
        "content": "",
        "usage": None,
        "trace": [],
        "artifacts": [],
        "sources": [],
        "error": error_text(e),
    }


async def _run_child_loop(child_state: dict, recursion_limit: int, name) -> dict:
    """The child loop itself — inline on /retrieve, the body of the
    subagent_run workflow on /runs."""
    try:
        result = await _get_child_graph().ainvoke(
            child_state, config={"recursion_limit": recursion_limit}
        )
    except Exception as e:
        logger.error("Subagent '%s' FAILED — %s", name, e, exc_info=True)
        return _failed(e)
    logger.info(
        "Subagent '%s' END — usage=%s", name, result.get("usage"),
    )
    return {
        "content": result.get("generated_response") or "",
        "usage": result.get("usage"),
        "trace": result.get("trace") or [],
        "artifacts": result.get("generated_artifacts") or [],
        "sources": result.get("tool_sources") or [],
        "error": result.get("error"),
        UNAVAILABLE_TOOLS_KEY: (result.get("scratch") or {}).get(UNAVAILABLE_TOOLS_KEY) or {},
    }


async def _run_as_child_workflow(child_state: dict, recursion_limit: int, name, child_slot) -> dict:
    """Run the child as a DBOS child workflow of the current run.

    The parent records the start and the result under its own step counter
    (the child's workflow id derives from it), so both happen in the turns
    the slot gives — the same order on every execution. A crash/redeploy
    therefore replays the same child ids: a finished child returns its
    recorded result, an unfinished one is resumed by DBOS recovery, and none
    of its LLM calls is billed twice. Stop cancels the children with the run
    (routes/runs.py cancel_children=True)."""
    from dbos import DBOS

    try:
        async with child_slot.start():
            handle = await DBOS.start_workflow_async(
                _subagent_workflow, child_state, recursion_limit, name
            )
        async with child_slot.result():
            return await handle.get_result()
    except Exception as e:
        logger.error("Subagent '%s' FAILED — %s", name, e, exc_info=True)
        return _failed(e)


if durability.dbos_constructed():
    from dbos import DBOS

    @DBOS.workflow(name="subagent_run", max_recovery_attempts=durability.RECOVERY_ATTEMPTS)
    async def _subagent_workflow(child_state: dict, recursion_limit: int, name) -> dict:
        from ports import partition

        partition.set(child_state.get("customer_id"))
        return await _run_child_loop(child_state, recursion_limit, name)
else:
    _subagent_workflow = None
