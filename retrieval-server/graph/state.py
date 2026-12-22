from typing import TypedDict, Optional, Annotated

from graph.token_usage import EXTRA, add_extra, add_usage


def _merge_scratch(current: dict, update: dict) -> dict:
    """Last-writer-wins merge for the free-form scratch channel."""
    return {**(current or {}), **(update or {})}


def _append_list(current: list, update: list) -> list:
    return (current or []) + (update or [])


def merge_by_model(current: dict | None, update: dict | None) -> dict:
    """Sums two `by_model` maps ("provider/model" -> token buckets)."""
    merged = {key: dict(buckets) for key, buckets in (current or {}).items()}
    for key, buckets in (update or {}).items():
        into = merged.setdefault(key, {})
        for bucket, n in buckets.items():
            into[bucket] = add_extra(into.get(bucket), n) if bucket == EXTRA else into.get(bucket, 0) + n
    return merged


def _merge_usage(current: dict, update: dict) -> dict:
    """The run's token totals. `by_model` holds the part of them spent on a
    model other than the turn's (a helper, a For each vendor, a step's own
    model), so the proxy prices it at that model's rates."""
    merged = add_usage(current, update)
    by_model = merge_by_model(current.get("by_model"), update.get("by_model"))
    return {**merged, "by_model": by_model} if by_model else merged


