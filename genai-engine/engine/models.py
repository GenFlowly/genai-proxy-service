from typing import Optional
from pydantic import BaseModel


class ImageRef(BaseModel):
    """Reference to an image in the attachments S3 bucket; bytes are fetched at LLM-call time."""
    s3_key: str
    media_type: str


class FileRef(BaseModel):
    """Reference to a non-image document (PDF today) in the attachments S3
    bucket; bytes are fetched at LLM-call time and fed to the model as a native
    document block, page images, or extracted text depending on the model's
    capabilities. `filename` names the document in prompts and error messages."""
    s3_key: str
    media_type: str
    filename: Optional[str] = None


class ToolDefinition(BaseModel):
    """
    Caller-defined tool the LLM may call. Two flavors:
    - Function tool (type=None): `parameters` is a JSON Schema object; works on all vendors.
    - Native Anthropic tool (type set, e.g. "computer_20250124"): passed through
      untranslated with `options` (e.g. display_width_px) merged in; Claude only.
    """
    name: str
    description: str = ""
    parameters: dict = {}
    type: Optional[str] = None
    options: dict = {}


class ToolResultImage(BaseModel):
    """Image in a tool result (e.g. a computer-use screenshot). Exactly one of
    data (base64) or s3_key should be set; omitted marks a stripped historical image."""
    data: Optional[str] = None
    s3_key: Optional[str] = None
    media_type: str = "image/png"
    omitted: bool = False


class ToolResult(BaseModel):
    """Result of a tool call the caller executed, sent back to continue the turn."""
    tool_call_id: str
    content: str
    images: list[ToolResultImage] = []


class RawData(BaseModel):
    query_data: str
    top_n: int = 3
    search_params: dict = {"metric_type": "COSINE", "params": {"nprobe": 10}}
    similarity_threshold: float = 0.6
    # Images attached to the current-turn query
    images: list[ImageRef] = []
    # Non-image documents (PDFs) attached to the current-turn query
    files: list[FileRef] = []


class ConversationMessage(BaseModel):
    role: str
    content: str
    images: list[ImageRef] = []
    # Documents (PDFs) the user attached on this turn; replayed as a lightweight
    # note on later turns rather than re-sent in full.
    files: list[FileRef] = []
    # Assistant turns: tool calls the model made — [{id, name, args}, ...]
    tool_calls: Optional[list] = None
    # User turns: results for the preceding assistant turn's tool calls
    tool_results: Optional[list] = None
    # Assistant turns, from what the proxy stored for the reply: the sources
    # its [n] markers cite ({index, title, url, origin}), the files its tools
    # produced and the tool calls it ran ({name, query?}). Replayed as the
    # record that leads the next user turn (graph/reply_footer.py).
    sources: list[dict] = []
    file_names: list[str] = []
    tools_run: list[dict] = []


class ExecuteAgentGraphRequest(BaseModel):
    """
    Run a specific agent graph (by graphId, any owner) through the LangGraph
    runtime for an internal generation (titles, personas, …). Unifies request
    agents with the customer-chat pipeline: the proxy server picks the
    provider/credentials (with its own failover) and reads the final state's
    generated_response.
    """
    graph_id: str
    customer_id: str
    client: str = "internal"
    # Purpose label for metrics (llm_request_total{source=...}): the proxy's
    # RequestType lowercased (conversation_title, instruction_persona, ...).
    request_source: str = "internal"
    # Rendered into every node's system_prompt/input_template as {name}
    # placeholders BEFORE execution (the LangGraph state schema is fixed, so
    # variables cannot ride through state).
    variables: dict[str, str] = {}
    # Never a key: keys are resolved by customer_id / platform_key_id
    # (graph.credentials.credentials_for), and the routes refuse a body that
    # carries one with BODY_KEY_NOT_ACCEPTED (UA-509).
    llm_credentials: dict = {}
    # The proxy's SystemApiKeys row the turn runs on, when it is a platform key.
    platform_key_id: Optional[str] = None
    llm_provider: str = "openai"
    llm_model: Optional[str] = None
    llm_max_tokens: int = 4096
    # Embedding config for RETRIEVAL nodes in the graph
    model_type: Optional[str] = None
    model_name: Optional[str] = None
    top_n: int = 3
    # JSON Schema for vendor-enforced structured output on the response node
    response_schema: Optional[dict] = None
    # Governance decision from the proxy server: MEMORY nodes may inject
    # learned user memories (request consent AND account setting).
    memory_enabled: bool = False
    # Run as a DBOS durable workflow when the durable runtime is up: LLM calls
    # become exactly-once steps with transient retry; keys are resolved by id
    # on both paths. With the runtime down/unconfigured, execution degrades to
    # the plain in-process path (fail-safe, same convention as /runs).
    durable: bool = False


