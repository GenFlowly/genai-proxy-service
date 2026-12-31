"""A fake of the proxy's `/api/v1/sync/build` for the sync client's tests, the
Python twin of desktop-app/test/sync/fakeSyncServer.ts: conversations with
their pins, projects, messages insert-only, tombstones, parts and instructions
with server ids and versions (a part's change re-rendered into the instructions
that follow it), Code agents, coding jobs, the settings (connectors, Mac-run
servers, coding preferences, each Mac's keys) with their snapshot and hash, last
writer wins by updatedAt, a clock clamp, a cursor over every change, the
server's caps and codes, and the knobs a test turns (failures, dropped
connections, lost replies, a minimum app version).

It is as strict as the proxy wherever one of them compares times. A pushed row
is taken only when it is later than what is there, never at the same time, and
one that isn't is dropped without a word. A conversation has three clocks:
`updatedAt` for its title, project, agent and read mark, `pinUpdatedAt` for its
pin, and `activityAt`, which orders the lists and which no push compares. The
website moves them as the proxy's own routes do (web_title and the others). A
part, an instruction and an agent get the server's time, not the Mac's. A pushed
instruction is compared with its last edit (`editedAt`): a version that a part's
change or deletion made of it is none (VersionReason.OF_A_PART), and a part it
places that is gone by now is the text it last showed there.

It is reached as the sidecar reaches the proxy, through the app:
harness.FakeCloud calls `respond`. It answers Chat rows only when asked with
`spaces`, and the memory operations only when asked with `kinds=memoryOps` (one
CREATE per live memory the first time, the cursor remembering with a trailing
`m`). A pull from the start leaves out what the account no longer has, and says
nothing of it (the cursor's `h`: up to which change that is); a push's
`memoryOps` apply once by id in the order they happened, a later change winning
(UA-632), and its `usage` rows add to the rollup once each by the Mac's number
(UA-639).

Also the blob sync's server half (UA-638): `/api/v1/sync/blobs` answering
presigned-looking URLs of the fake bucket, `blobs`, which `respond_s3` serves.
"""
import hashlib
import json
import re
import threading
import time
import uuid
from typing import Callable, Optional

UUID_V4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
# Any RFC 4122 UUID, for messages alone (BuildSyncService.UUID): the engine names a turn's messages by
# content (turn_semantics/ids.py, version 3), as the Kotlin turn path always did; every other table is v4.
UUID_ANY = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
SERVER_ITEM = re.compile(r"^(PRT|INS)-[0-9a-f-]{36}$", re.I)
RUNNER_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
LOCAL_SERVER_ID = re.compile(r"^lms_[0-9a-f]{32}$")
NAME_SHAPE = re.compile(r"^[a-z][a-z0-9_]{2,63}$")
CLOCK_AHEAD_S = 5 * 60
MAX_TITLE_LENGTH = 200
NEW_CONVERSATION = {"title": None, "projectId": None, "pinnedAt": None, "pinUpdatedAt": None, "lastReadAt": None, "lastReplyAt": None,
                    "agentId": None, "parentConversationId": None, "space": "build"}
MAX_ROWS = 500
MAX_BYTES = 5 * 1024 * 1024
# What the database keeps of one row: the server refuses a larger one, whatever it is, and takes the rest. A job is many rows there.
MAX_ROW_BYTES = 400 * 1024
DEFAULT_LIMIT = 200
MAX_LIMIT = 200
FAKE_ACCOUNT = "me"
BUCKET = "https://attachments.test/"
SETTINGS_TABLES = ("connectors", "localMcpServers", "codingPreferences")
SCOPES = ("chat", "project", "agent")
LEVELS = ("read", "edit", "edit_and_run")
BUILT_IN_TOOL_TYPES = {"WEB_SEARCH"}
KINDS = ("memoryOps", "usage")
MEMORY_OP_ID = re.compile(r"^MEMOP#[0-9]{13}#[0-9a-f-]{36}$", re.I)
MEMORY_ID = re.compile(r"^MEM#[0-9a-f-]{36}$", re.I)
MEMORY_OPS = ("CREATE", "SET_TEXT", "SET_PLACEMENTS", "DELETE")
MEMORY_CHANGE_TYPES = ("LEARNED", "UPDATED", "ADDED_BY_YOU", "EDITED_BY_YOU", "MOVED", "COPIED", "REMOVED_FROM_PROJECT", "LEGACY", "REMOVED_BY_YOU")
USAGE_DATE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}#[a-z_]+#[^#]{1,64}#[^#]{1,128}$")


def iso(seconds: float) -> str:
    from hosts.mac.sync.state import iso as _iso

    return _iso(seconds)


def _agent_id() -> str:
    """As the proxy's generateGraphId: a form its push doesn't take back for an agent (`_bad_id`)."""
    return f"GRP{uuid.uuid4().hex[:12].upper()}"


def _version(text: str) -> tuple:
    return tuple(int(p) for p in re.findall(r"\d+", text)[:3])


class Refusal(Exception):
    def __init__(self, code: str, **params):
        super().__init__(code)
        self.code = code
        self.params = {k: str(v) for k, v in params.items()}


