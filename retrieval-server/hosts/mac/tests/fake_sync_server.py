"""A fake of the proxy's `/api/v1/sync/build` for the sync client's tests, the
Python twin of desktop-app/test/sync/fakeSyncServer.ts: conversations with
their pins, projects, messages insert-only, tombstones, last writer wins by
updatedAt, a clock clamp, a cursor over every change, the server's caps and
codes, and the knobs a test turns (failures, dropped connections, lost
replies, a minimum app version). In-process on a loopback port the OS picks.

Also the blob sync's server half (UA-638): `/api/v1/sync/blobs` answering
presigned-looking URLs on this same server, and `/s3/<key>` taking a PUT and
serving a GET of the bytes in `blobs`, the fake bucket.
"""
import json
import re
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Optional
from urllib.parse import parse_qs, urlparse

UUID_V4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
CLOCK_AHEAD_S = 5 * 60
MAX_ROWS = 500
MAX_BYTES = 5 * 1024 * 1024
DEFAULT_LIMIT = 200
MAX_LIMIT = 200


def iso(seconds: float) -> str:
    from hosts.mac.sync.state import iso as _iso

    return _iso(seconds)


def _version(text: str) -> tuple:
    return tuple(int(p) for p in re.findall(r"\d+", text)[:3])


class FakeSyncServer:
    def __init__(self, clock: Callable[[], float] = time.time):
        self.clock = clock
        self.conversations: dict[str, dict] = {}
        self.projects: dict[str, dict] = {}
        self.messages: dict[str, dict] = {}
        self.changes: list[tuple[int, str, str]] = []
        self.seq = 0
        self.pushes: list[dict] = []
        self.pulls: list[dict] = []
        self.refusals: list[dict] = []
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
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None

    # --- lifecycle -----------------------------------------------------------------
    def start(self) -> "FakeSyncServer":
        server = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _handle(self):
                with server.lock:
                    if server.drops > 0:
                        server.drops -= 1
                        drop = True
                    else:
                        drop = False
                if drop:
                    self.close_connection = True
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                url = urlparse(self.path)
                headers = {k.lower(): v for k, v in self.headers.items()}
                if url.path.startswith("/s3/"):
                    answer = server.respond_s3(self.command, url.path[len("/s3/"):], headers, raw)
                else:
                    answer = server.respond(self.command, url.path, {k: v[-1] for k, v in parse_qs(url.query).items()},
                                            headers, raw.decode("utf-8"))
                if answer is None:
                    self.close_connection = True
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
                status, body = answer
                if isinstance(body, bytes):
                    payload, content_type = body, server.blob_types.get(url.path[len("/s3/"):], "application/octet-stream")
                else:
                    payload, content_type = json.dumps(body).encode("utf-8"), "application/json"
                self.send_response(status)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_PUT = _handle

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._thread.join(5)

    @property
    def url(self) -> str:
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    # --- what another client did -------------------------------------------------------
    def now_iso(self) -> str:
        return iso(self.clock())

    def put_conversation(self, row: dict) -> None:
        with self.lock:
            base = {"title": None, "projectId": None, "pinnedAt": None, "lastReadAt": None, "lastReplyAt": None,
                    "agentId": None, "parentConversationId": None, "client": "REACT_APP"}
            self.conversations[row["id"]] = {**base, **self.conversations.get(row["id"], {}), **row}
            self._record("conversations", row["id"])

    def put_project(self, row: dict) -> None:
        with self.lock:
            self.projects[row["id"]] = {**self.projects.get(row["id"], {}), **row}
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
                                   "settingsHash": query.get("settingsHash")})
            if self.failures and self.failures.get("remaining", 0) > 0:
                self.failures["remaining"] -= 1
                return self.failures["status"], self.failures.get("body") or {"code": "FAILED"}
            if method == "GET":
                since = query.get("since")
                if since is not None and not since.isdigit():
                    return 400, {"code": "SYNC_CURSOR_INVALID"}
                return 200, self._pull_page(int(since) if since else 0, int(query.get("limit") or DEFAULT_LIMIT))
            if len(text) > MAX_BYTES:
                return 413, {"code": "SYNC_TOO_LARGE"}
            body = json.loads(text)
            self.pushes.append(body)
            if any(isinstance(rows, list) and len(rows) > MAX_ROWS for rows in body.values()):
                return 413, {"code": "SYNC_TOO_LARGE"}
            bad = self._bad_id(body)
            if bad is not None:
                return 400, bad
            result = self._apply_push(body)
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
        return 200, {"put": {key: f"{self.url}/s3/{key}" for key in put if key not in self.blobs},
                     "get": {key: f"{self.url}/s3/{key}" for key in get if key in self.blobs},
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
        for table in ("projects", "conversations", "pins", "messages", "tombstones"):
            for row in body.get(table) or []:
                if not isinstance(row.get("id"), str) or not UUID_V4.match(row["id"]):
                    return {"code": "SYNC_BAD_ID", "params": {"table": table, "id": str(row.get("id"))}}
        return None

    def _apply_push(self, body: dict) -> dict:
        rejected: list[dict] = []
        clamped: list[dict] = []
        limit = iso(self.clock() + CLOCK_AHEAD_S)

        def clamp(table: str, row: dict) -> str:
            updated_at = str(row.get("updatedAt"))
            if updated_at <= limit:
                return updated_at
            taken = self.now_iso()
            clamped.append({"table": table, "id": row["id"], "updatedAt": taken})
            return taken

        for row in body.get("tombstones") or []:
            table = {"conversations": self.conversations, "projects": self.projects}.get(row.get("table"))
            if table is None:
                rejected.append({"table": "tombstones", "id": row.get("id"), "code": "SYNC_BAD_ROW"})
                continue
            existing = table.get(row["id"])
            table[row["id"]] = {**(existing or {"id": row["id"], "createdAt": row["deletedAt"]}),
                                "updatedAt": row["deletedAt"], "deletedAt": row["deletedAt"]}
            self._record(row["table"], row["id"])
        for row in body.get("projects") or []:
            existing = self.projects.get(row["id"])
            if existing and existing.get("deletedAt"):
                continue
            updated_at = clamp("projects", row)
            if existing and existing["updatedAt"] >= updated_at:
                continue
            self.projects[row["id"]] = {**(existing or {}), "id": row["id"], "name": row.get("name"),
                                        "createdAt": (existing or {}).get("createdAt") or row.get("createdAt"), "updatedAt": updated_at}
            self._record("projects", row["id"])
        for row in body.get("conversations") or []:
            existing = self.conversations.get(row["id"])
            if existing and existing.get("deletedAt"):
                continue
            if row.get("projectId") and row["projectId"] not in self.projects:
                rejected.append({"table": "conversations", "id": row["id"], "code": "SYNC_UNKNOWN_PARENT"})
                continue
            agent_id = row.get("agentId")
            if agent_id and not str(agent_id).startswith("bundled:"):
                rejected.append({"table": "conversations", "id": row["id"], "code": "SYNC_UNKNOWN_AGENT"})
                continue
            updated_at = clamp("conversations", row)
            if existing and existing["updatedAt"] >= updated_at:
                continue
            self.conversations[row["id"]] = {"pinnedAt": None, "lastReplyAt": None, "parentConversationId": None, **(existing or {}),
                                             "id": row["id"], "title": row.get("title"), "projectId": row.get("projectId"),
                                             "lastReadAt": row.get("lastReadAt"), "agentId": agent_id, "client": row.get("client"),
                                             "createdAt": (existing or {}).get("createdAt") or row.get("createdAt"), "updatedAt": updated_at}
            self._record("conversations", row["id"])
        for row in body.get("pins") or []:
            existing = self.conversations.get(row["id"])
            if not existing or existing.get("deletedAt"):
                continue
            updated_at = clamp("pins", row)
            if existing["updatedAt"] > updated_at:
                continue
            self.conversations[row["id"]] = {**existing, "pinnedAt": row.get("pinnedAt"), "updatedAt": max(existing["updatedAt"], updated_at)}
            self._record("conversations", row["id"])
        for row in body.get("messages") or []:
            if row["id"] in self.messages:
                continue
            if row.get("conversationId") not in self.conversations:
                rejected.append({"table": "messages", "id": row["id"], "code": "SYNC_UNKNOWN_CONVERSATION"})
                continue
            if row.get("previousMessageId") and row["previousMessageId"] not in self.messages:
                rejected.append({"table": "messages", "id": row["id"], "code": "SYNC_UNKNOWN_PARENT"})
                continue
            self.messages[row["id"]] = {**row, "sequence": self._sequence_for(row["conversationId"])}
            self._record("messages", row["id"])
        self.refusals.extend(rejected)
        return {"cursor": str(self.seq), "partIds": {}, "instructionIds": {}, "agentIds": {}, "connectorIds": {},
                "rejected": rejected, "clamped": clamped}

    def _pull_page(self, since: int, limit_asked: int) -> dict:
        limit = min(max(1, limit_asked or DEFAULT_LIMIT), MAX_LIMIT)
        due = [c for c in self.changes if c[0] > since][:limit]
        page: dict = {"conversations": [], "messages": [], "projects": [], "pins": [], "tombstones": [], "agents": [], "parts": [],
                      "instructions": []}
        for _, table, item_id in due:
            if table == "conversations":
                row = self.conversations[item_id]
                if row.get("deletedAt"):
                    page["tombstones"].append({"table": "conversations", "id": item_id, "deletedAt": row["deletedAt"]})
                else:
                    page["conversations"].append({**row, "activityAt": row["updatedAt"]})
                    page["pins"].append({"id": item_id, "pinnedAt": row.get("pinnedAt"), "updatedAt": row["updatedAt"]})
            elif table == "projects":
                row = self.projects[item_id]
                if row.get("deletedAt"):
                    page["tombstones"].append({"table": "projects", "id": item_id, "deletedAt": row["deletedAt"]})
                else:
                    page["projects"].append(row)
            elif table == "messages":
                page["messages"].append(self.messages[item_id])
        last = due[-1][0] if due else since
        return {"cursor": str(last), "hasMore": any(c[0] > last for c in self.changes), **page}