class MemoryContext(BaseModel):
    """Where, and for which reply, memories are used (the proxy's
    MemoryContext). The MEMORY node applies Profile memories plus
    project_id's only, and keys the usage log it writes by
    response_message_id and turn_started_at, so a retried or failed-over call
    for the same reply counts each memory once."""
    project_id: Optional[str] = None
    conversation_id: str
    response_message_id: str
    turn_started_at: str


class TurnIds(BaseModel):
    """The messages of one turn: the user message and the reply the branch
    continued from."""
    user: str
    reply: str


class ContextWindow(BaseModel):
    """What the proxy tells the run about the thread it sent (the proxy's
    ContextWindowPayload). exclude_message_ids are the assistant replies sent
    verbatim plus the messages they were forked from: knowledge search drops
    hits of those exchanges, since the model already has them. With a pinned
    snapshot, turns maps each T-number the snapshot and the verbatim turns
    cover to its messages (read_conversation_turn resolves through it) and
    authors are the customers who wrote them."""
    conversation_id: str
    exclude_message_ids: list[str] = []
    turns: dict[str, TurnIds] = {}
    authors: list[str] = []
    pinned_turn: Optional[int] = None


class Entitlements(BaseModel):
    """What the customer's stored credentials make possible (the proxy's
    CustomerEntitlements). Tools that need a setting the customer lacks are
    never bound, so the model can't call them."""
    is_vector_db_storing_enabled: bool = False
    is_embedding_creation_enabled: bool = False
    is_web_search_enabled: bool = False


class CodingInstruction(BaseModel):
    """An instruction as a coding job carries it (desktop-app/src/runner/job.ts, Job.instructions)."""
    id: str
    name: Optional[str] = None
    version: str
    text: str


class RetrieveRequest(BaseModel):
    customer_id: str
    client: str
    data_type: str
    # Purpose label for metrics (llm_request_total{source=...}): "conversation"
    # for user chat; internal utility generations override it.
    request_source: str = "conversation"
    raw_data: RawData
    # Never a key: keys are resolved by customer_id / platform_key_id
    # (graph.credentials.credentials_for), and the routes refuse a body that
    # carries one with BODY_KEY_NOT_ACCEPTED (UA-509).
    llm_credentials: dict = {}
    llm_provider: str = "openai"
    llm_model: Optional[str] = None
    llm_max_tokens: int = 4096
    conversation_history: list[ConversationMessage] = []
    model_type: Optional[str] = None
    model_name: Optional[str] = None
    system_prompt: Optional[str] = None
    stream: bool = False
    # False → skip the customer's agent graph entirely and generate directly
    # from the LLM (no retrieval, no intermediate nodes).
    agentic: bool = True
    # Caller-defined tools, bound to the response generator across all vendors
    tools: list[ToolDefinition] = []
    # "auto" (default), "required"/"any", or a specific tool name
    tool_choice: Optional[str] = None
    # Results for the previous assistant message's tool calls (current turn)
    tool_results: list[ToolResult] = []
    # JSON Schema the response generator's output must conform to. Enforced via
    # each vendor's native structured-output mechanism (LangChain
    # with_structured_output), so the response is guaranteed-parseable JSON.
    # Mutually exclusive with `tools`. generated_response carries the JSON as a
    # string; streaming emits it as a single content chunk when generation ends.
    response_schema: Optional[dict] = None
    # Governance decision from the proxy server: MEMORY nodes may inject
    # learned user memories (request consent AND account setting).
    memory_enabled: bool = False
    # Sent with memory_enabled: the conversation's project and the reply, for
    # memory scoping and the usage log.
    memory_context: Optional[MemoryContext] = None
    # Explicit agent graph to run instead of the customer's default. The proxy
    # validates access (own-or-System) before sending; ownership is re-checked
    # here as defense in depth. None → default resolution.
    graph_id: Optional[str] = None
    # End user's per-request reasoning depth ("none"|"low"|"medium"|"high",
    # from the AI-config surfaces). On the response generator it overrides the
    # node config's thinking_level; pipeline nodes ignore it. Invalid values
    # are warned-and-ignored downstream (llm_node), never an error.
    thinking_level: Optional[str] = None
    # None when the caller sent none (voice, older proxies): every tool is
    # bound and finds a missing setting out for itself.
    entitlements: Optional[Entitlements] = None
    # Identifies the user message this generation answers. A multi-model turn
    # sends one request per model, all carrying the same turn_id, which lets
    # shareable tool lookups (graph.lookup_pool) be fetched once per message
    # instead of once per model. None (regenerations, internal generations)
    # disables the sharing for that request.
    turn_id: Optional[str] = None
    # The agent editor's test run: nothing is stored, so its activity log
    # carries each step's whole output instead of an excerpt.
    test_run: bool = False
    # A test run of a draft: the agent to run, {"graph": <record>, "nodes":
    # [<node>, ...]} in the shape of its stored rows, instead of graph_id's
    # published agent. The proxy sends it only for the draft's author.
    graph_snapshot: Optional[dict] = None
    # Same semantics as RunRequest.runner_id, RunRequest.coding_preference and RunRequest.coding_instruction:
    # durable runs only, so the Coding agent step can pause.
    runner_id: Optional[str] = None
    coding_preference: Optional[dict] = None
    coding_instruction: Optional[CodingInstruction] = None
    # The proxy's SystemApiKeys row the turn runs on, when a customer without
    # a key of their own runs on a platform key: an id, never a secret.
    # Steps that resolve credentials themselves (a helper's child run on the
    # same vendor) use this key (graph.credentials.platform_key_credentials).
    platform_key_id: Optional[str] = None
    # The thread's conversation, the replies already in the prompt and, behind
    # a pinned snapshot, its turns (see ContextWindow). None for requests that
    # aren't a conversation turn.
    context_window: Optional[ContextWindow] = None


