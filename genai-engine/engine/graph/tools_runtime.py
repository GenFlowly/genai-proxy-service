"""Wires the graph_tools package into this server.

Single place that knows the deployment specifics: the built-in tool registry,
the attachments bucket, the S3 key convention (which must match the Kotlin
proxy server's attachmentS3Key so generated artifacts are served through the
existing attachment-download endpoint), and how a request's credentials reach
a tool.

Availability is per REQUEST, not per process. `tools_for` / `specs_for` take
the names enabled for the current request (RetrievalState["builtin_tools"],
derived from the customer's TOOL_EXECUTOR node config) plus that request's
customer id, and resolve them to tools. The built-in registry is a process-wide
cache of customer-independent instances; it is never the authority on what a
given request may call.

Resolution order is built-ins first, then the customer's own declarative tools.
A built-in therefore always wins a name collision, so a customer cannot shadow
`web_search` with something of their own and change what that name does.
"""
import logging
import os
from typing import Callable, Iterable, Optional

import ports
from graph_tools import (
    ArtifactStore,
    GraphTool,
    S3ArtifactStore,
    ToolContext,
    ToolRegistry,
    default_registry,
)
from graph_tools.storage import BlobArtifactStore

logger = logging.getLogger(__name__)

_registry: ToolRegistry | None = None

# Must match attachmentS3Key() in the proxy server's Attachment.kt.
_ATTACHMENT_KEY_TEMPLATE = "customers/{customer_id}/attachments/{artifact_id}"

# Built-ins a TOOL_EXECUTOR node must name EXPLICITLY in its config's "tools"
# list — excluded from the all-built-ins enablement default. These are tools
# whose implicit arrival would change the behavior of existing graphs:
# search_memories exposes learned user memories and additionally requires
# memory consent (MEMORY_CONSENT_TOOLS below); the agent-harness tools (todos,
# scratch FS, subagent spawning) and read_conversation_turn are opt-in
# capabilities an agent graph names, never a behavior an untouched graph
# silently grows.
#
# search_knowledge_base is deliberately NOT here: with the RETRIEVAL graph
# node gone, the tool is the only knowledge-search path, so every graph with
# an unscoped TOOL_EXECUTOR gets it by default — retrieval is model-triggered
# now, the same shift web search made.
#
# generate_pdf renders model-written markdown (F-08): a graph gets it only by
# naming it, and in production only while PDF_TOOL_ENABLED says so.
_EXPLICIT_ONLY_TOOLS = {
    "generate_pdf",
    "search_memories",
    "write_todos",
    "fs_write",
    "fs_read",
    "fs_list",
    "spawn_agent",
    "similarity",
    "ask_user",
    "read_conversation_turn",
}

# Tools that expose the user's learned memories. Bound only when the request
# carries memory consent: routes.retrieve._build_state drops them from
# builtin_tools when memory_enabled is false (the proxy server's governance
# decision — the same gate the MEMORY node honors), and the tool itself
# re-checks context.runtime["memory_enabled"] so a spawned subagent (whose
# state pins memory_enabled=False) can never reach memories even when a
# profile lists the tool.
MEMORY_CONSENT_TOOLS = frozenset({"search_memories"})

PDF_TOOL = "generate_pdf"
_TRUE = frozenset({"1", "true", "yes", "on"})
_FALSE = frozenset({"0", "false", "no", "off"})


def pdf_tool_enabled() -> bool:
    """PDF_TOOL_ENABLED decides; unset, the tool is off in production (APP_ENV)
    and on everywhere else."""
    flag = (os.getenv("PDF_TOOL_ENABLED") or "").strip().lower()
    if flag in _TRUE:
        return True
    if flag in _FALSE:
        return False
    return (os.getenv("APP_ENV") or "development").strip().lower() != "production"


def get_registry() -> ToolRegistry:
    """The process-wide registry of BUILT-IN tools.

    Built-ins are customer-independent (their behavior is the same for every
    tenant; only their credentials differ, and those arrive through
    ToolContext.secrets), so one shared instance is correct. Callers deciding
    what a REQUEST may use must go through tools_for/specs_for instead.

    The registry is default_registry() (the extractable graph_tools package)
    plus the server-local tools that need this server's stacks and therefore
    cannot live inside graph_tools (search_knowledge_base → pymilvus/
    encoding_library).
    """
    global _registry
    if _registry is None:
        registry = default_registry()
        if not pdf_tool_enabled():
            registry.remove(PDF_TOOL)
        from graph.fs_tools import FsListTool, FsReadTool, FsWriteTool
        from graph.knowledge_tool import SearchKnowledgeBaseTool
        from graph.memory_tool import SearchMemoriesTool
        from graph.ask_user_tool import AskUserTool
        from graph.conversation_turn_tool import ReadConversationTurnTool
        from graph.similarity_tool import SimilarityTool
        from graph.spawn_tool import SpawnAgentTool

        registry.register(SearchKnowledgeBaseTool())
        registry.register(SearchMemoriesTool())
        registry.register(FsWriteTool())
        registry.register(FsReadTool())
        registry.register(FsListTool())
        registry.register(SpawnAgentTool())
        registry.register(SimilarityTool())
        registry.register(AskUserTool())
        registry.register(ReadConversationTurnTool())
        _registry = registry
    return _registry


