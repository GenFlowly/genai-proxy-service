"""A turn on the engine path, for both hosts (I-9 rule 11): the web app's
request body in, the proxy's frames and X-* headers out, the proxy's rows
written.

  start()   checks the request, resolves the conversation, writes the user
            message under the proxy's deterministic id, builds the thread
            within the model's budget, starts the durable run and follows it
            in the background to its end (finalize).
  stream()  the run's frames from a seq, for the live response and reattach.
  finalize() writes the reply as the proxy does: text, tokens, cost and its
            split by model, activity log, sources, tool calls, files, stop
            reason, error; touches the conversation; drops the pending run.
            A reply that isn't stored by then ends its streams with REPLY_NOT_SAVED.

Not here yet, so a turn on this path still differs from the Kotlin one in
these: memory is the host's (memory_gate, turn_finished; the
cloud's proxy keeps its own), snapshots are read but never folded (no
CONTEXT_SNAPSHOT agent), titles fall back to the first prompt (no title
agent), no memory extraction, no PAYGO cap or developer-key usage, and only
the account's own conversations can be continued (no shared-edit ones).
"""
import asyncio
import contextlib
import contextvars
import functools
import json
import logging
import os
import random
import sys
import time
import uuid
from collections import OrderedDict
from concurrent.futures import Executor
from dataclasses import dataclass, field
from typing import AsyncIterator, Awaitable, Callable, Optional, Protocol

from encoding_library.observability import count

from items.messages import Parents
from ports import clock
from turn_semantics import context, cost, frames, ids, rows
from turn_semantics.headers import turn_headers
from turn_semantics.scrub import scrub

logger = logging.getLogger(__name__)

POLL_SEC = 0.25
KEEPALIVE_SEC = 15.0
SAVE_WAIT_SEC = 5.0  # how long `done` waits for the reply to be saved, which is tried for longer
# How long a finished reply is tried for while the store is away: it was paid for, and nobody sends it again.
REPLY_SAVE_SEC = 120.0
SAVE_PAUSE_MAX_SEC = 2.0
# The memory of the replies that wait for the store together; one counts as LEAST_WAITING_BYTES at least, so their number has a limit too.
MAX_WAITING_BYTES = 32 * 1024 * 1024
LEAST_WAITING_BYTES = 64 * 1024
RATES_WAIT_SEC = 1.0
# The pauses before each new try to read a run's events: in all less than the time an ended run's events are kept.
READ_RETRY_SEC = (0.5, 1.0, 2.0, 5.0, 15.0, 30.0, 60.0, 60.0, 60.0)
PENDING_RETRY_SEC = (10.0, 60.0, 300.0)  # the pauses before each new try to drop a finished run's pending entry, and to note its end
MAX_UNSAVED = 1000
# The proxy's TurnMessage.TURN_REPLY_NOT_SAVED: the reply is whole on the screen, and is stored nowhere or not yet.
REPLY_NOT_SAVED = {"code": "TURN_REPLY_NOT_SAVED",
                   "message": "This response may not be saved. Copy it if you want to keep it: "
                              "it might not be here the next time you open this chat."}
TITLE_CHARS = 80
_TERMINAL_STATES = {"SUCCESS", "ERROR", "CANCELLED", "RETRIES_EXCEEDED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"}
STOP_REASON_CANCELLED = "cancelled"
STOP_REASON_INTERRUPTED = "interrupted"
CLIENT_REACT_APP = "REACT_APP"
_PROVIDERS = {"OPENAI": "openai", "CLAUDE": "anthropic", "GEMINI": "gemini"}
_DEFAULT_MAX_TOKENS = 4096
# What a run's row says of its reply (Turn.record): a machine still has to save it, or it is over. A lost one was given up.
REPLY_DUE, REPLY_SAVED, REPLY_LOST = "due", "saved", "lost"
_finalizers: dict[str, asyncio.Task] = {}
_ended: dict[str, asyncio.Event] = {}  # beside _finalizers: a listener saw the run's end
_followed_events: dict[str, asyncio.Event] = {}  # beside _finalizers: Turn.followed
_saving: set[str] = set()  # beside _finalizers: the runs whose reply may still be stored
_run_over: set[str] = set()  # beside _finalizers: the runs that have ended
_waiting: dict[str, int] = {}  # the runs whose reply waits for the store, and the memory it takes
# The runs of this process whose reply could not be stored, for whoever reattaches after the finalizer; the oldest go first.
_unsaved: "OrderedDict[str, None]" = OrderedDict()
_dropping: set[asyncio.Task] = set()  # the pending entries still to drop, and the ends still to note, held so no task is collected

# Memory on the engine path, for a host that keeps it (the Mac, hosts/mac/memory.py):
# memory_gate(account_id, body) says whether memories go into the turn, and
# every turn_finished(turn, outcome) hears a reply that was written.
memory_gate: Optional[Callable[[str, dict], bool]] = None
turn_finished: list[Callable[["Turn", dict], None]] = []
# test_run_snapshot(account_id, graph_id) is the agent a Try it run runs in place of the
# published one, {"graph", "nodes"}: the person's draft (the Mac's items.agents.draft_to_run);
# None, or unset, runs the published agent.
test_run_snapshot: Optional[Callable[[str, str], Optional[dict]]] = None


class TurnRefused(Exception):
    """A request the engine refuses before anything is written: its HTTP
    status and the server-message code the apps translate."""

    def __init__(self, status: int, code: str, **params):
        super().__init__(code)
        self.status, self.code, self.params = status, code, {k: str(v) for k, v in params.items()}

    def body(self) -> dict:
        return {"code": self.code, **({"params": self.params} if self.params else {})}


class ReplyNotSaved(Exception):
    """The store didn't take a finished reply, so nobody can read it again."""


class StoreAway(Exception):
    """The store didn't take a reply now; the same call may succeed a moment later."""


class NewerReplyStored(Exception):
    """The store has a reply with this id whose run ended later, and keeps that one."""


def conversation_deleted() -> TurnRefused:
    """The proxy's refusal (ConversationRefusedException.deleted) of a conversation that takes nothing more."""
    return TurnRefused(403, "CONVERSATION_DELETED")


class TurnStore(Protocol):
    """The rows a turn reads and writes, in the proxy's shapes."""

    save_threads: Optional[Executor]  # for the replies, where a turn's other writes can hold the loop's own for long; None: those

    def conversation(self, account_id: str, conversation_id: str) -> Optional[dict]: ...

    def create_conversation(self, account_id: str, row: dict) -> None: ...

    def conversation_messages(self, account_id: str, conversation_id: str) -> list[dict]: ...

    def has_room_for(self, item: dict) -> bool:
        """Whether the store takes [item], a message's row, as one row."""

    def put_message(self, account_id: str, item: dict, at: Optional[str] = None) -> None:
        """Stores a message as of `at`, else of now; raises conversation_deleted(), with nothing stored, once its
        conversation was deleted, and NewerReplyStored for a reply when one with its id ended later. StoreAway asks
        for the same call again, for a reply: that stores nothing twice."""

    def reply_time(self, account_id: str, conversation_id: str, message_id: str) -> Optional[str]:
        """The `at` that the account's reply of this id is stored with; None when there is none."""

    def touch_conversation(self, account_id: str, conversation_id: str, vendors: set[str], replied: bool) -> None: ...

    def add_pending_run(self, account_id: str, conversation_id: str, entry: str) -> None: ...

    def remove_pending_run(self, account_id: str, conversation_id: str, entry: str) -> None: ...

    def set_title(self, account_id: str, conversation_id: str, title: str) -> None: ...

    def add_usage(self, account_id: str, rollup: list[dict]) -> None:
        """Adds usage.llm_rollup's numbers to the account's CustomerAIUsage rows."""