class FakeSyncServer:
    def __init__(self, clock: Callable[[], float] = time.time):
        self.clock = clock
        self.conversations: dict[str, dict] = {}
        self.projects: dict[str, dict] = {}
        self.messages: dict[str, dict] = {}
        # Parts and instructions by server id: {id, clientId, updatedAt, deletedAt, name, creator, role, creatorName, visibility, versions[]}.
        self.parts: dict[str, dict] = {}
        self.instructions: dict[str, dict] = {}
        self.agents: dict[str, dict] = {}
        self.jobs: dict[str, dict] = {}
        # The settings: tool rows by name, Mac-run servers by id, preferences by "scope#id", key names the cloud holds.
        self.tools: dict[str, dict] = {}
        self.local_servers: dict[str, dict] = {}
        self.preferences: dict[str, dict] = {}
        self.tool_credentials: set[str] = set()
        # The `savedAt` of each, which a server before UA-890 (None) doesn't say.
        self.key_times: Optional[dict[str, str]] = {}
        # The memories by id and every operation by id (`seq` None for one taken without a change); ids to refuse as a lost race.
        self.memories: dict[str, dict] = {}
        self.memory_ops: dict[str, dict] = {}
        self.memory_changed: set[str] = set()
        # The ids of parts, instructions and agents that other changes keep overtaking.
        self.overtaken: set[str] = set()
        # The usage rollup by `usageDate` and the last number added per Mac (the runner id).
        self.usage: dict[str, dict] = {}
        self.usage_seq: dict[str, int] = {}
        self.changes: list[tuple[int, str, str]] = []
        self.seq = 0
        self.pushes: list[dict] = []
        self.pulls: list[dict] = []
        self.refusals: list[dict] = []
        # (table, id) of a row to refuse whatever is in it, to the code it gets; a job goes by its job id, a usage row by its day.
        self.refuse: dict[tuple[str, str], str] = {}
        # {"status", "body"?, "remaining"}: the next n calls answer this instead.
        self.failures: Optional[dict] = None
        # Connections closed without an answer (no connection), and push replies lost after they were applied.
        self.drops = 0
        self.lose_replies = 0
        self.minimum_version: Optional[str] = None
        # The fake bucket and what the blob sync did with it.
        self.blobs: dict[str, bytes] = {}
        self.blob_types: dict[str, str] = {}
        self.blob_asks: list[dict] = []
        self.blob_puts: list[str] = []
        self.blob_gets: list[str] = []
        self.blob_url_ttl_s = 900
        self.lock = threading.RLock()

    def dropped(self) -> bool:
        """Whether this call finds no connection."""
        with self.lock:
            self.drops, dropped = max(0, self.drops - 1), self.drops > 0
            return dropped

    # --- what another client did -------------------------------------------------------
    def now_iso(self) -> str:
        return iso(self.clock())

    def put_conversation(self, row: dict) -> None:
        """The row as another client left it at its `updatedAt`, its pin with it unless that has a time of its own."""
        with self.lock:
            existing = self.conversations.get(row["id"], {})
            pinned = {"pinUpdatedAt": row.get("updatedAt")} if row.get("pinnedAt") != existing.get("pinnedAt") else {}
            self.conversations[row["id"]] = {**NEW_CONVERSATION, "client": "REACT_APP", **existing, "activityAt": row.get("updatedAt"), **pinned, **row}
            self._record("conversations", row["id"])

    def _web(self, conversation_id: str, clock: Optional[str], touches: bool, **changes) -> None:
        """One of the proxy's own writes to a conversation (ConversationRepository.stampSynced): `clock` is now, and so is its activity when it `touches`."""
        with self.lock:
            row, now = self.conversations[conversation_id], self.now_iso()
            row.update({**changes, **({clock: now} if clock else {}), **({"activityAt": now} if touches else {})})
            self._record("conversations", conversation_id)

    def _is_chat(self, conversation_id: str) -> bool:
        return self.conversations[conversation_id].get("space") == "chat"

    def web_title(self, conversation_id: str, title: str) -> None:
        self._web(conversation_id, "updatedAt", self._is_chat(conversation_id), title=title)

    def web_pin(self, conversation_id: str, pinned: bool = True) -> None:
        self._web(conversation_id, "pinUpdatedAt", self._is_chat(conversation_id), pinnedAt=self.now_iso() if pinned else None)

    def web_project(self, conversation_id: str, project_id: Optional[str]) -> None:
        self._web(conversation_id, "updatedAt", project_id is not None, projectId=project_id)

    def web_read(self, conversation_id: str) -> None:
        self._web(conversation_id, "updatedAt", False, lastReadAt=self.now_iso())

    def web_turn(self, conversation_id: str, prompt: str, reply: str) -> None:
        """A turn on the website: its two messages, the time of its reply, and the person reads it."""
        with self.lock:
            asked, answered = str(uuid.uuid4()), str(uuid.uuid4())
            self.put_message({"id": asked, "conversationId": conversation_id, "role": "user", "text": prompt})
            self.put_message({"id": answered, "conversationId": conversation_id, "role": "assistant", "text": reply, "previousMessageId": asked})
            self._web(conversation_id, None, True, lastReplyAt=self.now_iso())
            self.web_read(conversation_id)

    def put_project(self, row: dict) -> None:
        with self.lock:
            self.projects[row["id"]] = {"space": "build", **self.projects.get(row["id"], {}), **row}
            self._record("projects", row["id"])

    def put_message(self, row: dict) -> None:
        with self.lock:
            base = {"role": "assistant", "text": "", "previousMessageId": None, "createdAt": self.now_iso(), "aiConfig": []}
            self.messages[row["id"]] = {**base, **row, "sequence": self._sequence_for(row["conversationId"])}
            self._record("messages", row["id"])

    def delete_conversation(self, conversation_id: str, deleted_at: Optional[str] = None) -> None:
        with self.lock:
            stamp = deleted_at or self.now_iso()
            row = self.conversations.get(conversation_id)
            if row is not None:
                self.conversations[conversation_id] = {**row, "deletedAt": stamp, "updatedAt": stamp}
                self._record("conversations", conversation_id)

    def put_agent(self, row: dict) -> dict:
        """A Code agent made or changed on the website: `spec` as the export gives it."""
        with self.lock:
            agent_id = row.get("id") or _agent_id()
            agent = {"id": agent_id, "clientId": None, "updatedAt": self.now_iso(), **self.agents.get(agent_id, {}), **row}
            self.agents[agent_id] = agent
            self._record("agents", agent_id)
            return agent

    def delete_agent(self, agent_id: str) -> None:
        with self.lock:
            row = self.agents.get(agent_id)
            if row is not None:
                stamp = self.now_iso()
                self.agents[agent_id] = {**row, "deletedAt": stamp, "updatedAt": stamp}
                self._record("agents", agent_id)

    def put_part(self, *, id: Optional[str] = None, name: str, text: str, creator: str = FAKE_ACCOUNT, role: str = "OWNER",
                 creator_name: Optional[str] = None, visibility: str = "private", updated_at: Optional[str] = None) -> dict:
        """A part made or changed on another client: its next version, its followers re-rendered."""
        with self.lock:
            stamp = updated_at or self.now_iso()
            part_id = id or f"PRT-{uuid.uuid4()}"
            item = self.parts.get(part_id) or {"id": part_id, "clientId": None, "deletedAt": None, "creator": creator, "role": role,
                                                "creatorName": creator_name, "visibility": visibility, "versions": []}
            item.update({"name": name, "updatedAt": stamp, "editedAt": stamp})
            item["versions"].append({"name": name, "text": text})
            self.parts[part_id] = item
            self._record("parts", part_id)
            self._rerender_followers(part_id)
            return item

    def put_instruction(self, *, id: Optional[str] = None, name: str, blocks: list, creator: str = FAKE_ACCOUNT, role: str = "OWNER",
                        updated_at: Optional[str] = None, edited: bool = True) -> dict:
        """An instruction made or changed on another client: its blocks rendered here as its next version.
        Not `edited`: a part's deletion made it."""
        with self.lock:
            instruction_id = id or f"INS-{uuid.uuid4()}"
            item = self.instructions.get(instruction_id) or {"id": instruction_id, "clientId": None, "deletedAt": None, "creator": creator,
                                                              "role": role, "creatorName": None, "versions": []}
            item.update({"name": name, "updatedAt": updated_at or self.now_iso()})
            if edited:
                item["editedAt"] = item["updatedAt"]
            item["versions"].append(self._rendered(name, blocks))
            self.instructions[instruction_id] = item
            self._record("instructions", instruction_id)
            return item

    def delete_item(self, table: str, item_id: str, deleted_at: Optional[str] = None) -> None:
        with self.lock:
            item = (self.parts if table == "parts" else self.instructions).get(item_id)
            if item is not None:
                stamp = deleted_at or self.now_iso()
                item.update({"deletedAt": stamp, "updatedAt": stamp})
                self._record(table, item_id)

    def web_delete_part(self, part_id: str) -> None:
        """Deleted by its creator: a box of it in their own instructions becomes the text it showed."""
        from items.instructions import part_as_text

        with self.lock:
            for item in [i for i in self.instructions.values() if not i.get("deletedAt")]:
                latest = item["versions"][-1]
                if not any(b.get("type") == "part" and b.get("partId") == part_id for b in latest["blocks"]):
                    continue
                shown = (latest["frozen"].get(part_id) or {}).get("text", "")
                self.put_instruction(id=item["id"], name=item["name"], blocks=part_as_text(latest["blocks"], part_id, shown), edited=False)
            self.delete_item("parts", part_id)

    def text_of(self, instruction_id: str) -> str:
        item = self.instructions.get(instruction_id)
        return item["versions"][-1]["instruction"] if item else ""

    def _rendered(self, name: str, blocks: list) -> dict:
        from items.instructions import render

        frozen = {}
        for block in blocks:
            if block.get("type") != "part":
                continue
            part = self.parts.get(block["partId"])
            if not part or part.get("deletedAt"):
                continue
            version = block.get("version") or len(part["versions"])
            at = part["versions"][version - 1] if 0 < version <= len(part["versions"]) else None
            if at:
                frozen[block["partId"]] = {"name": at["name"], "version": version, "text": at["text"]}
        return {"name": name, "instruction": render(blocks, frozen), "blocks": blocks, "frozen": frozen}

    def _rerender_followers(self, part_id: str) -> None:
        for item in self.instructions.values():
            if item.get("deletedAt"):
                continue
            latest = item["versions"][-1]
            if not any(b.get("type") == "part" and b.get("partId") == part_id and b.get("version") is None for b in latest["blocks"]):
                continue
            nxt = self._rendered(item["name"], latest["blocks"])
            if (nxt["frozen"].get(part_id) or {}).get("version") == (latest["frozen"].get(part_id) or {}).get("version"):
                continue
            item["versions"].append(nxt)
            item["updatedAt"] = self.now_iso()
            self._record("instructions", item["id"])

    # Settings, as the website does them.
    def put_mcp_connector(self, *, name: str, url: str, label: str = "", credential_ref: str = "", headers: Optional[dict] = None,
                          tools: list, updated_at: Optional[str] = None) -> dict:
        with self.lock:
            at = updated_at or self.now_iso()
            tool = {"name": name, "provider": "mcp", "origin": "manual", "originRef": url, "label": label, "credentialRef": credential_ref,
                    "url": url, "headers": headers or {}, "tools": [{"name": t["name"], "description": t.get("description") or ""} for t in tools],
                    "createdAt": (self.tools.get(name) or {}).get("createdAt") or at, "updatedAt": at}
            self.tools[name] = tool
            return tool

    def put_tool(self, name: str) -> None:
        """A tool of another kind (a hand-written http tool), holding its name."""
        with self.lock:
            at = self.now_iso()
            self.tools[name] = {"name": name, "provider": "http", "origin": "manual", "originRef": "", "label": "", "credentialRef": "",
                                "createdAt": at, "updatedAt": at}

    def store_key(self, tool_type: str, saved_at: Optional[str] = None) -> None:
        with self.lock:
            self.tool_credentials.add(tool_type)
            if self.key_times is not None:
                self.key_times[tool_type] = saved_at or self.now_iso()

    def put_local_server(self, row: dict) -> dict:
        with self.lock:
            server = {"tools": [], "toolsReportedAt": None, "devices": {}, "createdAt": row.get("updatedAt"), **row}
            self.local_servers[server["id"]] = server
            return server

    def remove_connector(self, connector_id: str) -> bool:
        with self.lock:
            rows = self.connector_rows(connector_id)
            if not rows:
                return False
            for row in rows:
                self.tools.pop(row["name"], None)
            self._unreference({"kind": "connector", "id": connector_id})
            kept = {t["credentialRef"].strip() for t in self.tools.values()}
            for ref in {r["credentialRef"].strip() for r in rows}:
                if ref and ref not in kept and ref not in BUILT_IN_TOOL_TYPES:
                    self.tool_credentials.discard(ref)
            return True

    def remove_local_server(self, server_id: str) -> bool:
        with self.lock:
            if self.local_servers.pop(server_id, None) is None:
                return False
            self._unreference({"kind": "local", "id": server_id})
            return True

    def connector_rows(self, connector_id: str) -> list[dict]:
        from items.connectors import slug_for

        mcp = self.tools.get(connector_id)
        if mcp and mcp["provider"] == "mcp":
            return [mcp]
        return [t for t in self.tools.values() if _spec_generated(t) and slug_for(t["originRef"].strip()) == connector_id]

    def _unreference(self, ref: dict) -> None:
        for preference in self.preferences.values():
            preference["mcpServers"] = [s for s in preference["mcpServers"] if not (s["kind"] == ref["kind"] and s["id"] == ref["id"])]

    def settings(self) -> dict:
        """The pull's settings snapshot (BuildSyncService.settings): each list in id order, and the SHA-256 of them all."""
        from items.connectors import label_for, slug_for

        tools = list(self.tools.values())
        connectors = [{"id": t["name"], "kind": "mcp", "label": t["label"].strip() or label_for(t["originRef"]) or t["name"],
                       "ref": t["originRef"], "credentialRef": t["credentialRef"], "headers": t.get("headers") or {},
                       "tools": t.get("tools") or [], "updatedAt": t["updatedAt"] or t["createdAt"],
                       "cloud": not t["credentialRef"].strip() or t["credentialRef"] in self.tool_credentials}
                      for t in tools if t["provider"] == "mcp"]
        groups: dict[str, list[dict]] = {}
        for t in tools:
            if _spec_generated(t):
                groups.setdefault(t["originRef"].strip(), []).append(t)
        for ref, group in groups.items():
            credential_ref = next((t["credentialRef"] for t in group if t["credentialRef"].strip()), "")
            connectors.append({
                "id": slug_for(ref), "kind": "openapi", "label": label_for(ref) or ref, "ref": ref, "credentialRef": credential_ref,
                "operations": [{"name": t["name"], "description": t.get("description") or "", "parameters": t.get("parameters"),
                                "request": t.get("request"), "responseTransform": t.get("responseTransform")}
                               for t in sorted(group, key=lambda t: t["name"])],
                "updatedAt": max(t["updatedAt"] for t in group),
                "cloud": not credential_ref.strip() or credential_ref in self.tool_credentials})
        body = {
            "connectors": sorted(connectors, key=lambda c: c["id"]),
            "localMcpServers": [{"id": s["id"], "name": s["name"], "command": s["command"], "args": s["args"], "secretNames": s["secretNames"],
                                 "tools": [{"name": t["name"], "description": t.get("description")} for t in s["tools"]],
                                 "toolsReportedAt": s["toolsReportedAt"], "updatedAt": s["updatedAt"],
                                 "macs": sorted(({"id": i, "name": d["name"]} for i, d in s["devices"].items()),
                                                key=lambda m: (m["name"].lower(), m["id"]))}
                                for s in sorted(self.local_servers.values(), key=lambda s: s["id"])],
            "codingPreferences": [{"scope": p["scope"], "id": p["id"], "level": p["level"],
                                   "mcpServers": [{"kind": m["kind"], "id": m["id"]} for m in p["mcpServers"]],
                                   "updatedAt": p.get("updatedAt") or p["setAt"]}
                                  for p in sorted(self.preferences.values(), key=lambda p: (p["scope"], p["id"]))],
        }
        if self.key_times is not None:
            body["connectorKeys"] = [{"credentialRef": ref, "savedAt": self.key_times[ref]} for ref in sorted(self.tool_credentials & set(self.key_times))]
        digest = hashlib.sha256(json.dumps(body, separators=(",", ":")).encode("utf-8")).hexdigest()
        return {"hash": digest, **body}

    # Memories, as the website does them: each change one numbered operation.
    def put_memory(self, text: str, *, placements: Optional[list] = None, category: Optional[str] = None, at: Optional[str] = None,
                   memory_id: Optional[str] = None, source_type: str = "USER") -> str:
        with self.lock:
            stamp = at or self.now_iso()
            memory_id = memory_id or f"MEM#{uuid.uuid4()}"
            placements = placements or [{"projectId": None, "kind": "CORE"}]
            self.memories[memory_id] = {"memoryId": memory_id, "text": text, "placements": placements, "kind": placements[0]["kind"],
                                        "category": category, "sourceType": source_type, "createdAt": stamp, "updatedAt": stamp, "version": 1}
            self._memory_op(self._op_id(stamp), "CREATE", memory_id, "ADDED_BY_YOU" if source_type == "USER" else "LEARNED", stamp)
            return memory_id

    def edit_memory(self, memory_id: str, text: str, at: Optional[str] = None) -> str:
        with self.lock:
            stamp = at or self.now_iso()
            memory = self.memories[memory_id]
            previous = memory["text"]
            memory.update({"text": text, "updatedAt": stamp, "version": memory["version"] + 1})
            return self._memory_op(self._op_id(stamp), "SET_TEXT", memory_id, "EDITED_BY_YOU", stamp, previousText=previous)

    def delete_memory(self, memory_id: str, at: Optional[str] = None) -> str:
        with self.lock:
            stamp = at or self.now_iso()
            memory = self.memories.pop(memory_id)
            return self._memory_op(self._op_id(stamp), "DELETE", memory_id, "REMOVED_BY_YOU", stamp, version=memory["version"] + 1)

    def memory_history(self, memory_id: str) -> list[dict]:
        """The numbered operations of one memory, oldest first."""
        return sorted((o for o in self.memory_ops.values() if o["target"] == memory_id and o["seq"] is not None), key=lambda o: o["seq"])

    @staticmethod
    def _op_id(stamp: str) -> str:
        from hosts.mac.sync.rows import _instant

        return f"MEMOP#{int(_instant(stamp).timestamp() * 1000):013d}#{uuid.uuid4()}"

    def _memory_op(self, op_id: str, op: str, memory_id: str, change_type: str, stamp: str, *, numbered: bool = True, **extra) -> str:
        """Records one operation as the feed carries it: the memory's state after it, or a DELETE alone."""
        memory = self.memories.get(memory_id)
        row = {"id": op_id, "op": op, "target": memory_id, "type": change_type, "createdAt": stamp,
               "version": extra.pop("version", None) or (memory or {}).get("version") or 1}
        if memory is not None and op != "DELETE":
            row.update({"text": memory["text"], "placements": memory["placements"], "kind": memory["kind"], "category": memory.get("category"),
                        "sourceType": memory.get("sourceType")})
        row.update({k: v for k, v in extra.items() if v is not None})
        row = {k: v for k, v in row.items() if v is not None}
        if numbered:
            self._record("memoryOps", op_id)
            row["seq"] = self.seq
        else:
            row["seq"] = None
        self.memory_ops[op_id] = row
        return op_id

    def _sequence_for(self, conversation_id: str) -> int:
        return sum(1 for m in self.messages.values() if m.get("conversationId") == conversation_id) + 1

    def _record(self, table: str, item_id: str) -> None:
        self.changes = [c for c in self.changes if not (c[1] == table and c[2] == item_id)]
        self.seq += 1
        self.changes.append((self.seq, table, item_id))

    # --- the routes ---------------------------------------------------------------------
    def respond(self, method: str, path: str, query: dict, headers: dict, text: str):
        if path == "/health":
            return 200, {"ok": True}
        if path not in ("/api/v1/sync/build", "/api/v1/sync/blobs"):
            return 404, {"code": "NOT_FOUND"}
        if not (headers.get("authorization") or "").startswith("Bearer "):
            return 401, {"code": "UNAUTHORIZED"}
        with self.lock:
            match = re.search(r"GenflowlyDesktop/(\S+)", headers.get("user-agent") or "")
            if self.minimum_version and (not match or _version(match.group(1)) < _version(self.minimum_version)):
                return 426, {"code": "DESKTOP_UPDATE_REQUIRED", "params": {"minimumVersion": self.minimum_version}}
            if path == "/api/v1/sync/blobs":
                return self._blob_urls(json.loads(text))
            if method == "GET":
                self.pulls.append({"since": query.get("since"), "limit": int(query.get("limit") or DEFAULT_LIMIT),
                                   "settingsHash": query.get("settingsHash"), "spaces": query.get("spaces"), "kinds": query.get("kinds")})
            if self.failures and self.failures.get("remaining", 0) > 0:
                self.failures["remaining"] -= 1
                return self.failures["status"], self.failures.get("body") or {"code": "FAILED"}
            if method == "GET":
                since = query.get("since")
                had_history = bool(since) and since.endswith("m")
                at = re.fullmatch(r"(\d+)(?:h(\d+))?m?", since) if since else None
                if since and at is None:
                    return 400, {"code": "SYNC_CURSOR_INVALID"}
                seq, history_to = (int(at[1]), int(at[2] or 0)) if at else (0, self.seq)
                spaces = set((query.get("spaces") or "build").split(","))
                kinds = {k.strip() for k in (query.get("kinds") or "").split(",") if k.strip()}
                unknown = next((k for k in kinds if k not in KINDS), None)
                if unknown is not None:
                    return 400, {"code": "SYNC_KIND_INVALID", "params": {"kind": unknown}}
                return 200, self._pull_page(seq, history_to, int(query.get("limit") or DEFAULT_LIMIT),
                                            query.get("settingsHash"), spaces, kinds, had_history)
            if len(text) > MAX_BYTES:
                return 413, {"code": "SYNC_TOO_LARGE"}
            body = json.loads(text)
            self.pushes.append(body)
            if any(isinstance(rows, list) and len(rows) > MAX_ROWS for rows in body.values()):
                return 413, {"code": "SYNC_TOO_LARGE"}
            bad = self._bad_id(body)
            if bad is not None:
                return 400, bad
            runner = re.search(r"runner/([0-9a-f-]{36})", headers.get("user-agent") or "")
            result = self._apply_push(body, runner.group(1).lower() if runner else None)
            if self.lose_replies > 0:
                self.lose_replies -= 1
                return None
            return 200, result

    def _blob_urls(self, body: dict):
        """The proxy's blob route: a PUT URL for what the bucket lacks, a GET URL for what it has, the rest missing."""
        put, get = body.get("put") or [], body.get("get") or []
        self.blob_asks.append(body)
        if len(put) + len(get) > 100:
            return 413, {"code": "SYNC_TOO_LARGE"}
        return 200, {"put": {key: BUCKET + key for key in put if key not in self.blobs},
                     "get": {key: BUCKET + key for key in get if key in self.blobs},
                     "missing": [key for key in get if key not in self.blobs],
                     "expiresAt": iso(self.clock() + self.blob_url_ttl_s)}

    def respond_s3(self, method: str, key: str, headers: dict, raw: bytes):
        """The bucket behind the presigned URLs."""
        with self.lock:
            if method == "PUT":
                self.blob_puts.append(key)
                self.blobs[key] = raw
                self.blob_types[key] = headers.get("content-type") or "application/octet-stream"
                return 200, {}
            if method == "GET":
                self.blob_gets.append(key)
                if key not in self.blobs:
                    return 404, {"code": "NoSuchKey"}
                return 200, self.blobs[key]
            return 405, {"code": "METHOD_NOT_ALLOWED"}

    def _bad_id(self, body: dict):
        for table, prefix in (("parts", "PRT"), ("instructions", "INS")):
            for row in body.get(table) or []:
                item_id = row.get("id")
                if not isinstance(item_id, str) or not (UUID_V4.match(item_id) or item_id.startswith(f"{prefix}-") and SERVER_ITEM.match(item_id)):
                    return {"code": "SYNC_BAD_ID", "params": {"table": table, "id": str(item_id)}}
        for table in ("agents", "projects", "conversations", "pins", "messages", "tombstones"):
            for row in body.get(table) or []:
                if table == "tombstones" and row.get("table") in SETTINGS_TABLES:
                    continue
                item_id = row.get("id")
                shape = UUID_ANY if table == "messages" else UUID_V4
                server_form = table == "tombstones" and isinstance(item_id, str) and bool(SERVER_ITEM.match(item_id))
                if not isinstance(item_id, str) or not (shape.match(item_id) or server_form):
                    return {"code": "SYNC_BAD_ID", "params": {"table": table, "id": str(item_id)}}
        return None

    def _not_refused(self, table: str, sent, rejected: list[dict]):
        if not isinstance(sent, list) or not all(isinstance(row, dict) for row in sent):
            return sent
        kept = []
        for row in sent:
            named = str(row["record"]["jobId"] if table == "jobs" else row["usageDate"] if table == "usage"
                        else f"{row['scope']}#{row['id']}" if table == "codingPreferences" else row.get("id"))
            code = self.refuse.get((table, named)) or ("SYNC_ROW_TOO_LARGE" if table != "jobs" and len(json.dumps(row)) > MAX_ROW_BYTES else None)
            if code is None:
                kept.append(row)
            else:
                rejected.append({"table": table, "id": str(row["seq"]) if table == "usage" else named, "code": code})
        return kept

    def _apply_push(self, body: dict, device_id: Optional[str] = None) -> dict:
        from hosts.mac.sync.rows import _instant, after

        rejected: list[dict] = []
        clamped: list[dict] = []
        cloud_times = body.get("cloudTimes") is True
        body = {table: self._not_refused(table, sent, rejected) for table, sent in body.items() if table != "cloudTimes"}
        part_ids: dict[str, str] = {}
        instruction_ids: dict[str, str] = {}
        agent_ids: dict[str, str] = {}
        limit = iso(self.clock() + CLOCK_AHEAD_S)

        def rows(table: str) -> list[dict]:
            return [r for r in body.get(table) or [] if isinstance(r, dict)]

        def clamp(table: str, row: dict) -> str:
            updated_at = str(row.get("updatedAt"))
            if not after(updated_at, limit):
                return updated_at
            taken = self.now_iso()
            clamped.append({"table": table, "id": row["id"], "updatedAt": taken})
            return taken

        def known(table: dict, item_id: str) -> Optional[dict]:
            return next((i for i in table.values() if i["id"] == item_id or i.get("clientId") == item_id), None)

        def overtaken(table: str, row: dict, existing: Optional[dict]) -> bool:
            if not existing or existing["id"] not in self.overtaken:
                return False
            rejected.append({"table": table, "id": row["id"], "code": "SYNC_UNKNOWN_PARENT", "params": {"id": row["id"]}})
            return True

        def times(updated_at: str, existing: dict) -> dict:
            """When a pushed edit counts from, and the time a pull shows it with: later than the version's before it."""
            if not cloud_times:
                return {}
            made = min(_instant(updated_at), _instant(self.now_iso()))
            return {"editedAt": iso(made.timestamp()), "updatedAt": iso(max(made, _instant(existing["updatedAt"])).timestamp() + 0.001)}

        for row in rows("parts"):
            existing = known(self.parts, str(row["id"]))
            if overtaken("parts", row, existing):
                continue
            snapshot = row.get("snapshot") if isinstance(row.get("snapshot"), dict) else {}
            if (not existing and not UUID_V4.match(str(row["id"]))) or (existing and (existing["role"] == "VIEW" or existing.get("deletedAt"))):
                rejected.append({"table": "parts", "id": row["id"], "code": "SYNC_FORBIDDEN", "params": {"id": row["id"], "table": "parts"}})
                continue
            if not isinstance(snapshot.get("name"), str) or not isinstance(snapshot.get("text"), str) or not snapshot["text"].strip():
                rejected.append({"table": "parts", "id": row["id"], "code": "SYNC_BAD_ROW", "params": {"table": "parts", "field": "snapshot"}})
                continue
            updated_at = clamp("parts", row)
            name = row["name"] if isinstance(row.get("name"), str) else snapshot["name"]
            server_id = existing["id"] if existing else f"PRT-{uuid.uuid4()}"
            if not existing:
                self.parts[server_id] = {"id": server_id, "clientId": str(row["id"]), "updatedAt": self.now_iso(), "deletedAt": None, "name": name,
                                         "creator": FAKE_ACCOUNT, "role": "OWNER", "creatorName": None, "visibility": "private",
                                         "versions": [{"name": name, "text": snapshot["text"]}]}
                self._record("parts", server_id)
            elif after(updated_at, existing.get("editedAt") or existing["updatedAt"]) and existing["versions"][-1] != {"name": name, "text": snapshot["text"]}:
                taken = times(updated_at, existing)
                self.put_part(id=existing["id"], name=name, text=snapshot["text"], updated_at=self.now_iso()).update(taken)
            if server_id != row["id"]:
                part_ids[str(row["id"])] = server_id
        for row in rows("instructions"):
            existing = known(self.instructions, str(row["id"]))
            if overtaken("instructions", row, existing):
                continue
            if (not existing and not UUID_V4.match(str(row["id"]))) or (existing and (existing["role"] == "VIEW" or existing.get("deletedAt"))):
                rejected.append({"table": "instructions", "id": row["id"], "code": "SYNC_FORBIDDEN", "params": {"id": row["id"], "table": "instructions"}})
                continue
            raw = json.loads(row["snapshot"]) if isinstance(row.get("snapshot"), str) else row.get("snapshot")
            snapshot = raw if isinstance(raw, dict) else {}
            if not isinstance(snapshot.get("blocks"), list) and isinstance(snapshot.get("instruction"), str):
                snapshot = {**snapshot, "blocks": [{"type": "text", "text": snapshot["instruction"]}]}
            if not isinstance(snapshot.get("blocks"), list):
                rejected.append({"table": "instructions", "id": row["id"], "code": "SYNC_BAD_ROW", "params": {"table": "instructions", "field": "snapshot"}})
                continue
            pinned_past, unknown_part, blocks = False, None, []
            for block in snapshot["blocks"]:
                if block.get("type") != "part":
                    blocks.append(block)
                    continue
                part = known(self.parts, part_ids.get(block["partId"], block["partId"]))
                shown = next((v["frozen"][part["id"]] for v in reversed((existing or {}).get("versions") or [])
                              if part and part.get("deletedAt") and part["id"] in v["frozen"]), None)
                if shown:
                    pinned_past = True
                    blocks.append({"type": "text", "text": shown["text"]})
                    continue
                if not part or part.get("deletedAt"):
                    unknown_part = unknown_part or block["partId"]
                    blocks.append(block)
                    continue
                version = block.get("version")
                if version is not None and version > len(part["versions"]):
                    pinned_past = True
                    version = len(part["versions"])
                blocks.append({"type": "part", "partId": part["id"], "version": version})
            if unknown_part:
                rejected.append({"table": "instructions", "id": row["id"], "code": "SYNC_UNKNOWN_PART", "params": {"id": row["id"], "partId": unknown_part}})
                continue
            updated_at = clamp("instructions", row)
            server_id = existing["id"] if existing else f"INS-{uuid.uuid4()}"
            name = row["name"] if isinstance(row.get("name"), str) else str(snapshot.get("name") or "")
            latest = existing["versions"][-1] if existing and existing["versions"] else None
            same = latest is not None and latest["name"] == name and json.dumps(latest["blocks"]) == json.dumps(blocks)
            if not existing or (after(updated_at, existing["editedAt"]) and not same):
                if not existing:
                    self.instructions[server_id] = {"id": server_id, "clientId": str(row["id"]), "updatedAt": "", "deletedAt": None, "name": name,
                                                    "creator": FAKE_ACCOUNT, "role": "OWNER", "creatorName": None, "versions": []}
                taken = times(updated_at, existing) if existing and not pinned_past else {}
                self.put_instruction(id=server_id, name=name, blocks=blocks, updated_at=self.now_iso()).update(taken)
            if server_id != row["id"]:
                instruction_ids[str(row["id"])] = server_id
            if pinned_past:
                clamped.append({"table": "instructions", "id": row["id"], "updatedAt": self.now_iso()})
        for row in rows("agents"):
            spec = row.get("spec") if isinstance(row.get("spec"), dict) else None
            if not spec or not isinstance(spec.get("steps"), list):
                rejected.append({"table": "agents", "id": row["id"], "code": "SYNC_AGENT_INVALID"})
                continue
            existing = next((a for a in self.agents.values() if a.get("clientId") == row["id"] or a["id"] == row["id"]), None)
            server_id = existing["id"] if existing else _agent_id()
            updated_at = clamp("agents", row)
            if not existing or (after(updated_at, existing["updatedAt"]) and not existing.get("deletedAt")):
                self.agents[server_id] = {"id": server_id, "clientId": str(row["id"]), "updatedAt": self.now_iso(), "spec": spec}
                self._record("agents", server_id)
            agent_ids[str(row["id"])] = server_id
        settings = _SettingsPush(self, rejected, clamped, agent_ids)
        for row in rows("tombstones"):
            table = row.get("table")
            if table in SETTINGS_TABLES:
                settings.tombstone(str(table), str(row["id"]))
                continue
            if table in ("parts", "instructions"):
                items = self.parts if table == "parts" else self.instructions
                item = known(items, str(row["id"]))
                if not item or item.get("deletedAt"):
                    continue
                if item["creator"] != FAKE_ACCOUNT:
                    rejected.append({"table": "tombstones", "id": row["id"], "code": "SYNC_FORBIDDEN", "params": {"id": row["id"], "table": table}})
                    continue
                if table == "parts":
                    placing = [i for i in self.instructions.values() if not i.get("deletedAt")
                               and any(b.get("type") == "part" and b.get("partId") == item["id"] for b in i["versions"][-1]["blocks"])]
                    blocking = [i for i in placing if i["creator"] != FAKE_ACCOUNT]
                    if blocking:
                        rejected.append({"table": "tombstones", "id": row["id"], "code": "PART_IN_USE",
                                         "params": {"names": ", ".join(i["name"] for i in blocking), "count": str(len(placing)), "blocking": str(len(blocking))}})
                        continue
                    self.web_delete_part(item["id"])
                    continue
                self.delete_item(table, item["id"], self.now_iso())
                continue
            store = {"conversations": self.conversations, "projects": self.projects}.get(table)
            if store is None:
                rejected.append({"table": "tombstones", "id": row.get("id"), "code": "SYNC_BAD_ROW"})
                continue
            existing = store.get(row["id"])
            store[row["id"]] = {**(existing or {"id": row["id"], "createdAt": row["deletedAt"], "space": row.get("space") or "build"}),
                                "updatedAt": row["deletedAt"], "deletedAt": row["deletedAt"]}
            self._record(table, row["id"])
        for row in rows("projects"):
            existing = self.projects.get(row["id"])
            if existing and existing.get("deletedAt"):
                continue
            updated_at = clamp("projects", row)
            if existing and existing["updatedAt"] >= updated_at:
                continue
            self.projects[row["id"]] = {**(existing or {}), "id": row["id"], "name": row.get("name"), "space": row.get("space") or "build",
                                        "createdAt": (existing or {}).get("createdAt") or row.get("createdAt"), "updatedAt": updated_at}
            self._record("projects", row["id"])
        for row in rows("conversations"):
            existing, space = self.conversations.get(row["id"]), row.get("space") or "build"
            updated_at = clamp("conversations", row)
            # A chat has no agent of its own, and a project the account doesn't have is none.
            agent_id = row.get("agentId") if space == "build" else None
            if isinstance(agent_id, str) and UUID_V4.match(agent_id):
                agent_id = agent_ids.get(agent_id) or next((a["id"] for a in self.agents.values() if a.get("clientId") == agent_id), None)
                if agent_id is None:
                    rejected.append({"table": "conversations", "id": row["id"], "code": "SYNC_UNKNOWN_AGENT"})
                    continue
            project = self.projects.get(row.get("projectId") or "")
            # The times are DynamoDB strings: compared as text.
            if existing and (existing.get("deletedAt") or existing["space"] != space or existing["updatedAt"] >= updated_at):
                continue
            sent = {"lastReadAt": row.get("lastReadAt"), "lastReplyAt": row.get("lastReplyAt"), "agentId": agent_id}
            self.conversations[row["id"]] = {
                **NEW_CONVERSATION, "id": row["id"], "client": row.get("client"), "createdAt": row.get("createdAt"), "activityAt": updated_at, "space": space,
                **(existing or {}), **{k: v for k, v in sent.items() if v is not None}, "title": (row.get("title") or "")[:MAX_TITLE_LENGTH] or None,
                "projectId": row["projectId"] if project and not project.get("deletedAt") else None, "updatedAt": updated_at,
                **({"activityAt": self.now_iso()} if space == "chat" else {})}
            self._record("conversations", row["id"])
        for row in rows("pins"):
            existing, updated_at = self.conversations.get(row["id"]), clamp("pins", row)
            if not existing:
                rejected.append({"table": "pins", "id": row["id"], "code": "SYNC_UNKNOWN_CONVERSATION"})
                continue
            if existing.get("deletedAt") or existing["space"] != (row.get("space") or "build") or (existing["pinUpdatedAt"] or "") >= updated_at:
                continue
            existing.update({"pinnedAt": row.get("pinnedAt"), "pinUpdatedAt": updated_at, **({"activityAt": self.now_iso()} if existing["space"] == "chat" else {})})
            self._record("conversations", row["id"])
        for row in rows("messages"):
            if row["id"] in self.messages:
                continue
            if row.get("conversationId") not in self.conversations:
                rejected.append({"table": "messages", "id": row["id"], "code": "SYNC_UNKNOWN_CONVERSATION"})
                continue
            if row.get("previousMessageId") and row["previousMessageId"] not in self.messages:
                rejected.append({"table": "messages", "id": row["id"], "code": "SYNC_UNKNOWN_PARENT"})
                continue
            named = instruction_ids.get(row["instructionId"], row["instructionId"]) if isinstance(row.get("instructionId"), str) else None
            rest = {k: v for k, v in row.items() if k not in ("instructionId", "instructionVersion")}
            instruction = {"instructionId": named, "instructionVersion": None if row.get("instructionVersion") is None else str(row["instructionVersion"])} \
                if named and named in self.instructions else {}
            self.messages[row["id"]] = {**rest, **instruction, "sequence": self._sequence_for(row["conversationId"])}
            self._record("messages", row["id"])
            chat = self.conversations[row["conversationId"]]
            chat["activityAt"] = self.now_iso()
            if chat["space"] == "chat" and row.get("role") == "assistant":
                chat["lastReplyAt"] = row.get("createdAt")
            self._record("conversations", row["conversationId"])
        for entry in rows("jobs"):
            record = entry.get("record") if isinstance(entry.get("record"), dict) else {}
            job_id = str(record.get("jobId"))
            job = self.jobs.get(job_id) or {"record": {}, "events": [], "diff": None}
            events = [e for e in entry.get("events") or [] if isinstance(e, dict)]
            if len(events) > MAX_ROWS or any(int(e.get("seq") or 0) < 1 for e in events):
                rejected.append({"table": "jobs", "id": job_id, "code": "DESKTOP_EVENTS_INVALID"})
                continue
            expected = len(job["events"]) + 1
            first = int(events[0]["seq"]) if events else None
            if first is not None and first > expected:
                rejected.append({"table": "jobs", "id": job_id, "code": "DESKTOP_EVENTS_GAP", "params": {"jobId": job_id, "expectedSeq": str(expected)}})
                continue
            job["record"] = {**job["record"], **record}
            if isinstance(record.get("instructionId"), str):
                job["record"]["instructionId"] = instruction_ids.get(record["instructionId"], record["instructionId"])
            for event in events:
                if int(event["seq"]) == len(job["events"]) + 1:
                    job["events"].append(event)
            if isinstance(entry.get("diffChunks"), list) and job["diff"] is None:
                job["diff"] = "".join(str(c) for c in entry["diffChunks"])
            self.jobs[job_id] = job

        def deleted(table: str) -> set:
            return {str(t.get("id")) for t in rows("tombstones") if t.get("table") == table}

        for row in rows("connectors"):
            if str(row.get("id")) not in deleted("connectors"):
                settings.connector(row)
        for row in rows("localMcpServers"):
            if str(row.get("id")) not in deleted("localMcpServers"):
                settings.local_server(row)
        for row in rows("macKeys"):
            settings.mac_keys(row)
        for row in rows("codingPreferences"):
            if f"{row.get('scope') or ''}#{row.get('id') or ''}" not in deleted("codingPreferences"):
                settings.preference(row)
        self._apply_memory_ops(rows("memoryOps"), rejected, limit)
        usage_seq = self._apply_usage(rows("usage"), rejected, device_id)
        self.refusals.extend(rejected)
        return {"cursor": str(self.seq) + ("m" if "memoryOps" in body else ""), "partIds": part_ids, "instructionIds": instruction_ids,
                "agentIds": agent_ids, "connectorIds": settings.connector_ids, "rejected": rejected, "clamped": clamped,
                **({"usageSeq": usage_seq} if usage_seq is not None else {})}

    def _apply_memory_ops(self, pushed: list[dict], rejected: list[dict], limit: str) -> None:
        """MemorySyncService.apply: each once by id, in the order they happened; later wins; a beaten edit enters the history."""
        from hosts.mac.sync.rows import after

        def bad(op_id: str, field: str) -> None:
            rejected.append({"table": "memoryOps", "id": op_id, "code": "SYNC_BAD_ROW", "params": {"table": "memoryOps", "field": field}})

        parsed = []
        for row in pushed:
            op_id = str(row.get("id") or "")
            if not MEMORY_OP_ID.match(op_id):
                bad(op_id, "id")
            elif row.get("op") not in MEMORY_OPS:
                bad(op_id, "op")
            elif not isinstance(row.get("target"), str) or not MEMORY_ID.match(row["target"]):
                bad(op_id, "target")
            elif row.get("type") not in MEMORY_CHANGE_TYPES:
                bad(op_id, "type")
            elif not isinstance(row.get("createdAt"), str):
                bad(op_id, "createdAt")
            else:
                parsed.append({**row, "createdAt": self.now_iso() if after(row["createdAt"], limit) else row["createdAt"]})
        for row in sorted(parsed, key=lambda r: (_ms(r["createdAt"]), r["id"])):
            op_id, target, op = row["id"], row["target"], row["op"]
            if op_id in self.memory_ops:
                continue
            if op_id in self.memory_changed:
                rejected.append({"table": "memoryOps", "id": op_id, "code": "MEMORY_CHANGED"})
                continue
            memory = self.memories.get(target)
            extra = {k: row.get(k) for k in ("previousText", "from", "to", "conversationId", "messageId", "noteKey", "reason", "runId")}
            if op == "CREATE":
                if not isinstance(row.get("text"), str) or not row["text"].strip():
                    bad(op_id, "text")
                    continue
                if not row.get("placements"):
                    bad(op_id, "placements")
                    continue
                if memory is not None:
                    self._memory_op(op_id, op, target, row["type"], row["createdAt"], numbered=False, **extra)
                    continue
                self.memories[target] = {"memoryId": target, "text": row["text"], "placements": row["placements"],
                                         "kind": row.get("kind") or row["placements"][0]["kind"], "category": row.get("category"),
                                         "sourceType": row.get("sourceType") or "USER", "createdAt": row["createdAt"],
                                         "updatedAt": row["createdAt"], "version": 1}
                self._memory_op(op_id, op, target, row["type"], row["createdAt"], **extra)
                continue
            if op == "DELETE":
                if memory is None or not after(row["createdAt"], memory["updatedAt"]):
                    self._memory_op(op_id, op, target, row["type"], row["createdAt"], numbered=False, **extra)
                    continue
                self.memories.pop(target)
                self._memory_op(op_id, op, target, row["type"], row["createdAt"], version=memory["version"] + 1, **extra)
                continue
            if memory is None:
                bad(op_id, "target")
                continue
            if op == "SET_TEXT":
                if not isinstance(row.get("text"), str) or not row["text"].strip():
                    bad(op_id, "text")
                    continue
                same = row["text"] == memory["text"]
                changes = {"text": row["text"]}
            else:
                if not row.get("placements"):
                    bad(op_id, "placements")
                    continue
                same = row["placements"] == memory["placements"]
                changes = {"placements": row["placements"], "kind": row["placements"][0]["kind"]}
            if same:
                self._memory_op(op_id, op, target, row["type"], row["createdAt"], numbered=False, **extra)
                continue
            if not after(row["createdAt"], memory["updatedAt"]):
                # Beaten by a later change: the text stays in the history, the memory as it is.
                self._memory_op(op_id, op, target, row["type"], row["createdAt"], text=row.get("text"), **extra)
                continue
            memory.update({**changes, "updatedAt": row["createdAt"], "version": memory["version"] + 1})
            self._memory_op(op_id, op, target, row["type"], row["createdAt"], **extra)

    def _apply_usage(self, pushed: list[dict], rejected: list[dict], device_id: Optional[str]) -> Optional[int]:
        """UsageSyncRepository: the Mac's rows numbered past the last one added, each added once."""
        if device_id is None:
            for row in pushed:
                rejected.append({"table": "usage", "id": str(row.get("seq") or ""), "code": "SYNC_BAD_ROW", "params": {"table": "usage", "field": "deviceId"}})
            return None
        last = self.usage_seq.get(device_id, 0)
        parsed = []
        for row in pushed:
            seq, usage_date, counters = row.get("seq"), row.get("usageDate"), row.get("counters")
            if not isinstance(seq, int) or seq < 1:
                rejected.append({"table": "usage", "id": str(seq or ""), "code": "SYNC_BAD_ROW", "params": {"table": "usage", "field": "seq"}})
            elif not isinstance(usage_date, str) or not USAGE_DATE.match(usage_date):
                rejected.append({"table": "usage", "id": str(seq), "code": "SYNC_BAD_ROW", "params": {"table": "usage", "field": "usageDate"}})
            elif not isinstance(counters, dict) or not counters or not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in counters.values()):
                rejected.append({"table": "usage", "id": str(seq), "code": "SYNC_BAD_ROW", "params": {"table": "usage", "field": "counters"}})
            else:
                parsed.append((seq, usage_date, counters))
        for seq, usage_date, counters in sorted(parsed):
            if seq <= last:
                continue
            _, category, vendor, dim3 = usage_date.split("#", 3)
            row = self.usage.setdefault(usage_date, {"usageDate": usage_date, "category": category, "vendor": vendor, "dim3": dim3})
            for name, value in counters.items():
                row[name] = (row.get(name) or 0) + value
            last = seq
        self.usage_seq[device_id] = last
        return last

    def _not_in_history(self, table: str, item_id: str) -> bool:
        """What BuildSyncService.historyItems and memoryHistory leave out: deletions, and what became of a memory."""
        return table == "memoryOps" or table in ("agents", "parts", "instructions") and bool(getattr(self, table)[item_id].get("deletedAt"))

    def _pull_page(self, since: int, history_to: int, limit_asked: int, settings_hash: Optional[str], spaces: set, kinds: Optional[set] = None,
                   had_history: bool = False) -> dict:
        limit = min(max(1, limit_asked or DEFAULT_LIMIT), MAX_LIMIT)
        ops = "memoryOps" in (kinds or set())
        due = [c for c in self.changes if c[0] > since and (ops or c[1] != "memoryOps")][:limit]
        page: dict = {"conversations": [], "messages": [], "projects": [], "pins": [], "tombstones": [], "agents": [], "parts": [],
                      "instructions": []}
        if ops:
            page["memoryOps"] = []
            if not had_history:
                # The first ask: every live memory as the CREATE a Mac rebuilds it from, the same id for the same state.
                for memory in sorted(self.memories.values(), key=lambda m: (m["createdAt"], m["memoryId"])):
                    page["memoryOps"].append({
                        "id": f"MEMOP#{int(_ms(memory['updatedAt'])):013d}#{memory['memoryId'][len('MEM#'):]}", "op": "CREATE",
                        "target": memory["memoryId"], "version": memory["version"],
                        "type": "ADDED_BY_YOU" if memory.get("sourceType") == "USER" else "LEARNED", "createdAt": memory["updatedAt"],
                        "text": memory["text"], "placements": memory["placements"], "kind": memory["kind"],
                        **({"category": memory["category"]} if memory.get("category") else {}),
                        **({"sourceType": memory["sourceType"]} if memory.get("sourceType") else {})})
        for seq, table, item_id in due:
            if seq <= history_to and self._not_in_history(table, item_id):
                continue
            if table == "conversations":
                row = self.conversations[item_id]
                if row.get("space", "build") not in spaces:
                    continue
                if row.get("deletedAt"):
                    page["tombstones"].append({"table": "conversations", "id": item_id, "deletedAt": row["deletedAt"], "space": row.get("space", "build")})
                else:
                    page["conversations"].append({k: v for k, v in row.items() if k != "pinUpdatedAt"})
                    page["pins"].append({"id": item_id, "pinnedAt": row.get("pinnedAt"), "space": row.get("space", "build"),
                                         "updatedAt": row["pinUpdatedAt"] or row["pinnedAt"] or row.get("createdAt")})
            elif table == "projects":
                row = self.projects[item_id]
                if row.get("space", "build") not in spaces:
                    continue
                if row.get("deletedAt"):
                    page["tombstones"].append({"table": "projects", "id": item_id, "deletedAt": row["deletedAt"], "space": row.get("space", "build")})
                else:
                    page["projects"].append(row)
            elif table == "messages":
                message = self.messages[item_id]
                if self.conversations.get(message.get("conversationId"), {}).get("space", "build") in spaces:
                    page["messages"].append(message)
            elif table in ("parts", "instructions"):
                item = (self.parts if table == "parts" else self.instructions)[item_id]
                if item.get("deletedAt"):
                    page["tombstones"].append({"table": table, "id": item_id, "deletedAt": item["deletedAt"]})
                else:
                    page[table].append({"id": item["id"], "clientId": item.get("clientId"), "name": item["name"], "version": len(item["versions"]),
                                        "role": item["role"], "creatorName": item.get("creatorName"), "updatedAt": item["updatedAt"],
                                        "snapshot": item["versions"][-1]})
            elif table == "agents":
                row = self.agents[item_id]
                if row.get("deletedAt"):
                    page["tombstones"].append({"table": "agents", "id": item_id, "deletedAt": row["deletedAt"]})
                else:
                    page["agents"].append({"id": row["id"], "clientId": row.get("clientId"), "updatedAt": row["updatedAt"], "spec": row["spec"]})
            elif table == "memoryOps" and had_history:
                page["memoryOps"].append({k: v for k, v in self.memory_ops[item_id].items() if k != "seq"})
        last = due[-1][0] if due else since
        settings = self.settings()
        in_history = f"h{history_to}" if last < history_to else ""
        return {"cursor": str(last) + in_history + ("m" if ops or had_history else ""), "hasMore": any(c[0] > last and (ops or c[1] != "memoryOps") for c in self.changes),
                **page, **({"settings": settings} if settings["hash"] != settings_hash else {})}