class RetrievalState(TypedDict):
    # Identity
    customer_id: str
    client: str
    data_type: str
    # What the LLM calls in this run serve — "conversation" for user chat, a
    # RequestType (conversation_title, instruction_persona, memory_extraction,
    # ...) for internal generations. Metric dimension (`source`) on
    # llm_request_total; bounded set, forwarded from the proxy.
    request_source: str

    # Embedding model
    model_type: Optional[str]
    model_name: Optional[str]

    # Query
    original_query: str
    rewritten_query: Optional[str]
    needs_rewrite: bool
    query_intent: Optional[str]

    # Search params
    top_n: int
    search_params: dict
    similarity_threshold: float

    # LLM config — credentials forwarded from genai-proxy-service, provider selected per request
    # keys: openai_api_key, anthropic_api_key, gemini_api_key, ...
    # Set on the stateless /retrieve path (creds supplied in the request). The
    # durable /runs path deliberately LEAVES THIS UNSET so no secret is ever
    # checkpointed; nodes then resolve creds from DynamoDB by customer_id via
    # graph.credentials.credentials_for(state).
    llm_credentials: dict
    # The proxy's SystemApiKeys row of a platform key the turn runs on (an id,
    # never the key); see graph.credentials.platform_key_credentials.
    platform_key_id: Optional[str]
    llm_provider: str      # "openai" | "anthropic" | "gemini"
    llm_model: Optional[str]  # model name forwarded from request (e.g. "gpt-4o", "claude-sonnet-4-6")
    llm_max_tokens: Optional[int]  # max tokens for generation, defaults to 4096
    # End user's per-request reasoning depth (RetrieveRequest.thinking_level).
    # Response generators prefer it over their node config's thinking_level —
    # the same precedence the request's model already has there; pipeline
    # nodes keep their node-level setting.
    request_thinking_level: Optional[str]
    conversation_history: list  # prior + current turns: [{role, content, images?}, ...]

    # Images attached to the current-turn query: [{s3_key, media_type}, ...].
    # Only the response-generator node sends them to the LLM (retrieval/ranking
    # nodes stay text-only).
    query_images: list

    # Documents (PDFs) attached to the current-turn query:
    # [{s3_key, media_type, filename}, ...]. Only the response-generator node
    # feeds them to the model — natively (document block), as page images, or as
    # extracted text, per the model's capabilities (graph/pdf_input.py).
    query_files: list

    # Caller-defined tools: [{name, description, parameters}, ...]. Bound only to
    # the response-generator node (text format); other nodes never see them.
    tools: list
    tool_choice: Optional[str]
    # Current-turn tool results: [{tool_call_id, content}, ...] — become
    # ToolMessages directly after the assistant turn that made the calls.
    query_tool_results: list

    # Built-in tool names (graph_tools registry) enabled for this request —
    # derived from the graph's TOOL_EXECUTOR node config. The response
    # generator binds their specs alongside caller-defined tools; the
    # TOOL_EXECUTOR node executes their calls in-graph.
    builtin_tools: list
    # What an answering step without its own `tools` list binds: the tools the
    # graph's Tools steps enable, never another step's own list.
    answer_tools: list

    # In-graph agent-loop turns for the CURRENT request, appended after the
    # current user message on each generator run:
    #   {role: "assistant", content, tool_calls} — the turn that made the calls
    #   {role: "tool", tool_call_id, content}    — each executed result
    # Written by the TOOL_EXECUTOR node; distinct from query_tool_results,
    # which replays caller-executed results from the previous API request.
    loop_messages: Annotated[list, _append_list]

    # Files produced by built-in tools this request: [{artifact_id, key,
    # media_type, filename, size_bytes}, ...]. The proxy server persists them
    # as attachments on the assistant message.
    generated_artifacts: Annotated[list, _append_list]

    # Citable sources any built-in tool grounded its results in this request:
    # [{index, title, url, origin, ref?}, ...] with a turn-global 1-based index. The
    # TOOL_EXECUTOR node owns numbering and writes the FULL accumulated snapshot
    # each round (plain overwrite, NOT an append reducer) so the streaming layer
    # can emit the complete set as one `web_sources` event and the inline [n]
    # markers in the answer line up with it. Distinct from web_search_results,
    # which the legacy WEB_SEARCH *node* writes for graphs still using it.
    tool_sources: list

    # JSON Schema the response generator's output must conform to (structured
    # output). Only the response-generator node honors it; mutually exclusive
    # with tools. None → free-text generation.
    response_schema: Optional[dict]

    # Per-node config loaded from DDB CustomerGraphNodes.config. Keyed by
    # nodeId (each node instance has its own config — the same nodeType can
    # appear many times with different purposes) with a nodeType-keyed entry
    # kept as fallback for the static fallback/voice graphs.
    node_configs: dict  # e.g. {"NOD123…": {"system_prompt": "...", "model_override": "gpt-4o"}}

    # Customer instruction forwarded from genai-proxy-server (fetched via instructionId/instructionVersion).
    # When set, overrides the RESPONSE_GENERATOR node's configured system_prompt.
    request_system_prompt: Optional[str]

    # Working data
    retrieval_results: list
    ranked_results: list
    # Written by the WEB_SEARCH node: [{title, url, content, score}, ...] plus
    # Tavily's optional synthesized answer. Injected into prompts via the
    # {web_context} template variable.
    web_search_results: list
    web_search_answer: Optional[str]

    # Token usage accumulated across all LLM-calling nodes
    usage: Annotated[dict, _merge_usage]

    # Governance decision from the proxy server: MEMORY nodes may inject the
    # customer's learned memories (request consent AND account setting).
    memory_enabled: bool

    # MemoryContext as a dict (project_id, conversation_id,
    # response_message_id, turn_started_at), or None when memory is off or the
    # caller isn't a conversation turn. Scopes which memories apply and keys
    # the usage log.
    memory_context: Optional[dict]

    # The customer's Entitlements as a dict, or None when the caller sent
    # none (see graph.entitlements). Gates the tools bound and EPISODIC recall.
    entitlements: Optional[dict]

    # The request's ContextWindow as a dict (conversation_id,
    # exclude_message_ids, turns, authors, pinned_turn), or None when the run
    # isn't a conversation turn. Knowledge search leaves the excluded replies
    # out and scopes "this_conversation" by it; read_conversation_turn
    # resolves T-numbers through its turns.
    context_window: Optional[dict]

    # Written by the MEMORY node: the rendered "what you know about this user"
    # block (both sections), and its two parts. The response-generating nodes
    # append the CORE part to their persona and send the per-message recalled
    # part with the current message, so the cached prefix stays the same from
    # turn to turn. A checkpoint from before the split has memories_block only.
    memories_block: Optional[str]
    core_memories_block: Optional[str]
    recalled_memories_block: Optional[str]

    # Execution facts per node run, appended by the nodes: LLM nodes record
    # {node, prompt, response} excerpts, the tool executor its per-call
    # breakdown. The activity recorder reads the newest entry of each node's
    # output into the activity log.
    trace: Annotated[list, _append_list]

    # Tool rounds taken so far, per LLM step ({node id: n}): each call of a
    # step that runs the in-graph tool loop is one round, capped by the
    # graph's maxIterations (see llm_node.round_line).
    rounds: Annotated[dict, _merge_scratch]

    # Free-form state: node outputs whose output_key is not a first-class
    # field above land here ({key: value}), readable from any later node's
    # templates ({key}) and usable as conditional-edge condition keys. The
    # reducer merges writes so parallel/sequential nodes accumulate keys.
    scratch: Annotated[dict, _merge_scratch]

    # Output
    generated_response: Optional[str]
    # Tool calls the response generator's model made: [{id, name, args}, ...].
    # Returned to the caller, who executes them and continues via tool_results.
    tool_calls: Optional[list]
    # The LLM step whose tool_calls these are (its node id); the Tools step
    # files the exchange under it, so each step keeps its own history.
    tool_step: Optional[str]
    # Inside a For each branch: "<for each id>#<item index>". Keys the branch's
    # reserved durable step ids (graph/for_each.py).
    branch_key: Optional[str]
    error: Optional[str]

    # Cycle termination signal — written by RESPONSE_GENERATOR_WITH_REFLECTION.
    # True means the node decided it needs more context and the graph should loop back.
    # Must always be explicitly set to False to exit a cycle safely.
    needs_more_context: Optional[bool]

    # Subagent nesting depth: 0 for a root run, incremented per spawn_agent
    # level. The spawn tool refuses beyond graph.subagent.MAX_DEPTH.
    agent_depth: int

    # The user message this run answers (RetrieveRequest.turn_id), shared by
    # the parallel per-model runs of one turn and inherited by their subagents.
    # None disables cross-run lookup sharing (graph.lookup_pool).
    turn_id: Optional[str]
    # The Mac app that started the run (RunRequest.runner_id), which runs its
    # Coding agent steps, and the permission level they start from
    # (RunRequest.coding_preference). None for runs started anywhere else.
    runner_id: Optional[str]
    coding_preference: Optional[dict]
    # How many times each Coding agent step has finished this run: names the
    # job of its next run, so a resumed step finds its own job again.
    coding_runs: Annotated[dict, _merge_scratch]
    # The vendor and model the turn is priced at, when this state isn't the
    # turn's own (a helper's run); unset, they are llm_provider / llm_model.
    turn_provider: Optional[str]
    turn_model: Optional[str]