def iso(instant: float) -> str:
    """An instant of this machine's clock, as rows are stamped."""
    return clock.iso(instant)


def now_iso() -> str:
    return clock.now_iso()


def pending_run_entry(response_message_id: str, run_id: str, vendor: str, model: str) -> str:
    """The proxy's PendingRun.encode(): one String Set element."""
    return "\u001f".join((response_message_id, run_id, vendor, model))


class PortTurnStore:
    """TurnStore over the generic storage port (the Mac host): sets are lists."""

    save_threads = None

    def __init__(self, storage):
        self.storage = storage

    def conversation(self, account_id, conversation_id):
        return self.storage.get_item(account_id, "Conversation", {"conversationId": conversation_id})

    def create_conversation(self, account_id, row):
        self.storage.put_item(account_id, "Conversation", row)

    def conversation_messages(self, account_id, conversation_id):
        return self.storage.conversation_messages(account_id, conversation_id)

    def has_room_for(self, item):
        return True

    def put_message(self, account_id, item, at=None):
        stamp = at or now_iso()
        if item["role"] == "assistant":
            stored = self.storage.get_item(account_id, "Message", {"messageId": item["messageId"]})
            if stored is not None and (stored.get("createdAt") or "") > stamp:
                raise NewerReplyStored()
        self.storage.put_item(account_id, "Message", {**item, "createdAt": stamp, "updatedAt": stamp})
        # Looked at after the write: a deletion takes the row, then the messages written before that.
        if self.conversation(account_id, item["conversationId"]) is None:
            self.storage.delete_item(account_id, "Message", {"messageId": item["messageId"]})
            raise conversation_deleted()

    def reply_time(self, account_id, conversation_id, message_id):
        stored = self.storage.get_item(account_id, "Message", {"messageId": message_id})
        return stored.get("createdAt") if stored and stored.get("conversationId") == conversation_id else None

    def _edit(self, account_id, conversation_id, edit: Callable[[dict], dict]):
        row = self.conversation(account_id, conversation_id)
        if row is not None:
            self.storage.update_item(account_id, "Conversation", {"conversationId": conversation_id}, edit(row))

    def touch_conversation(self, account_id, conversation_id, vendors, replied):
        stamp = now_iso()

        def edit(row):
            changes = {"updatedAt": stamp, ("lastReplyAt" if replied else "lastReadAt"): stamp}
            if vendors:
                changes["vendors"] = sorted(set(row.get("vendors") or []) | set(vendors))
            return changes

        self._edit(account_id, conversation_id, edit)

    def add_pending_run(self, account_id, conversation_id, entry):
        self._edit(account_id, conversation_id,
                   lambda row: {"pendingRuns": sorted(set(row.get("pendingRuns") or []) | {entry})})

    def remove_pending_run(self, account_id, conversation_id, entry):
        self._edit(account_id, conversation_id,
                   lambda row: {"pendingRuns": sorted(set(row.get("pendingRuns") or []) - {entry})})

    def set_title(self, account_id, conversation_id, title):
        from items import common

        self._edit(account_id, conversation_id,
                   lambda row: {} if row.get("title") else {"title": title, "updatedAt": common.just_after(row.get("updatedAt"))})

    def add_usage(self, account_id, rollup):
        for row in rollup:
            key = {"usageDate": row["key"]}
            current = self.storage.get_item(account_id, "CustomerAIUsage", key) or {
                "usageDate": row["key"], "category": "llm", "vendor": row["vendor"],
                "dim3": row["model"]}
            for attribute, value in row["add"].items():
                current[attribute] = (current.get(attribute) or 0) + value
            self.storage.put_item(account_id, "CustomerAIUsage", current)


@dataclass
class Identity:
    account_id: str
    client_app: Optional[str] = None
    runner_id: Optional[str] = None


_RECORDED = ("account_id", "conversation_id", "message_id", "response_message_id", "ai_vendor", "model", "client",
             "previous_message_id", "instruction_id", "instruction_version", "sequence", "test_run", "ai_config", "project_id")
_SAVED_BY = ("account_id", "conversation_id", "message_id", "response_message_id", "ai_vendor", "model")


@dataclass
class Turn:
    run_id: str
    account_id: str
    conversation_id: str
    message_id: str
    response_message_id: str
    ai_vendor: str
    model: str
    client: str
    previous_message_id: Optional[str]
    instruction_id: str = ""
    instruction_version: str = ""
    system_prompt: str = ""
    sequence: int = 0
    test_run: bool = False
    pending_entry: Optional[str] = None
    ai_config: dict = field(default_factory=dict)
    project_id: Optional[str] = None
    # What the run came to, once it is followed to its end; None after that when it can't be.
    outcome: Optional[dict] = field(default=None, repr=False)
    ended_at: Optional[str] = None
    followed: asyncio.Event = field(default_factory=asyncio.Event, repr=False, compare=False)
    recorded: bool = False  # the run's row says what became of the reply, and whoever finds it due saves it

    def __post_init__(self):
        # Made with the turn, so before its run is started: what an answer needs doesn't fail after that.
        self._headers = turn_headers(self.conversation_id, self.message_id, self.response_message_id,
                                     self.ai_vendor, self.instruction_id, self.instruction_version)

    def record(self, keeper: str) -> dict:
        """What the run's row says of its reply: the ids it is saved by, no text, and the machine that saves it."""
        return {"turn": {name: getattr(self, name) for name in _RECORDED},
                **({} if self.test_run else {"reply": REPLY_DUE, "keeper": keeper})}

    @classmethod
    def of_record(cls, run_id: str, record: dict) -> Optional["Turn"]:
        """The turn that `record`, a run's row, tells of; None when it tells of none. Another release may have
        written it: what a reply can be saved without may be missing."""
        ids_ = record.get("turn")
        if not isinstance(ids_, dict) or not all(isinstance(ids_.get(name), str) for name in _SAVED_BY):
            return None
        known = {name: ids_[name] for name in _RECORDED if name in ids_}
        turn = cls(run_id, **{"client": CLIENT_REACT_APP, "previous_message_id": None, **known}, recorded=True)
        if not turn.test_run:
            turn.pending_entry = pending_run_entry(turn.response_message_id, run_id, turn.ai_vendor, turn.model)
        return turn

    def kept_in_row(self) -> bool:
        """Whether the run's row says that the reply is due, until it says what became of it."""
        return self.recorded and not self.test_run

    def headers(self) -> dict:
        return dict(self._headers)


def provider_of(ai_vendor: str) -> str:
    name = ids.vendor_name(ai_vendor)
    return _PROVIDERS.get(name, name)