def all_builtin_tool_names() -> list[str]:
    """Built-in tool names eligible for IMPLICIT enablement — the default for a
    TOOL_EXECUTOR node that does not name a subset. Deliberately covers
    BUILT-INS ONLY (a customer-defined tool is never implicitly enabled) and
    excludes _EXPLICIT_ONLY_TOOLS (see above), so neither a customer tool nor
    a behavior-changing built-in can silently widen an existing graph."""
    return [n for n in get_registry().names() if n not in _EXPLICIT_ONLY_TOOLS]


def tools_for(names: Iterable[str], customer_id: str | None = None) -> list[GraphTool]:
    """The tools enabled for one request, in the order given.

    Built-ins resolve first; any remaining names are looked up among the
    customer's own declarative tools. Names that match neither are dropped with
    a warning rather than raising, so a stale node config or a tool the customer
    has since deleted cannot break a request. Duplicates collapse.

    customer_id is optional so callers that only care about built-ins (and the
    tests) need not supply one; omitting it simply means no customer tools.
    """
    registry = get_registry()
    ordered: list[str] = []
    seen: set[str] = set()
    for name in names or []:
        if not name or name in seen:
            continue
        seen.add(name)
        ordered.append(name)

    unresolved = {n for n in ordered if not registry.has(n)}
    customer_tools: dict[str, GraphTool] = {}
    if unresolved and customer_id:
        # Imported here: graph.customer_tools reaches for boto3, and this
        # module is imported by the graph_tools-only unit tests.
        from graph.customer_tools import tools_for_customer

        customer_tools = tools_for_customer(customer_id, unresolved)

    resolved: list[GraphTool] = []
    unknown: list[str] = []
    for name in ordered:
        if registry.has(name):
            resolved.append(registry.get(name))
        elif name in customer_tools:
            resolved.append(customer_tools[name])
        else:
            unknown.append(name)
    if unknown:
        logger.warning(
            "Enabled tool(s) %s resolved to nothing — dropped from this request", unknown
        )
    return resolved


def specs_for(names: Iterable[str], customer_id: str | None = None) -> list[dict]:
    """Model-facing specs for the request's enabled tools."""
    return [t.spec for t in tools_for(names, customer_id)]


def credential_refs_for(tools: Iterable[GraphTool]) -> set[str]:
    """The distinct credential references the given tools need."""
    return {ref for ref in (getattr(t, "credential_ref", None) for t in tools) if ref}


class _LazyAttachmentStore:
    """Defers S3ArtifactStore construction (and the ATTACHMENTS_BUCKET check)
    until a tool actually persists something.

    Built eagerly, a missing bucket would raise while assembling the context —
    outside the executor's per-call error handling — and take down tools that
    never store anything at all (web_search among them). Deferred, the failure
    lands on the one call that needed storage and is reported to the model as
    that tool's error.
    """

    def __init__(self):
        self._store: ArtifactStore | None = None

    def _backing(self) -> ArtifactStore:
        if self._store is None and (blobs := ports.installed("blobs")) is not None:
            self._store = BlobArtifactStore(blobs)
        if self._store is None:
            bucket = os.environ.get("ATTACHMENTS_BUCKET", "")
            if not bucket:
                raise RuntimeError("ATTACHMENTS_BUCKET environment variable is not set")
            self._store = S3ArtifactStore(bucket)
        return self._store

    def put(self, key: str, data: bytes, content_type: str, tags: dict[str, str] | None = None) -> None:
        self._backing().put(key, data, content_type, tags=tags)

    def get(self, key: str) -> bytes:
        return self._backing().get(key)

    def list(self, prefix: str) -> list[dict]:
        return self._backing().list(prefix)


def make_tool_context(
    customer_id: str,
    secrets: Optional[Callable[[str], dict]] = None,
) -> ToolContext:
    """Per-request execution context.

    `secrets` maps a tool's credential_ref to that customer's decrypted values.
    Omitting it yields a context whose tools see no credentials — correct for
    tools that need none, and a graceful-degradation path for the rest.
    """
    context = ToolContext(
        customer_id=customer_id,
        store=_LazyAttachmentStore(),
        key_template=_ATTACHMENT_KEY_TEMPLATE,
    )
    if secrets is not None:
        context.secrets = secrets
    return context
