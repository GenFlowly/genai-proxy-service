"""Core types: GraphTool, ToolContext, ToolResult, Artifact."""
import uuid
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass, field

from graph_tools.storage import ArtifactStore


@dataclass
class Artifact:
    """A file a tool produced, already persisted to the artifact store."""

    artifact_id: str
    key: str  # storage key (e.g. S3 object key)
    media_type: str
    filename: str
    size_bytes: int

    def to_dict(self) -> dict:
        return {
            "artifact_id": self.artifact_id,
            "key": self.key,
            "media_type": self.media_type,
            "filename": self.filename,
            "size_bytes": self.size_bytes,
        }


@dataclass
class Source:
    """A citable source a tool grounded its result in (a web page, a document,
    an API record).

    Tool-agnostic: any tool that answers from fetched sources returns these, and
    the host numbers them with a running [n] index across the turn, renders them
    into the tool's text for the model to read, and forwards {index, title, url}
    to the client so the inline [n] markers in the answer become clickable
    links. Tools therefore never number their own sources — the host owns the
    numbering, which is the only way it stays consistent across several tool
    calls in one turn.

    `origin` says what kind of thing was cited, so the apps know how to open
    it: "web" (a page at `url`), "knowledge" (the customer's own note,
    conversation or email; no url) or "attachment" (a file of the
    conversation). `ref` points a source without a page at the item it came
    from: {type: conversation|note|email|attachment, key, messageId?, page?}."""

    title: str
    url: str
    content: str = ""          # snippet the model reads under the [n] header
    published_date: str = ""   # optional; surfaced when the tool has it
    favicon: str = ""          # optional site icon URL, shown next to the source
    origin: str = "web"
    ref: dict | None = None

    def to_dict(self) -> dict:
        d: dict = {"title": self.title, "url": self.url, "origin": self.origin}
        if self.content:
            d["content"] = self.content
        if self.published_date:
            d["published_date"] = self.published_date
        if self.favicon:
            d["favicon"] = self.favicon
        if self.ref:
            d["ref"] = dict(self.ref)
        return d


# state_patch key for a tool that can no longer succeed this turn because its
# provider refused the account (out of credits, invalid key): it maps the
# tool's name to the message the host answers the tool's later calls with,
# instead of running it again.
UNAVAILABLE_TOOLS_KEY = "unavailable_tools"

# context.runtime key the tool step sets on the one call the person approved,
# for a tool that `asks_before_use`; such a tool refuses to run without it.
APPROVED_KEY = "approved_call"


@dataclass
class ToolResult:
    """What a tool hands back to the model (content + cited sources) and to the
    host application (artifacts, for persistence and download links).

    content   — free text the model reads. When `sources` is set, the host
                appends the numbered source list to it, so `content` should be a
                short preamble here, never a hand-numbered list.
    sources   — citable sources (see Source); the host numbers, renders and
                forwards them. Empty for tools that don't ground in sources.
    artifacts — files the tool produced, for the host to persist.
    state_patch — key/values the host merges into its free-form run state
                (the graph's scratch channel). How keys are merged is the
                host's policy; tools just declare what changed (e.g. a todo
                list, a file-index entry, UNAVAILABLE_TOOLS_KEY). Never
                carries secrets.
    usage     — LLM token usage this tool itself incurred (a tool that runs a
                sub-agent reports the child's spend here), accumulated by the
                host into the run's usage accounting. None for ordinary tools.
    details   — structured extras for the host's observability/trace layer
                (e.g. a sub-agent's own step trace). Never shown to the model."""

    content: str = ""
    artifacts: list[Artifact] = field(default_factory=list)
    sources: list["Source"] = field(default_factory=list)
    state_patch: dict = field(default_factory=dict)
    usage: dict | None = None
    details: dict = field(default_factory=dict)


def _no_secrets(credential_ref: str, url: str, request: dict) -> dict:
    """Default secrets accessor: the host injected none, so every tool sees an
    empty credential map and must degrade gracefully (see GraphTool.run)."""
    return {}


@dataclass
class ToolContext:
    """Per-request execution context injected by the host application.

    key_template maps an artifact id to a storage key — the host owns the key
    convention (e.g. "customers/{customer_id}/attachments/{artifact_id}");
    tools only ever call save_artifact.

    secrets gives the caller's decrypted credential values for a tool's
    credential_ref, the URL THIS request goes to and the templates it is
    rendered from ({} for a tool that builds its own request); it raises
    KeyRefusedError for a URL the key isn't for, or a place no key goes
    (graph_tools/providers/keys.py). It is a plain callable
    over an already-resolved map, never a live fetch: the host resolves
    credentials once per run, off the event loop, before any tool executes.
    Tools therefore never reach for process environment variables (shared by
    every tenant in this single async process) and no secret is ever placed in
    graph state (which the durable runtime checkpoints to Postgres).
    """

    customer_id: str
    store: ArtifactStore
    key_template: str = "{artifact_id}"
    secrets: Callable[[str, str, dict], dict] = _no_secrets
    # Host-injected runtime services/facts beyond credentials: the scratch-FS
    # key prefix for this run ("fs_prefix"), the agent-nesting depth ("depth"),
    # the configured subagent profiles ("subagents"), a spawn callable
    # ("spawn"), … Kept a plain dict so this package needs no knowledge of the
    # host's agent machinery; tools that need an entry must degrade gracefully
    # when the host did not provide it.
    runtime: dict = field(default_factory=dict)

    def save_artifact(self, data: bytes, media_type: str, filename: str) -> Artifact:
        artifact_id = str(uuid.uuid4())
        key = self.key_template.format(
            customer_id=self.customer_id, artifact_id=artifact_id
        )
        self.store.put(key, data, media_type)
        return Artifact(
            artifact_id=artifact_id,
            key=key,
            media_type=media_type,
            filename=filename,
            size_bytes=len(data),
        )


class GraphTool(ABC):
    """A backend-executed tool.

    `name`/`description`/`parameters` (a JSON Schema object) form the spec the
    model sees — vendor-agnostic; the host translates it to each LLM provider.
    `run` is the implementation the backend executes when the model calls it.

    `credential_ref` names the credential this tool needs, if any. The host
    resolves it per request and exposes the values through
    `context.secrets(credential_ref, url, request)`. None means the tool needs no caller
    credential. The spec the model sees never includes it.

    `shareable` marks a pure lookup: the result depends on the arguments alone
    and carries sources, so a host may hand one call's result to concurrent
    calls that ask the same question (see graph.lookup_pool). Tools with side
    effects or run-local state leave it False.

    `asks_before_use` marks a tool whose owner asked to approve every call an
    agent makes: the tool step asks first (graph.approvals), runs it only once
    approved, and ends the step when it isn't. `approval_label` names it there.
    """

    name: str
    description: str
    parameters: dict
    credential_ref: str | None = None
    shareable: bool = False
    asks_before_use: bool = False
    approval_label: str | None = None

    @property
    def spec(self) -> dict:
        return {
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
        }

    @abstractmethod
    async def run(self, args: dict, context: ToolContext) -> ToolResult: ...
