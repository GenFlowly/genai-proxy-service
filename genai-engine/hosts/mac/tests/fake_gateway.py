"""A fake of Electron's connector gateway (README "Connector gateway"), mounted on the fake host
socket, with a fake MCP server and a fake API behind it in this process.

It holds the real key, as the app's vault does, and keeps to the app's rules: the destination and
an MCP server's headers come from what it holds of the connector or the draft, never from the
request; a marker is replaced with its value only in a header or in a query parameter named for a
key; every key value in an answer goes back as its marker; a refusal carries `x-engine-refused`.
Every request it got and every request upstream got is kept, for a test to look at.
"""
import json
import re
import threading
from typing import Callable, Optional
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit

from graph_tools.providers.template import render_mapping

REAL_KEY = "sk-live-THIS-MUST-NOT-LEAK-1234"
MARKER = re.compile(r"gateway\.key\.([A-Za-z0-9_]+)\.")
_KEY_PARAMETER = re.compile(
    r"([a-z0-9_.-]*(key|token|secret|password|signature)|auth|authorization|app[_.-]?id|sig)", re.IGNORECASE | re.ASCII
)
_MCP_HEADERS = ("accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id")


class FakeMcpServer:
    """A streamable-HTTP MCP server that answers JSON: initialize, tools/list and tools/call."""

    def __init__(self):
        self.name = "Fake notes"
        self.tools = [{"name": "find-notes", "description": "Finds notes.",
                       "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}}]
        # (tool, arguments, the headers the server got) -> (text, is_error)
        self.answer: Callable[[str, dict, dict], tuple[str, bool]] = (
            lambda tool, args, headers: (f"found {args.get('q')}", False))
        self.sse = False

    def handle(self, method: str, headers: dict, body: bytes) -> tuple[int, dict, bytes]:
        if method == "GET":
            return 405, {}, b""
        if method == "DELETE":
            return 200, {}, b""
        message = json.loads(body or b"{}")
        if "id" not in message:
            return 202, {}, b""
        params = message.get("params") or {}
        if message.get("method") == "initialize":
            result = {"protocolVersion": params.get("protocolVersion"), "capabilities": {"tools": {}},
                      "serverInfo": {"name": self.name, "version": "1.0"}}
        elif message.get("method") == "tools/list":
            result = {"tools": self.tools}
        elif message.get("method") == "tools/call":
            text, is_error = self.answer(params.get("name"), params.get("arguments") or {}, headers)
            result = {"content": [{"type": "text", "text": text}], "isError": is_error}
        else:
            reply = {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "Method not found"}}
            return 200, {"content-type": "application/json"}, json.dumps(reply).encode()
        reply = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}).encode()
        if self.sse:
            return 200, {"content-type": "text/event-stream", "mcp-session-id": "session-1"}, b"event: message\ndata: " + reply + b"\n\n"
        return 200, {"content-type": "application/json", "mcp-session-id": "session-1"}, reply