def check(body: dict, ai_config: dict) -> None:
    """The proxy's request checks that need no lookups (GenerationOrchestrator,
    GenerationRequestValidator)."""
    vendor = ai_config.get("aiVendor") if isinstance(ai_config, dict) else None
    if not isinstance(vendor, str) or not vendor.strip():
        raise TurnRefused(400, "GENERATION_NO_AI_VENDOR")
    if body.get("testRun"):
        if not body.get("agentId"):
            raise TurnRefused(400, "GENERATION_TEST_RUN_NEEDS_AGENT")
        if body.get("conversationId") or body.get("selectedResponseId") or body.get("regenerateMessageId"):
            raise TurnRefused(400, "GENERATION_TEST_RUN_IN_CONVERSATION")
    if body.get("responseSchema") is not None and body.get("tools"):
        raise TurnRefused(400, "GENERATION_SCHEMA_WITH_TOOLS")


def _attachment_refs(prompt: dict) -> list[dict]:
    out = []
    for ref in prompt.get("attachments") or []:
        if isinstance(ref, dict) and ref.get("attachmentId") and ref.get("s3Key"):
            out.append({"attachmentId": ref["attachmentId"], "s3Key": ref["s3Key"],
                        "mediaType": ref.get("mediaType") or context.DEFAULT_MEDIA_TYPE,
                        **({"filename": ref["filename"]} if ref.get("filename") else {})})
    return out


def _images_and_files(attachments: list[dict]) -> tuple[list[dict], list[dict]]:
    images, files = [], []
    for ref in attachments:
        kind = context._kind(ref["mediaType"])
        if kind == "image":
            images.append({"s3_key": ref["s3Key"], "media_type": ref["mediaType"]})
        elif kind == "pdf":
            files.append({"s3_key": ref["s3Key"], "media_type": ref["mediaType"], "filename": ref.get("filename")})
    return images, files


def _tool_results(body: dict) -> list[dict]:
    out = []
    for result in body.get("toolResults") or []:
        if not isinstance(result, dict):
            continue
        out.append({"tool_call_id": result.get("toolCallId"), "content": result.get("content") or "",
                    "images": [{"data": i.get("data"), "s3_key": i.get("s3Key"), "media_type": i.get("mediaType") or "image/png"}
                               for i in result.get("images") or [] if isinstance(i, dict)]})
    return out


def _tools(body: dict) -> list[dict]:
    return [{"name": t.get("name"), "description": t.get("description") or "", "parameters": t.get("parameters"),
             "type": t.get("type"), "options": t.get("options")}
            for t in body.get("tools") or [] if isinstance(t, dict) and t.get("name")]


def coding_context(body: dict, conversation_id: str) -> dict:
    """Where a Coding agent step's level is looked up and saved, and the folder
    the Mac's composer picked for the turn: the runner resolves the saved
    level itself (coding_jobs.capped_preference)."""
    workspace = body.get("workspace") if isinstance(body.get("workspace"), str) else ""
    return {"conversationId": conversation_id or None, "projectId": body.get("projectId") or None,
            "agentId": body.get("agentId") or None, **({"workspace": workspace.strip()} if workspace.strip() else {})}


def _history(window: context.Window) -> list[dict]:
    history = []
    for message in window.messages[:-1]:
        content = message.get("text") or ""
        if message.get("role") not in ("user", "assistant"):
            continue
        history.append({"role": message["role"], "content": content})
    if window.block:
        first = next((i for i, m in enumerate(history) if m["role"] == "user"), None)
        if first is not None:
            history[first]["content"] = f"{window.block}\n\n{history[first]['content']}"
    return history


def _model_window(vendor: str, model: str) -> tuple[Optional[int], Optional[int]]:
    """(max input tokens, max output tokens) from the bundled price map."""
    try:
        import litellm

        entry = litellm.model_cost.get(model) or litellm.model_cost.get(f"{provider_of(vendor)}/{model}") or {}
    except Exception:
        entry = {}
    max_in = entry.get("max_input_tokens")
    max_out = entry.get("max_output_tokens") or entry.get("max_tokens")
    return (int(max_in) if max_in else None), (int(max_out) if max_out else None)