def _ms(stamp: str) -> float:
    from hosts.mac.sync.rows import _instant

    at = _instant(stamp)
    return at.timestamp() * 1000 if at else 0.0


def _spec_generated(tool: dict) -> bool:
    return tool["provider"] != "mcp" and tool.get("origin") == "openapi" and bool((tool.get("originRef") or "").strip())


class _SettingsPush:
    """One push's settings, as BuildSyncService applies them: each row's checks, last writer wins, the refusals and clamps."""

    def __init__(self, server: FakeSyncServer, rejected: list, clamped: list, agent_ids: dict):
        self.server = server
        self.rejected = rejected
        self.clamped = clamped
        self.agent_ids = agent_ids
        self.connector_ids: dict[str, str] = {}
        self.now = server.clock()

    def _reject(self, table: str, item_id: str, code: str, **params) -> None:
        self.rejected.append({"table": table, "id": item_id, "code": code, "params": {k: str(v) for k, v in params.items()}})

    def _bad(self, table: str, item_id: str, field: str) -> None:
        self._reject(table, item_id, "SYNC_BAD_ROW", table=table, field=field)

    def _time(self, table: str, item_id: str, value, report: bool) -> Optional[str]:
        from hosts.mac.sync.rows import _instant

        at = _instant(value)
        if at is None:
            return None
        if at.timestamp() <= self.now + CLOCK_AHEAD_S:
            return str(value)
        if report:
            self.clamped.append({"table": table, "id": item_id, "updatedAt": iso(self.now)})
        return iso(self.now)

    def _settle(self, table: str, item_id: str, work) -> None:
        try:
            work()
        except Refusal as refusal:
            self._reject(table, item_id, refusal.code, **refusal.params)

    @staticmethod
    def _wins(pushed: str, stored: Optional[str]) -> bool:
        from hosts.mac.sync.rows import after

        return not stored or after(pushed, stored)

    def connector(self, row: dict) -> None:
        item_id = row.get("id") if isinstance(row.get("id"), str) and row.get("id").strip() and len(row["id"]) <= 128 else None
        if item_id is None:
            return self._bad("connectors", str(row.get("id") or ""), "id")
        updated_at = self._time("connectors", item_id, row.get("updatedAt"), True)
        if updated_at is None:
            return self._bad("connectors", item_id, "updatedAt")
        ref = row.get("ref")
        if not isinstance(ref, str):
            return self._bad("connectors", item_id, "ref")
        credential_ref = "" if row.get("credentialRef") is None else row.get("credentialRef")
        if not isinstance(credential_ref, str):
            return self._bad("connectors", item_id, "credentialRef")
        result: list = []
        if row.get("kind") == "mcp":
            headers = row.get("headers") or {}
            tools = row.get("tools") or []
            if not isinstance(headers, dict) or not all(isinstance(v, str) for v in headers.values()):
                return self._bad("connectors", item_id, "headers")
            if not isinstance(tools, list) or not all(isinstance(t, dict) and isinstance(t.get("name"), str) for t in tools):
                return self._bad("connectors", item_id, "tools")
            self._settle("connectors", item_id, lambda: result.append(
                self._sync_mcp(item_id, row.get("label") or "", ref, credential_ref, headers, tools, updated_at)))
        elif row.get("kind") == "openapi":
            operations = row.get("operations") or []
            if not isinstance(operations, list) or not all(isinstance(o, dict) and isinstance(o.get("name"), str) for o in operations):
                return self._bad("connectors", item_id, "operations")
            self._settle("connectors", item_id, lambda: result.append(self._sync_openapi(item_id, ref, credential_ref, operations, updated_at)))
        else:
            return self._bad("connectors", item_id, "kind")
        if result and result[0] != item_id:
            self.connector_ids[item_id] = result[0]

    def _available_name(self, derived: str, url: str) -> str:
        def same(tool: dict) -> bool:
            return tool["originRef"].strip() == url or tool.get("url") == url

        existing = self.server.tools.get(derived)
        if not existing or same(existing):
            return derived
        for suffix in range(2, 100):
            candidate = f"{derived[:60]}_{suffix}"
            if not NAME_SHAPE.match(candidate):
                continue
            taken = self.server.tools.get(candidate)
            if not taken or same(taken):
                return candidate
        raise Refusal("CONNECTOR_NAME_TAKEN", name=derived)

    def _sync_mcp(self, item_id: str, label: str, server_url: str, credential_ref: str, headers: dict, tools: list, updated_at: str) -> str:
        from items.connectors import connector_name_from, label_for

        url = server_url.strip()
        if not url:
            raise Refusal("CONNECTOR_MCP_CONNECT_URL_MISSING")
        if not tools:
            raise Refusal("CONNECTOR_MCP_NO_TOOLS_APPROVED")
        shown = label.strip() or label_for(url)
        name = self._available_name(item_id if NAME_SHAPE.match(item_id) else connector_name_from(shown, url), url)
        if not url.startswith("https://"):
            raise Refusal("TOOL_MCP_URL_NOT_HTTPS")
        existing = self.server.tools.get(name)
        if not existing or self._wins(updated_at, existing["updatedAt"]):
            self.server.tools[name] = {"name": name, "provider": "mcp", "origin": "manual", "originRef": url, "label": label.strip(),
                                       "credentialRef": credential_ref.strip(), "url": url, "headers": headers,
                                       "tools": [{"name": t["name"], "description": t.get("description") or "",
                                                  **({"inputSchema": t["inputSchema"]} if t.get("inputSchema") is not None else {})} for t in tools],
                                       "createdAt": (existing or {}).get("createdAt") or updated_at, "updatedAt": updated_at}
        return name

    def _sync_openapi(self, item_id: str, spec_url: str, credential_ref: str, operations: list, updated_at: str) -> str:
        from items.connectors import slug_for

        url = spec_url.strip()
        group = [t for t in self.server.tools.values() if _spec_generated(t) and t["originRef"].strip() == url]
        server_id = slug_for(url)
        if group and not self._wins(updated_at, max(t["updatedAt"] for t in group)):
            return server_id
        others = {t["name"] for t in self.server.tools.values() if t not in group}
        taken = next((o["name"] for o in operations if o["name"] in others), None)
        if taken:
            raise Refusal("SYNC_TOOL_NAME_TAKEN", id=item_id, name=taken)
        for operation in operations:
            existing = next((t for t in group if t["name"] == operation["name"]), None)
            self.server.tools[operation["name"]] = {
                "name": operation["name"], "provider": "http", "origin": "openapi", "originRef": url, "label": "",
                "description": operation.get("description") or "", "credentialRef": credential_ref.strip(),
                "parameters": operation.get("parameters"), "request": operation.get("request"), "responseTransform": operation.get("responseTransform"),
                "createdAt": (existing or {}).get("createdAt") or updated_at, "updatedAt": updated_at}
        pushed = {o["name"] for o in operations}
        for t in group:
            if t["name"] not in pushed:
                self.server.tools.pop(t["name"], None)
        return server_id

    def local_server(self, row: dict) -> None:
        item_id = row.get("id")
        if not isinstance(item_id, str) or not LOCAL_SERVER_ID.match(item_id):
            return self._bad("localMcpServers", str(item_id or ""), "id")
        updated_at = self._time("localMcpServers", item_id, row.get("updatedAt"), True)
        if updated_at is None:
            return self._bad("localMcpServers", item_id, "updatedAt")
        for field in ("name", "command"):
            if not isinstance(row.get(field), str):
                return self._bad("localMcpServers", item_id, field)
        args = row.get("args") or []
        secret_names = row.get("secretNames") or []
        if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
            return self._bad("localMcpServers", item_id, "args")
        if not isinstance(secret_names, list) or not all(isinstance(n, str) for n in secret_names):
            return self._bad("localMcpServers", item_id, "secretNames")
        tools = row.get("tools") or []
        if not isinstance(tools, list) or not all(isinstance(t, dict) and isinstance(t.get("name"), str) for t in tools):
            return self._bad("localMcpServers", item_id, "tools")
        reported_at = self._time("localMcpServers", item_id, row.get("toolsReportedAt"), False)

        def work():
            from items.mcp_servers import validated

            valid = validated({"name": row["name"], "command": row["command"], "args": args, "secretNames": secret_names})
            old = self.server.local_servers.get(item_id)
            if old and not self._wins(updated_at, old["updatedAt"]):
                return
            if any(s["id"] != item_id and s["name"].lower() == valid["name"].lower() for s in self.server.local_servers.values()):
                raise Refusal("LOCAL_MCP_SERVER_NAME_TAKEN", name=valid["name"])
            self.server.local_servers[item_id] = {"id": item_id, **valid, "tools": [{"name": t["name"].strip(), "description": t.get("description")} for t in tools],
                                                  "toolsReportedAt": reported_at, "createdAt": (old or {}).get("createdAt") or updated_at,
                                                  "updatedAt": updated_at, "devices": (old or {}).get("devices") or {}}

        try:
            work()
        except Refusal as refusal:
            self._reject("localMcpServers", item_id, refusal.code, **refusal.params)
        except Exception as refused:
            self._reject("localMcpServers", item_id, getattr(refused, "code", "SYNC_BAD_ROW"), **getattr(refused, "params", {}))

    def mac_keys(self, row: dict) -> None:
        device_id = row.get("deviceId")
        if not isinstance(device_id, str) or not RUNNER_ID.match(device_id):
            return self._bad("macKeys", str(device_id or ""), "deviceId")
        name = (row.get("deviceName") or "").strip() if isinstance(row.get("deviceName"), str) else ""
        if not name or len(name) > 128:
            return self._bad("macKeys", device_id, "deviceName")
        held = row.get("localMcpServers") or []
        if not isinstance(held, list) or not all(isinstance(h, str) for h in held):
            return self._bad("macKeys", device_id, "localMcpServers")
        for server in self.server.local_servers.values():
            known = server["devices"].get(device_id)
            if server["id"] in held and (known or {}).get("name") != name:
                server["devices"][device_id] = {"name": name, "at": iso(self.now)}
            elif server["id"] not in held and known:
                del server["devices"][device_id]

    def _target(self, scope: str, item_id: str) -> str:
        if scope != "agent" or not UUID_V4.match(item_id):
            return item_id
        return self.agent_ids.get(item_id) or next((a["id"] for a in self.server.agents.values() if a.get("clientId") == item_id), item_id)

    def preference(self, row: dict) -> None:
        scope, target = row.get("scope"), row.get("id")
        key = f"{scope if isinstance(scope, str) else ''}#{target if isinstance(target, str) else ''}"
        if not isinstance(scope, str):
            return self._bad("codingPreferences", key, "scope")
        if not isinstance(target, str) or not target.strip():
            return self._bad("codingPreferences", key, "id")
        updated_at = self._time("codingPreferences", key, row.get("updatedAt"), True)
        if updated_at is None:
            return self._bad("codingPreferences", key, "updatedAt")
        level = row.get("level")
        if not isinstance(level, str):
            return self._bad("codingPreferences", key, "level")
        servers = row.get("mcpServers") or []
        if not isinstance(servers, list) or not all(isinstance(s, dict) and isinstance(s.get("kind"), str) and isinstance(s.get("id"), str) for s in servers):
            return self._bad("codingPreferences", key, "mcpServers")
        item_id = self._target(scope, target) if scope in SCOPES else target
        allowed = [{"kind": s["kind"], "id": self.connector_ids.get(s["id"], s["id"]) if s["kind"] == "connector" else s["id"]} for s in servers]

        def work():
            if scope not in SCOPES:
                raise Refusal("CODING_PREFERENCE_SCOPE_INVALID", scope=scope)
            if level not in LEVELS:
                raise Refusal("CODING_PREFERENCE_LEVEL_INVALID", level=level)
            if scope == "chat" and (item_id not in self.server.conversations or self.server.conversations[item_id].get("deletedAt")):
                raise Refusal("CONVERSATION_NOT_FOUND")
            if scope == "project" and (item_id not in self.server.projects or self.server.projects[item_id].get("deletedAt")):
                raise Refusal("PROJECT_NOT_FOUND")
            if scope == "agent" and item_id not in self.server.agents:
                raise Refusal("AGENT_GRAPH_NOT_FOUND", graphId=item_id)
            old = self.server.preferences.get(f"{scope}#{item_id}")
            if old and not self._wins(updated_at, old.get("updatedAt") or old["setAt"]):
                return
            distinct = []
            for s in allowed:
                if s not in distinct:
                    distinct.append(s)
            odd = next((s for s in distinct if s["kind"] not in ("connector", "local")), None)
            if odd:
                raise Refusal("CODING_MCP_SERVER_KIND_INVALID", kind=odd["kind"])
            missing = next((s for s in distinct if (s["id"] not in self.server.local_servers if s["kind"] == "local"
                                                    else (self.server.tools.get(s["id"]) or {}).get("provider") != "mcp")), None)
            if missing:
                raise Refusal("CODING_MCP_SERVER_NOT_FOUND", id=missing["id"])
            self.server.preferences[f"{scope}#{item_id}"] = {"scope": scope, "id": item_id, "level": level, "mcpServers": distinct,
                                                             "setAt": updated_at, "updatedAt": updated_at}

        self._settle("codingPreferences", key, work)

    def tombstone(self, table: str, item_id: str) -> None:
        if table == "connectors":
            self.server.remove_connector(item_id)
        elif table == "localMcpServers":
            self.server.remove_local_server(item_id)
        else:
            scope, _, target = item_id.partition("#")
            if scope not in SCOPES or not target:
                return self._reject("tombstones", item_id, "SYNC_BAD_ROW", table="tombstones", field="id")
            self.server.preferences.pop(f"{scope}#{self._target(scope, target)}", None)