class FakeGateway:
    def __init__(self):
        self.lock = threading.Lock()
        # {(partition, credentialRef): {name: value}}: the vault's connector keys.
        self.vault: dict[tuple, dict] = {}
        # {(partition, id): {"kind": "mcp", "url", "headers", "credentialRef"}
        #  | {"kind": "openapi", "credentialRef", "operations": {name: {"method", "url"}}}}
        self.connectors: dict[tuple, dict] = {}
        # {draft id: {"partition", "kind": "mcp" | "spec", "url", "headers", "credentialRef"}}
        self.drafts: dict[str, dict] = {}
        # {route kind ("check", "mcp", "op", "spec", "keys"): (status, code, params)}: how the next such request is
        # refused, and how every one is.
        self.refusals: dict[str, tuple[int, str, dict]] = {}
        self.always_refused: dict[str, tuple[int, str, dict]] = {}
        self.requests: list[dict] = []
        self.upstream: list[dict] = []
        self.mcp = FakeMcpServer()
        # (method, url, headers, body) -> (status, headers, body): the API behind every operation.
        self.api: Callable[[str, str, dict, bytes], tuple[int, dict, bytes]] = self._api
        # {url: (status, text)}: the documents a spec draft fetches.
        self.specs: dict[str, tuple[int, str]] = {}

    @staticmethod
    def _api(method, url, headers, body):
        query = dict(parse_qsl(urlsplit(url).query))
        return 200, {"content-type": "text/plain"}, f"found {query.get('q')}".encode()

    def hold_key(self, partition: str, ref: str, values: Optional[dict] = None) -> None:
        self.vault[(partition, ref)] = dict(values or {"token": REAL_KEY})

    def add_mcp(self, partition: str, connector_id: str, url: str, headers: dict, credential_ref: str = "") -> None:
        self.connectors[(partition, connector_id)] = {"kind": "mcp", "url": url, "headers": headers, "credentialRef": credential_ref}

    def add_operation(self, partition: str, connector_id: str, name: str, method: str, url: str, credential_ref: str = "") -> None:
        connector = self.connectors.setdefault((partition, connector_id), {"kind": "openapi", "operations": {}})
        connector["credentialRef"] = credential_ref
        connector["operations"][name] = {"method": method, "url": url}

    def requests_to(self, kind: str) -> list[dict]:
        return [r for r in self.requests if r["kind"] == kind]

    # --- the routes -------------------------------------------------------------

    def mount(self, app) -> None:
        from fastapi import Request

        @app.get("/host/connector-keys")
        async def connector_keys(request: Request):
            partition = await self._seen(request, "keys")
            if (refused := self._refused("keys")) is not None:
                return refused
            return {"keys": {ref: sorted(values) for (p, ref), values in self.vault.items() if p == partition}}

        @app.post("/connector/{connector_id}/check")
        async def check(connector_id: str, request: Request):
            partition = await self._seen(request, "check")
            if (refused := self._refused("check")) is not None:
                return refused
            if (partition, connector_id) not in self.connectors:
                return self.refusal(404, "CONNECTOR_NOT_FOUND")
            return {}

        @app.post("/connector-draft/{draft_id}/check")
        async def draft_check(draft_id: str, request: Request):
            partition = await self._seen(request, "check")
            if (refused := self._refused("check")) is not None:
                return refused
            if self._draft(partition, draft_id, "mcp") is None:
                return self.refusal(404, "CONNECTOR_DRAFT_UNKNOWN")
            return {}

        @app.api_route("/connector/{connector_id}/mcp", methods=["POST", "GET", "DELETE"])
        async def mcp(connector_id: str, request: Request):
            partition = await self._seen(request, "mcp")
            connector = self.connectors.get((partition, connector_id))
            if connector is None or connector["kind"] != "mcp":
                return self.refusal(404, "CONNECTOR_NOT_FOUND")
            return await self._mcp(request, partition, connector)

        @app.api_route("/connector-draft/{draft_id}/mcp", methods=["POST", "GET", "DELETE"])
        async def draft_mcp(draft_id: str, request: Request):
            partition = await self._seen(request, "mcp")
            draft = self._draft(partition, draft_id, "mcp")
            if draft is None:
                return self.refusal(404, "CONNECTOR_DRAFT_UNKNOWN")
            return await self._mcp(request, partition, draft)

        @app.get("/connector-draft/{draft_id}/spec")
        async def spec(draft_id: str, request: Request):
            from fastapi.responses import Response

            partition = await self._seen(request, "spec")
            if (refused := self._refused("spec")) is not None:
                return refused
            draft = self._draft(partition, draft_id, "spec")
            if draft is None:
                return self.refusal(404, "CONNECTOR_DRAFT_UNKNOWN")
            status, text = self.specs.get(draft["url"], (404, "not found"))
            self.upstream.append({"method": "GET", "url": draft["url"], "headers": {}, "body": b""})
            return Response(text.encode()[: 4 * 1024 * 1024 + 1], status_code=status, media_type="application/json")

        @app.api_route("/connector/{connector_id}/op/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
        async def operation(connector_id: str, rest: str, request: Request):
            partition = await self._seen(request, "op")
            return await self._operation(request, partition, connector_id)

    async def _seen(self, request, kind: str) -> str:
        body = await request.body()
        with self.lock:
            self.requests.append({"kind": kind, "method": request.method,
                                  "target": request.scope["raw_path"].decode() + (
                                      "?" + request.scope["query_string"].decode() if request.scope["query_string"] else ""),
                                  "headers": {k.lower(): v for k, v in request.headers.items()}, "body": body})
        return request.headers.get("x-engine-partition")

    def _draft(self, partition: str, draft_id: str, kind: str) -> Optional[dict]:
        draft = self.drafts.get(draft_id)
        return draft if draft and draft["partition"] == partition and draft["kind"] == kind else None

    def _refused(self, kind: str):
        refusal = self.refusals.pop(kind, None) or self.always_refused.get(kind)
        return None if refusal is None else self.refusal(refusal[0], refusal[1], **refusal[2])

    @staticmethod
    def refusal(status: int, code: str, **params):
        from fastapi.responses import JSONResponse

        return JSONResponse({"error": code, "code": code, "params": params}, status_code=status, headers={"x-engine-refused": code})

    def _key(self, partition: str, saved: dict) -> dict:
        return self.vault.get((partition, saved.get("credentialRef")), {}) if saved.get("credentialRef") else {}

    def _masked(self, data: bytes, key: dict) -> bytes:
        for name, value in key.items():
            data = data.replace(value.encode(), f"gateway.key.{name}.".encode())
        return data

    async def _mcp(self, request, partition: str, saved: dict):
        from fastapi.responses import Response

        if (refused := self._refused("mcp")) is not None:
            return refused
        key = self._key(partition, saved)
        if saved.get("credentialRef") and not key:
            return self.refusal(409, "CONNECTOR_KEY_NOT_ON_MAC")
        headers = {k: v for k, v in request.headers.items() if k.lower() in _MCP_HEADERS}
        headers.update({k.lower(): v for k, v in render_mapping(saved.get("headers") or {}, {}, key).items()})
        body = await request.body()
        self.upstream.append({"method": request.method, "url": saved["url"], "headers": headers, "body": body})
        status, answer_headers, answer = self.mcp.handle(request.method, headers, body)
        return Response(self._masked(answer, key), status_code=status, headers=answer_headers)

    async def _operation(self, request, partition: str, connector_id: str):
        from fastapi.responses import Response

        if (refused := self._refused("op")) is not None:
            return refused
        connector = self.connectors.get((partition, connector_id))
        raw = request.scope["raw_path"].decode()
        prefix = f"/connector/{connector_id}/op/"
        name, _, path = raw[len(prefix):].partition("/")
        operation = (connector or {}).get("operations", {}).get(unquote(name)) if connector else None
        if operation is None:
            return self.refusal(404, "CONNECTOR_NOT_FOUND")
        if request.method != operation["method"]:
            return self.refusal(405, "CONNECTOR_ROUTE_UNKNOWN")
        key = self._key(partition, connector)
        if connector.get("credentialRef") and not key:
            return self.refusal(409, "CONNECTOR_KEY_NOT_ON_MAC")
        body = await request.body()
        query = parse_qsl(request.scope["query_string"].decode(), keep_blank_values=True)
        for place in ["/" + path, body.decode("utf-8", "replace"), *(f"{n}={v}" for n, v in query if not _KEY_PARAMETER.fullmatch(n))]:
            if found := MARKER.search(place):
                return self.refusal(403, "TOOL_KEY_PLACE_NOT_ALLOWED", placeholder=f"{{{{credential.{found.group(1)}}}}}")

        def real(text: str) -> str:
            return MARKER.sub(lambda m: key.get(m.group(1), m.group(0)), text)

        headers = {k.lower(): real(v) for k, v in request.headers.items()
                   if not k.lower().startswith("x-engine-") and k.lower() not in ("host", "content-length")}
        origin = "{0.scheme}://{0.netloc}".format(urlsplit(operation["url"]))
        url = origin + "/" + path + ("?" + urlencode([(n, real(v)) for n, v in query]) if query else "")
        self.upstream.append({"method": request.method, "url": url, "headers": headers, "body": body})
        status, answer_headers, answer = self.api(request.method, url, headers, body)
        masked_headers = {k: self._masked(v.encode(), key).decode() for k, v in answer_headers.items()}
        return Response(self._masked(answer, key), status_code=status, headers=masked_headers)