def _budget_cap() -> Optional[int]:
    raw = (os.getenv("CONTEXT_BUDGET_TOKEN_CAP") or "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else None


def _agent_space(account_id: str, agent_id) -> str:
    """The new conversation's space: build for a Code agent (AgentSpaces), chat otherwise."""
    import ports

    storage = ports.installed("storage")
    if not agent_id or storage is None:
        return "chat"
    try:
        from items.conversations import agent_space

        return agent_space(storage, account_id, agent_id)
    except Exception:
        logger.warning("The space of agent %s could not be read; the conversation is chat", agent_id, exc_info=True)
        return "chat"


def _record_agent_use(account_id: str, agent_id: str) -> None:
    """One more turn ran the agent (GraphRepository.recordAgentUse), best effort."""
    import ports

    storage = ports.installed("storage")
    if storage is None:
        return
    try:
        from items.agents import record_use

        record_use(storage, account_id, agent_id)
    except Exception:
        logger.warning("The use of agent %s was not counted", agent_id, exc_info=True)


def _require_storable(store: TurnStore, message: dict) -> None:
    if not store.has_room_for(rows.message_item(message)):
        raise TurnRefused(400, "GENERATION_MESSAGE_TOO_LONG")


def _repeats(message: dict, draft: dict) -> bool:
    """Whether the stored `message` is the prompt `draft`."""
    def files(m: dict) -> list:
        return [a["attachmentId"] for a in m.get("attachments") or []]

    return (message.get("role") == "user" and message.get("text") == draft["text"] and files(message) == files(draft)
            and (message.get("toolResultsJson") or None) == draft["toolResultsJson"])


def _picked_instruction(account: str, prompt: dict) -> Optional[dict]:
    """The instruction the turn was picked with, {id, name, version, text}, as the account may read it; None without
    one, or when it can't be read, as in the proxy's flow. A version that isn't a number is the first, as there."""
    import ports

    instruction_id = prompt.get("instructionId")
    if not isinstance(instruction_id, str) or not instruction_id.strip():
        return None
    try:
        version = int(str(prompt.get("instructionVersion") or "").strip())
    except ValueError:
        version = 1
    name = None
    if (storage := ports.installed("storage")) is not None:
        from items import instructions
        from items.common import Refused

        try:
            found = instructions.get_version(storage, account, instruction_id, version)
        except Refused:
            found = {}
        name, text = found.get("name"), found.get("instruction")
    else:
        from graph.instruction_loader import get_instruction_text

        text = get_instruction_text(instruction_id, version, account)
    if not text:
        logger.warning("Instruction %s v%d can't be read for this turn", instruction_id, version)
        return None
    return {"id": instruction_id, "name": name, "version": str(version), "text": text}


async def start(store: TurnStore, ident: Identity, body: dict, ai_config: dict, *,
                run_id: Optional[str] = None, rates: Optional[cost.RateLookup] = None, beside: Optional[Turn] = None,
                keeper: Optional[str] = None) -> Turn:
    """Checks the request, stores its prompt and starts its run. That comes last: a run is paid for, so what can
    fail comes before it, all that the answer needs too (Turn.headers), and nothing that follows it fails the request.
    `beside` is the first turn of the same request, for another model: this one answers its prompt too. With a
    `keeper`, the machine this runs on, the run's row says whose the reply is to save. Whoever hears of an error asks
    that row (runs.withdraw) before the turn is run again."""
    import runs

    check(body, ai_config)
    prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
    text = prompt.get("prompt") if isinstance(prompt.get("prompt"), str) else ""
    attachments = _attachment_refs(prompt)
    tool_results = _tool_results(body)
    vendor = ids.vendor_name(ai_config["aiVendor"])
    model = ai_config.get("model") or ""
    client = body.get("client") or ident.client_app or CLIENT_REACT_APP
    account = ident.account_id
    test_run = bool(body.get("testRun"))
    max_in, model_max_out = _model_window(vendor, model)
    max_tokens = ai_config.get("maxTokens") or min(model_max_out or _DEFAULT_MAX_TOKENS, 16_000)
    conversation_id = body.get("conversationId") or ""
    instruction = await asyncio.to_thread(_picked_instruction, account, prompt)
    persona = instruction["text"] if instruction else ""
    draft = {
        "messageId": "", "conversationId": conversation_id, "customerId": account, "client": client,
        "role": "user", "text": text, "systemPrompt": persona, "previousMessageId": body.get("selectedResponseId") or None,
        "aiConfig": [{"aiVendor": vendor, "model": model, **({"maxTokens": ai_config["maxTokens"]} if ai_config.get("maxTokens") else {}),
                      **({"thinkingLevel": ai_config["thinkingLevel"]} if ai_config.get("thinkingLevel") else {})}],
        "instructionId": str(prompt.get("instructionId") or "") or None,
        "instructionVersion": str(prompt.get("instructionVersion") or "") or None,
        "attachments": attachments,
        "toolResultsJson": json.dumps(tool_results, separators=(",", ":")) if tool_results else None,
    }
    # Before a new conversation is made, so a refused first message leaves none behind; a
    # regenerated reply stores no prompt when its conversation has it.
    if not test_run and not (body.get("regenerateMessageId") and conversation_id):
        _require_storable(store, draft)
    if text or tool_results:
        fits = context.budget(max_in, max_tokens, persona, 0, _budget_cap())
        if fits is not None and context.measurable(text, json.dumps(tool_results) if tool_results else None,
                                                   sum(1 for a in attachments if context._kind(a["mediaType"]) == "image")) > fits:
            raise TurnRefused(400, "GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL", model=model)

    project_id = body.get("projectId") or None
    pending = ()
    if test_run:
        conversation_id = ""
    elif conversation_id:
        row = await asyncio.to_thread(store.conversation, account, conversation_id)
        if row is None:
            raise TurnRefused(403, "CONVERSATION_WRITE_FORBIDDEN")
        if row.get("archivedAt"):
            raise conversation_deleted()
        project_id = row.get("projectId") or None
        pending = row.get("pendingRuns") or ()  # read before the messages: a reply that is in neither doesn't exist
    else:
        conversation_id = str(uuid.uuid4())
        stamp = now_iso()
        space = await asyncio.to_thread(_agent_space, account, body.get("agentId"))
        await asyncio.to_thread(store.create_conversation, account, {
            "conversationId": conversation_id, "client": client,
            **({"projectId": body["projectId"]} if body.get("projectId") else {}),
            **({"space": space} if space == "build" else {}),
            "createdAt": stamp, "updatedAt": stamp,
        })

    messages = [] if test_run else await asyncio.to_thread(store.conversation_messages, account, conversation_id)
    parents = Parents(messages)
    by_id = parents.by_id
    named = previous = body.get("selectedResponseId") or None
    existing_user = None

    def prompt_id(follows: Optional[str]) -> str:
        return ids.user_message_id(conversation_id, text, follows, [a["attachmentId"] for a in attachments],
                                   [r["tool_call_id"] or "" for r in tool_results])

    if beside is not None:
        existing_user = by_id.get(beside.message_id)
        previous = beside.previous_message_id
    elif body.get("regenerateMessageId") and body.get("conversationId"):
        existing_user = by_id.get(body["regenerateMessageId"])
        if existing_user is not None and existing_user.get("role") != "user":
            existing_user = None
        previous = (existing_user or {}).get("previousMessageId") or previous
    if existing_user is None and previous not in by_id:
        # No id, or one that this conversation has no message of, as of a reply that wasn't saved: on from that reply's
        # prompt or the latest message, or with the same prompt when another model's request has stored it. One that
        # names a message is told from the prompt before it by that name, though its text may be the same.
        latest = parents.before(None, named)
        if named:
            existing_user = by_id.get(prompt_id(named))
        elif latest is not None and _repeats(latest, draft):
            existing_user = latest
        previous = existing_user.get("previousMessageId") if existing_user is not None else (latest or {}).get("messageId")
    if existing_user is not None and previous and previous not in by_id:
        previous = (parents.before(existing_user) or {}).get("messageId")
    previous = previous or None

    if existing_user is not None:
        message_id = existing_user["messageId"]
    elif test_run:
        message_id = str(uuid.uuid4())
    else:
        message_id = prompt_id(named or previous)
    latest_sequence = max((int(m.get("sequence") or 0) for m in messages), default=0)
    parent = by_id.get(previous) if previous else None
    sequence = max(int(parent.get("sequence") or 0) + 1, latest_sequence + 1) if parent else 0
    user_message = {**draft, "messageId": message_id, "conversationId": conversation_id, "previousMessageId": previous, "sequence": sequence}
    if not test_run and existing_user is None and message_id not in by_id:
        if body.get("regenerateMessageId"):
            _require_storable(store, user_message)
        await asyncio.to_thread(store.put_message, account, rows.message_item(user_message))

    window = context.build(previous, user_message, context.Settings(),
                           context.budget(max_in, max_tokens, persona, 0, _budget_cap()),
                           by_id.get, lambda reply_id: None, load_before=parents.before) if not test_run else context.Window([user_message])
    response_message_id = (str(uuid.uuid4()) if test_run else ids.response_message_id(message_id, vendor))
    # A reply's run can be told as ended before the reply is stored: until then its id is in the pending runs.
    due = {str(entry).split("\u001f", 1)[0] for entry in pending} if body.get("regenerateMessageId") else set()
    if existing_user is not None and (response_message_id in by_id or response_message_id in due
                                      or beside is not None and beside.response_message_id == response_message_id):
        # Another reply of the vendor to the same prompt: insert-only, the earlier one kept under its own id.
        response_message_id = str(uuid.uuid4())
    run_id = run_id or f"run_{uuid.uuid4().hex}"
    images, files = _images_and_files(attachments)
    memory_on = bool(memory_gate is not None and not test_run
                     and await asyncio.to_thread(memory_gate, account, body))
    snapshot = (await asyncio.to_thread(test_run_snapshot, account, body["agentId"])
                if test_run and test_run_snapshot is not None and body.get("agentId") else None)
    run_input = {
        "customer_id": account, "client": client, "data_type": "text", "request_source": "conversation",
        "raw_data": {"query_data": text, "images": images, "files": files},
        "llm_provider": provider_of(vendor), "llm_model": model, "llm_max_tokens": max_tokens,
        "conversation_history": _history(window), "system_prompt": persona or None,
        "agentic": body.get("agentic", True), "graph_id": body.get("agentId") or None,
        "graph_snapshot": snapshot,
        "thinking_level": ai_config.get("thinkingLevel") or None, "memory_enabled": memory_on,
        **({"memory_context": {"project_id": project_id, "conversation_id": conversation_id,
                               "response_message_id": response_message_id, "turn_started_at": now_iso()}}
           if memory_on else {}),
        "tools": _tools(body), "tool_choice": body.get("toolChoice"), "tool_results": tool_results,
        "response_schema": body.get("responseSchema"),
        "turn_id": None if (body.get("regenerateMessageId") or test_run) else message_id,
        "test_run": test_run, "runner_id": ident.runner_id,
        "coding_preference": coding_context(body, conversation_id) if ident.runner_id else None,
        "coding_instruction": instruction if ident.runner_id else None,
        "context_window": None if test_run else window.payload(conversation_id),
    }
    turn = Turn(run_id, account, conversation_id, message_id, response_message_id, vendor, model, client,
                previous, str(prompt.get("instructionId") or ""), str(prompt.get("instructionVersion") or ""),
                system_prompt=persona, sequence=sequence + 1, test_run=test_run, ai_config=user_message["aiConfig"][0],
                project_id=project_id, recorded=keeper is not None)
    if body.get("agentId") and not test_run:
        await asyncio.to_thread(_record_agent_use, account, body["agentId"])
    if not test_run and not body.get("conversationId") and text.strip() and client == CLIENT_REACT_APP:
        await asyncio.to_thread(store.set_title, account, conversation_id, " ".join(text.split())[:TITLE_CHARS])
    if not test_run:
        turn.pending_entry = pending_run_entry(response_message_id, run_id, vendor, model)
    try:
        if turn.pending_entry:
            await asyncio.to_thread(store.add_pending_run, account, conversation_id, turn.pending_entry)
        if keeper:
            await runs.start_run(run_id, run_input, turn.record(keeper), within=runs.START_WAIT_SEC)
        else:
            await runs.start_run(run_id, run_input)
    except runs.StartGivenUp:
        _in_background(let_go(store, turn), f"not-started-{run_id}")
        raise
    except BaseException as e:
        mine = not isinstance(e, runs.RunIdTaken) or e.withdrawn
        _in_background(_let_go_unless_started(store, turn, rates, mine), f"not-started-{run_id}")
        raise
    if not test_run:
        try:
            finalize_in_background(store, turn, rates)
        except Exception:
            logger.exception("Run %s has started, but this process doesn't save its reply", run_id)
    return turn


async def _status(run_id: str):
    from dbos import DBOS

    try:
        return await DBOS.get_workflow_status_async(run_id)
    except Exception:
        return None


@dataclass
class Collected:
    """What a run's events add up to, as the proxy's relay captures them."""
    text: str = ""
    usage: Optional[dict] = None
    activity: list = field(default_factory=list)
    tool_calls: Optional[str] = None
    web_sources: Optional[str] = None
    artifacts: list = field(default_factory=list)
    stop_reason: Optional[str] = None
    error: Optional[dict] = None
    terminal: Optional[dict] = None
    restarted: bool = False
    streamed: bool = False
    at: Optional[float] = None  # when it ended: the time of its last event, in seconds since 1970

    def feed(self, event: dict, from_start: bool = True) -> list[dict]:
        """The chunks one run event makes, after the scrub; captures it too."""
        if "status" in event and "run_id" in event:
            return self._terminal(event, from_start)
        out = []
        for chunk in (scrub(c) for c in frames.chunks_of_event(event)):
            kind = chunk["kind"]
            if kind == "content":
                self.streamed = True
                self.text += chunk["text"]
            elif kind == "content_reset":
                self.streamed, self.text = False, ""
            elif kind == "run_restarted":
                self.__init__(restarted=True)
            elif kind == "stop_reason":
                self.stop_reason = chunk["reason"]
            elif kind == "activity":
                self.activity.append(chunk["json"])
            elif kind == "tool_calls":
                self.tool_calls = chunk["json"]
            elif kind == "web_sources":
                self.web_sources = chunk["json"]
            elif kind == "generated_artifacts":
                self._artifacts(chunk["json"])
            elif kind == "usage":
                self.usage = chunk["usage"]
            elif kind == "error":
                self.error = {**chunk, "error_type": chunk.get("error_type") or "provider_error"}
            out.append(chunk)
        return out

    def _artifacts(self, raw: str) -> None:
        try:
            for a in json.loads(raw) or []:
                if isinstance(a, dict) and a.get("key") and all(x.get("key") != a["key"] for x in self.artifacts):
                    self.artifacts.append(a)
        except ValueError:
            pass

    def _terminal(self, event: dict, from_start: bool) -> list[dict]:
        self.terminal = event
        if event.get("usage"):
            self.usage = event["usage"]
        out = []
        answer = event.get("generated_response")
        if (self.restarted or (from_start and event.get("status") == "completed")) and not self.streamed \
                and isinstance(answer, str) and answer:
            self.text = answer
            out.append({"kind": "content", "text": answer})
        if event.get("generated_artifacts"):
            raw = json.dumps(event["generated_artifacts"], ensure_ascii=False, separators=(",", ":"))
            self._artifacts(raw)
            out.append({"kind": "generated_artifacts", "json": raw})
        error = frames.error_chunk(event)
        if error:
            self.error = scrub({**error, "error_type": error.get("error_type") or "provider_error"})
            out.append(self.error)
        return out


async def _saved(run_id: str) -> bool:
    """Holds `done` until the reply can be read, since the page asks for its usage next; False when it
    isn't stored by then. A save that hangs never keeps a reply from ending: `done` waits SAVE_WAIT_SEC
    at most, and the save goes on without it."""
    task = _finalizers.get(run_id)
    if task is None:
        return run_id not in _unsaved and await _saved_elsewhere(run_id)
    _ended[run_id].set()
    # Neither the limit nor a listener who leaves cancels the task: the reply is saved without them.
    await asyncio.wait({task}, timeout=SAVE_WAIT_SEC)
    if run_id in _unsaved:
        count("turn_done_unsaved_total", reason="failed")
        return False
    if run_id in _saving:
        count("turn_done_unsaved_total", reason="late")
        logger.warning("The reply of run %s is not saved after %s s", run_id, SAVE_WAIT_SEC)
        return False
    return True


async def read_to_its_end(run_id: str) -> None:
    """For whoever deletes the events of a run that has ended: returns when the finalizer here has read them, after
    SAVE_WAIT_SEC at most."""
    followed = _followed_events.get(run_id)
    if followed is not None:
        _ended[run_id].set()
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(followed.wait(), SAVE_WAIT_SEC)


async def _saved_elsewhere(run_id: str) -> bool:
    """The same for a run whose reply this process doesn't save: its row says how far the machine that does has come."""
    import runs

    until = time.monotonic() + SAVE_WAIT_SEC
    while True:
        try:
            reply = (await runs.record_of(run_id)).get("reply")
        except Exception:
            logger.warning("What became of the reply of run %s can't be read", run_id, exc_info=True)
            return True
        if reply != REPLY_DUE:
            return reply != REPLY_LOST
        if time.monotonic() >= until:
            return False
        await asyncio.sleep(POLL_SEC)


def _done(framer: frames.Framer, status: str, error: Optional[dict], saved: bool) -> str:
    """The `done` frame; a reply that ended in an error of its own says that one."""
    if not saved and error is None:
        return framer.done("error", REPLY_NOT_SAVED)
    return framer.done(status, error)


async def stream(run_id: str, from_seq: int = 0,
                 disconnected: Optional[Callable[[], "asyncio.Future"]] = None) -> AsyncIterator[str]:
    """The run's frames from `from_seq` to its end: the heartbeat, the run frame,
    every event's frames stamped with its seq, and `done`."""
    import run_events

    yield frames.HEARTBEAT
    try:
        clock = await run_events.elapsed_ms(run_id)
    except Exception:
        clock = None
    # A run that has logged no step yet is at the start of its clock: the run frame always says where.
    clock = 0 if clock is None else clock
    framer = frames.Framer()
    yield framer.frame({"kind": "run_started", "run_id": run_id, "from_seq": from_seq, "elapsed_ms": clock})
    collected = Collected()
    last, quiet = from_seq, 0.0
    parked = await run_events.awaiting_input(run_id)
    while True:
        if disconnected is not None and await disconnected():
            return
        rows_ = await run_events.read_since(run_id, last)
        if rows_:
            quiet = 0.0
            for row in rows_:
                last = row["seq"]
                framer.frame({"kind": "position", "seq": row["seq"]})
                event = row["event"] or {}
                for chunk in collected.feed(event, from_start=from_seq == 0):
                    out = framer.frame(chunk)
                    if out:
                        yield out
                parked = "awaiting_input" in event
                if row["terminal"]:
                    saved = await _saved(run_id)
                    yield _done(framer, "error" if collected.error else "ok", collected.error, saved)
                    return
            continue
        st = await _status(run_id)
        if st is not None and st.status in _TERMINAL_STATES:
            for row in await run_events.read_since(run_id, last):
                last = row["seq"]
                framer.frame({"kind": "position", "seq": row["seq"]})
                for chunk in collected.feed(row["event"] or {}, from_start=from_seq == 0):
                    out = framer.frame(chunk)
                    if out:
                        yield out
            saved = await _saved(run_id)
            if st.status == "CANCELLED":
                yield _done(framer, "cancelled", None, saved)
            elif collected.terminal is not None:
                yield _done(framer, "error" if collected.error else "ok", collected.error, saved)
            else:
                yield framer.frame({"kind": "stop_reason", "reason": STOP_REASON_INTERRUPTED})
                yield _done(framer, "error", None, saved)
            return
        await asyncio.sleep(POLL_SEC)
        quiet += POLL_SEC
        if quiet >= KEEPALIVE_SEC:
            quiet = 0.0
            if parked:
                yield " "


def _usage_breakdown(usage: dict) -> dict:
    return {
        "input_tokens": usage.get("input_tokens") or 0, "output_tokens": usage.get("output_tokens") or 0,
        "cache_read_tokens": usage.get("cache_read_tokens") or 0,
        "cache_write_tokens": usage.get("cache_creation_tokens") or 0,
        "audio_input_tokens": usage.get("audio_input_tokens") or 0,
        "audio_output_tokens": usage.get("audio_output_tokens") or 0,
    }


def _by_model(usage: dict) -> list[dict]:
    out = []
    for key, bucket in (usage.get("by_model") or {}).items():
        provider, _, model = key.partition("/")
        if not model or not isinstance(bucket, dict):
            continue
        out.append({"vendor": provider, "model": model, "input_tokens": bucket.get("input_tokens") or 0,
                    "output_tokens": bucket.get("output_tokens") or 0,
                    "cache_read_tokens": bucket.get("cache_read_tokens") or 0,
                    "cache_write_tokens": bucket.get("cache_creation_tokens") or 0,
                    "reasoning_tokens": bucket.get("reasoning_tokens") or 0})
    return out


def reply_item(turn: Turn, collected: Collected, status: str, rates: cost.RateLookup) -> dict:
    """The assistant Message row of a finished run, as the proxy writes it."""
    usage = collected.usage or {}
    priced = cost.turn_cost(rates, turn.ai_vendor, turn.model, _usage_breakdown(usage),
                            usage.get("reasoning_tokens"), _by_model(usage)) if usage else None
    stop = collected.stop_reason
    if status == "cancelled":
        stop = STOP_REASON_CANCELLED
    elif status == "interrupted":
        stop = STOP_REASON_INTERRUPTED
    extra = {k: v for k, v in (usage.get("extra") or {}).items() if isinstance(v, int)}
    message = {
        "messageId": turn.response_message_id, "conversationId": turn.conversation_id, "customerId": turn.account_id,
        "client": turn.client, "role": "assistant", "text": collected.text, "systemPrompt": turn.system_prompt,
        "aiConfig": [turn.ai_config], "previousMessageId": turn.message_id, "sequence": turn.sequence,
        "toolCallsJson": collected.tool_calls, "webSourcesJson": collected.web_sources,
        "attachments": [{"attachmentId": a.get("artifact_id") or a["key"].rsplit("/", 1)[-1], "s3Key": a["key"],
                         "mediaType": a.get("media_type") or context.DEFAULT_MEDIA_TYPE, "filename": a.get("filename")}
                        for a in collected.artifacts],
        "inputTokens": usage.get("input_tokens") if usage else None,
        "outputTokens": usage.get("output_tokens") if usage else None,
        "totalTokens": usage.get("total_tokens") if usage else None,
        "tokensReadFromCache": usage.get("cache_read_tokens") if usage else None,
        "tokensWrittenToCache": usage.get("cache_creation_tokens") if usage else None,
        "reasoningTokens": usage.get("reasoning_tokens") if usage else None,
        "audioInputTokens": usage.get("audio_input_tokens") or None,
        "audioOutputTokens": usage.get("audio_output_tokens") or None,
        "extraTokens": extra,
        "costUsd": (priced or {}).get("cost_usd"), "reasoningCostUsd": (priced or {}).get("reasoning_cost_usd"),
        "usageByModel": (priced or {}).get("shares") or [],
        "activityJson": "[" + ",".join(collected.activity) + "]" if collected.activity else None,
        "stopReason": stop, "errorJson": rows.error_json(collected.error),
    }
    return rows.message_item(message)


async def _priced_reply(turn: Turn, collected: Collected, status: str, rates: cost.RateLookup) -> dict:
    """The reply's row with the prices `rates` finds within RATES_WAIT_SEC, else with the bundled ones."""
    try:
        return await asyncio.wait_for(asyncio.to_thread(reply_item, turn, collected, status, rates), RATES_WAIT_SEC)
    except asyncio.TimeoutError:
        logger.warning("Reply %s is priced without the catalog", turn.response_message_id)
        return reply_item(turn, collected, status, cost.bundled_rates)


async def _events_since(run_id: str, last: int, ended: Optional[asyncio.Event]) -> list[dict]:
    """The run's events after `last`, read again after every pause of READ_RETRY_SEC while the read
    fails: a run outlives a database that is away for a while. `ended` cuts a pause short."""
    import run_events

    for pause in READ_RETRY_SEC:
        try:
            return await run_events.read_since(run_id, last)
        except Exception:
            logger.warning("The events of run %s can't be read: again in %s s", run_id, pause, exc_info=True)
        await _until(ended, pause)
    return await run_events.read_since(run_id, last)


async def follow(run_id: str, ended: Optional[asyncio.Event] = None) -> tuple[Collected, str]:
    """Reads a run to its end, whoever else watches it: what it added up to and how it ended. Its last event has the
    whole answer, which stands for the text when some of the events before that are gone."""
    collected, last, whole = Collected(), 0, True

    def take(row: dict) -> None:
        nonlocal last, whole
        whole, last = whole and row["seq"] == last + 1, row["seq"]
        collected.feed(row["event"] or {})
        collected.at = row["at"]
        answer = (collected.terminal or {}).get("generated_response")
        if not whole and isinstance(answer, str) and answer:
            collected.text = answer

    while True:
        rows_ = await _events_since(run_id, last, ended)
        for row in rows_:
            take(row)
        if collected.terminal is not None:
            return collected, "error" if collected.error else "ok"
        if not rows_:
            st = await _status(run_id)
            if st is not None and st.status in _TERMINAL_STATES:
                for row in await _events_since(run_id, last, ended):
                    take(row)
                if collected.at is None and st.completed_at:
                    collected.at = st.completed_at / 1000
                if st.status == "CANCELLED":
                    return collected, "cancelled"
                return collected, "error" if collected.terminal is not None else "interrupted"
            await _until(ended, POLL_SEC)


async def _until(ended: Optional[asyncio.Event], seconds: float) -> None:
    """Sleeps for `seconds`, or until `ended` is set; one set is one waking."""
    if ended is None:
        return await asyncio.sleep(seconds)
    try:
        await asyncio.wait_for(ended.wait(), seconds)
    except asyncio.TimeoutError:
        return
    ended.clear()


def finalize_in_background(store: TurnStore, turn: Turn, rates: Optional[cost.RateLookup] = None) -> asyncio.Task:
    """The finalize of a turn on its own task, which _finalizers holds until it ends."""
    run_id = turn.run_id
    _saving.add(run_id)
    _ended[run_id] = asyncio.Event()
    _followed_events[run_id] = turn.followed
    task = _finalizers[run_id] = asyncio.create_task(finalize(store, turn, rates, _ended[run_id]), name=f"finalize-{run_id}")

    def over(ended: asyncio.Task) -> None:
        _finalizers.pop(run_id, None)
        _ended.pop(run_id, None)
        _followed_events.pop(run_id, None)
        _saving.discard(run_id)
        _run_over.discard(run_id)
        error = None if ended.cancelled() else ended.exception()
        if error is not None and not isinstance(error, ReplyNotSaved):  # which _not_saved has logged
            logger.error("The finalizer of run %s failed", run_id, exc_info=error)

    task.add_done_callback(over)
    return task


async def _followed(turn: Turn, ended: Optional[asyncio.Event]) -> tuple[Collected, str]:
    """follow(), with the outcome on the turn for whoever waits for no more than that (finalized)."""
    import runs

    try:
        collected, status = await follow(turn.run_id, ended)
        if status == STOP_REASON_INTERRUPTED and turn.kept_in_row() and (await runs.record_of(turn.run_id)).get("reply") == runs.NEVER_RAN:
            status = runs.NEVER_RAN
        # When it ended, not when that was read: of two replies with one id the store keeps the one that ended last.
        turn.ended_at = turn.ended_at or (now_iso() if collected.at is None else iso(collected.at))
        _run_over.add(turn.run_id)
        turn.outcome = {"text": collected.text, "usage": collected.usage or {}, "status": status, "error": collected.error}
        return collected, status
    except Exception:
        if turn.kept_in_row():
            _remember_unsaved(turn.run_id)
            logger.warning("Run %s can't be followed: its reply stays due", turn.run_id, exc_info=True)
        else:
            _not_saved(turn)
        raise
    finally:
        turn.followed.set()


async def _save(store: TurnStore, turn: Turn, item: dict) -> None:
    """Stores the reply, again and again while the store is away: for REPLY_SAVE_SEC, or for SAVE_WAIT_SEC when the
    replies that wait already take MAX_WAITING_BYTES. A thread is held for one try only, so none waits for another's end."""
    memory = max(LEAST_WAITING_BYTES, sum(sys.getsizeof(value) for value in item.values()))
    has_room = sum(_waiting.values()) + memory <= MAX_WAITING_BYTES
    if has_room:
        _waiting[turn.run_id] = memory
    until = time.monotonic() + (REPLY_SAVE_SEC if has_room else SAVE_WAIT_SEC)
    put = functools.partial(contextvars.copy_context().run, store.put_message, turn.account_id, item, at=turn.ended_at)
    longest = 0.025
    try:
        while True:
            try:
                return await asyncio.get_running_loop().run_in_executor(store.save_threads, put)
            except StoreAway:
                pause = random.uniform(0, longest)
                if time.monotonic() + pause >= until:
                    raise
            await asyncio.sleep(pause)
            longest = min(SAVE_PAUSE_MAX_SEC, longest * 2)
    finally:
        _waiting.pop(turn.run_id, None)


def _not_saved(turn: Turn) -> None:
    """The reply is stored nowhere, and nothing more will be tried. Called while its failure is handled."""
    _remember_unsaved(turn.run_id)
    count("turn_reply_lost_total")
    logger.error("The reply of run %s was not saved", turn.run_id, exc_info=True)


async def finalize(store: TurnStore, turn: Turn, rates: Optional[cost.RateLookup] = None,
                   ended: Optional[asyncio.Event] = None) -> dict:
    """Writes the reply once the run ends, and the conversation's bookkeeping. `ended` makes it
    look at once instead of at its next turn. In a conversation deleted meanwhile, or when a reply
    with its id that ended later is there, only the usage is recorded: the model was paid. So is
    that of a reply the store doesn't take, which raises ReplyNotSaved once the rest is done, as
    does a run that can't be followed to its end: where its row keeps the reply due, it is taken up later.
    A run that never ran has no reply, and its row says so already.
    Whatever this raises, the run is in _unsaved first."""
    import runs

    try:
        collected, status = await _followed(turn, ended)
    except Exception as e:
        if not turn.kept_in_row():
            await let_go(store, turn)
        raise ReplyNotSaved(turn.response_message_id) from e
    item, dropped, failure = None, False, None
    answered = bool(collected.text or collected.tool_calls or status == "interrupted")
    kept = status == "cancelled" or answered or collected.error is not None
    if not kept:
        _saving.discard(turn.run_id)
        if status != runs.NEVER_RAN:
            await _over(turn, REPLY_SAVED)

    async def add_usage() -> None:
        try:
            from turn_semantics.usage import llm_rollup

            await asyncio.to_thread(store.add_usage, turn.account_id, llm_rollup(item, _shares_of(item), now_iso()[:10]))
        except Exception:
            logger.warning("Usage of reply %s not recorded", turn.response_message_id, exc_info=True)

    try:
        if kept:
            try:
                item = await _priced_reply(turn, collected, status, rates or cost.bundled_rates)
                await _save(store, turn, item)
            except TurnRefused:
                dropped = True
                logger.info("Reply %s is not kept: its conversation was deleted", turn.response_message_id)
            except NewerReplyStored:
                dropped = True
                logger.info("The reply of run %s is not kept: one with its id that ended later is stored", turn.run_id)
            except Exception as e:
                failure = e
                _not_saved(turn)
            _saving.discard(turn.run_id)
            if failure is None:
                _unsaved.pop(turn.run_id, None)
            if dropped or failure is not None:
                # One that is stored nowhere is taken up again for as long as its row says that it is due.
                await _over(turn, REPLY_SAVED if failure is None else REPLY_LOST, add_usage)
            else:
                await _over(turn, REPLY_SAVED)
                await add_usage()
            if not dropped and failure is None:
                try:
                    await asyncio.to_thread(store.touch_conversation, turn.account_id, turn.conversation_id,
                                            {turn.ai_vendor}, status != "cancelled")
                except Exception:
                    logger.warning("Conversation %s not marked replied", turn.conversation_id, exc_info=True)
    finally:
        await let_go(store, turn)
    if failure is not None:
        raise ReplyNotSaved(turn.response_message_id) from failure
    if not turn.test_run and not dropped and collected.text and collected.error is None and status not in ("cancelled", "error"):
        for listener in list(turn_finished):
            try:
                listener(turn, turn.outcome)
            except Exception:
                logger.warning("A turn listener failed for reply %s", turn.response_message_id, exc_info=True)
    return turn.outcome


def _remember_unsaved(run_id: str) -> None:
    _unsaved[run_id] = None
    while len(_unsaved) > MAX_UNSAVED:
        _unsaved.popitem(last=False)


def _in_background(work, name: str) -> None:
    task = asyncio.create_task(work, name=name)
    _dropping.add(task)
    task.add_done_callback(_dropping.discard)


async def _again(done: Callable[[], Awaitable[bool]]) -> None:
    for pause in PENDING_RETRY_SEC:
        await asyncio.sleep(pause)
        if await done():
            return


async def _let_go_unless_started(store: TurnStore, turn: Turn, rates: Optional[cost.RateLookup], mine: bool) -> None:
    """After a start that failed: a run that goes on all the same is followed to its end, by this start when it is
    its own (`mine`), else its mark goes."""
    import runs

    record = None
    for pause in (0, *PENDING_RETRY_SEC):
        await asyncio.sleep(pause)
        try:
            record = await runs.withdraw(turn.run_id)
            break
        except Exception:
            logger.warning("Whether run %s has started can't be read", turn.run_id, exc_info=True)
    if record is None or record.get("reply") in (REPLY_SAVED, REPLY_LOST):
        await let_go(store, turn)
    elif mine and not turn.test_run:
        finalize_in_background(store, turn, rates)


async def _over(turn: Turn, reply: str, then: Optional[Callable[[], Awaitable[None]]] = None) -> None:
    """Notes in the run's row that its reply is nobody's to save any more, in the background when that fails. `then`
    is done after that: until it is noted another may take the reply up, and do the same."""
    async def noted() -> bool:
        done = not turn.kept_in_row() or await _noted(turn, reply)
        if done and then is not None:
            await then()
        return done

    if not await noted():
        _in_background(_again(noted), f"note-end-{turn.run_id}")


async def _noted(turn: Turn, reply: str) -> bool:
    import runs

    try:
        await asyncio.wait_for(runs.note_reply(turn.run_id, reply), SAVE_WAIT_SEC)
        return True
    except Exception:
        logger.warning("Run %s: that its reply is %s can't be noted", turn.run_id, reply, exc_info=True)
        return False


async def already_saved(store: TurnStore, turn: Turn, at: float) -> bool:
    """For a reply still due of a run that ended at `at`: whether it is stored all the same. Then no more is done with
    it than to note that: it was stored whole, and its usage counted."""
    if await asyncio.to_thread(store.reply_time, turn.account_id, turn.conversation_id, turn.response_message_id) != iso(at):
        return False
    await _over(turn, REPLY_SAVED)
    await let_go(store, turn)
    return True


async def give_up(store: TurnStore, run_id: str, turn: Optional[Turn]) -> None:
    """For a reply still due that nobody saves any more: noted, counted and logged. `turn` is None when the row doesn't tell of it."""
    import runs

    await runs.note_reply(run_id, REPLY_LOST)
    count("turn_reply_lost_total")
    logger.error("The reply of run %s was not saved: nobody can any more", run_id)
    if turn is not None:
        await let_go(store, turn)


async def let_go(store: TurnStore, turn: Turn) -> None:
    """Takes the run out of its conversation's pending set, in the background when the store refuses: one left
    there shows on every reload as a reply still being written."""
    if turn.pending_entry and not await _pending_dropped(store, turn):
        _in_background(_again(lambda: _pending_dropped(store, turn)), f"drop-pending-{turn.run_id}")


async def _pending_dropped(store: TurnStore, turn: Turn) -> bool:
    try:
        await asyncio.to_thread(store.remove_pending_run, turn.account_id, turn.conversation_id, turn.pending_entry)
        return True
    except Exception:
        logger.warning("Run %s is still pending in its conversation", turn.run_id, exc_info=True)
        return False


def _shares_of(item: dict) -> list[dict]:
    """The cost shares a reply row carries (usageByModelJson) back in cost.turn_cost's form."""
    try:
        rows_ = json.loads(item.get("usageByModelJson") or "[]")
    except ValueError:
        return []
    return [{"vendor": r["aiVendor"], "model": r["model"], "input_tokens": r.get("inputTokens", 0),
             "output_tokens": r.get("outputTokens", 0), "cache_read_tokens": r.get("tokensReadFromCache", 0),
             "cost_usd": r.get("costUsd")} for r in rows_]


async def finalized(store: TurnStore, turn: Turn) -> dict:
    """What the turn's run came to, and whether its reply is `saved`: that is waited for as long as a
    stream's `done` waits (_saved). A run that was started never raises here: it was paid for, and
    whoever hears of an error starts another."""
    if turn.run_id not in _finalizers and not turn.followed.is_set():
        finalize_in_background(store, turn)
    await turn.followed.wait()
    saved = await _saved(turn.run_id)
    if turn.outcome is None:
        return {"text": "", "usage": {}, "status": STOP_REASON_INTERRUPTED, "error": None, "saved": False}
    return {**turn.outcome, "saved": saved}


async def replies_stored(within: float) -> bool:
    """For a host that stops: waits, `within` seconds at most, until every run that has ended has its reply stored or
    given up, and says whether that is so. A run that still goes on isn't waited for."""
    until = time.monotonic() + within
    if _ended:
        for ended in _ended.values():
            ended.set()
        await asyncio.sleep(POLL_SEC)
    while open_ := [task for run_id, task in _finalizers.items() if run_id in _run_over]:
        left = until - time.monotonic()
        if left <= 0:
            logger.error("Stopped with %s replies not saved", len(open_))
            return False
        await asyncio.wait(open_, timeout=left)
        await asyncio.sleep(0)  # their callbacks take them out
    return True