class RunRequest(BaseModel):
    """Start a durable agent run (POST /runs). Same shape as RetrieveRequest
    minus `llm_credentials` (resolved server-side from DynamoDB by customer_id,
    never sent or checkpointed — see DURABLE_AGENTS_DBOS_PLAN §5.5) and `stream`
    (durable runs are always streamed via the reattachable /runs/{id}/stream).
    Fields map 1:1 onto RetrievalState via the same builder as /retrieve."""
    customer_id: str
    client: str
    data_type: str
    request_source: str = "conversation"
    raw_data: RawData
    llm_provider: str = "openai"
    llm_model: Optional[str] = None
    llm_max_tokens: int = 4096
    conversation_history: list[ConversationMessage] = []
    model_type: Optional[str] = None
    model_name: Optional[str] = None
    system_prompt: Optional[str] = None
    agentic: bool = True
    tools: list[ToolDefinition] = []
    tool_choice: Optional[str] = None
    tool_results: list[ToolResult] = []
    response_schema: Optional[dict] = None
    memory_enabled: bool = False
    memory_context: Optional[MemoryContext] = None
    graph_id: Optional[str] = None
    # Same semantics as RetrieveRequest.thinking_level.
    thinking_level: Optional[str] = None
    # Same semantics as RetrieveRequest.entitlements.
    entitlements: Optional[Entitlements] = None
    # Same semantics as RetrieveRequest.turn_id.
    turn_id: Optional[str] = None
    # Same semantics as RetrieveRequest.test_run.
    test_run: bool = False
    # Same semantics as RetrieveRequest.graph_snapshot.
    graph_snapshot: Optional[dict] = None
    # Optional client-supplied run id for idempotency / rediscovery. When set it
    # becomes the DBOS workflow id (a duplicate re-attaches to the same run
    # instead of starting a new one). Server-generated when omitted.
    run_id: Optional[str] = None
    # The Mac app that started the run (its user-agent marker), which runs the
    # run's Coding agent steps. None for a run started anywhere else.
    runner_id: Optional[str] = None
    # With a runner: the level its Coding agent steps start from, and where it came from
    # ({level, source, conversationId, projectId, agentId}); see coding_jobs.capped_preference.
    coding_preference: Optional[dict] = None
    # With a runner: the instruction the turn was picked with, which its Coding agent steps give the CLI.
    coding_instruction: Optional[CodingInstruction] = None
    # The proxy's SystemApiKeys row the run's LLM calls on llm_provider use,
    # for a customer without a key of their own. Only the id travels and is
    # checkpointed; each call resolves the key (graph.credentials
    # .platform_key_credentials), so no secret is persisted.
    platform_key_id: Optional[str] = None
    # Same semantics as RetrieveRequest.context_window.
    context_window: Optional[ContextWindow] = None
