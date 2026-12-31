"""A fake Electron host socket and a real sidecar process for the Mac tests."""
import asyncio
import base64
import inspect
import json
import os
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable

import httpx

from hosts.mac.clock import AHEAD_HEADER
from hosts.mac.tests import loop_writes, sandbox

ROOT = Path(__file__).resolve().parents[3]
SCRATCH = Path(os.environ.get("ENGINE_TEST_TMP") or tempfile.gettempdir())
MODELS_DIR = os.environ.get("ENGINE_TEST_MODELS_DIR", "")


def short_dir(prefix: str) -> Path:
    """A folder with a short path: Unix socket paths stop at 104 bytes."""
    base = Path("/tmp") if len(str(SCRATCH)) > 40 else SCRATCH
    return Path(tempfile.mkdtemp(prefix=prefix, dir=base))


class Script:
    """What the fake vendor answers, by how the call's last user message starts."""

    def __init__(self):
        self.lock = threading.Lock()
        self.calls: list[dict] = []
        self.delay_sec = 0.0
        self.hold: dict[str, float] = {}
        self.fail_first: dict[str, int] = {}
        self.fail_with: dict[str, tuple[int, dict]] = {}
        # The tools the model calls first, or a list of such lists: one per round of the tool loop.
        self.tool_calls: dict[str, list] = {}
        self.answers: dict[str, str] = {}
        self.coding: dict[str, list] = {}
        self.jobs: dict[str, dict] = {}
        self.answers_to_questions: list[dict] = []
        self.stopped: list[str] = []
        self.mcp_calls: list[dict] = []
        self.connector_calls: list[dict] = []
        self.crash_reports: list[bytes] = []
        self.partitions: list = []
        self.run_active: list = []
        self.run_active_fails = False
        self.fail_answers = 0
        # The vault: {(partition, namespace, vendor): value}; a staged key's vendor ends in "#staged".
        # default_keys answer for every partition, so a turn runs as This Mac with keys unless a test clears them.
        self.vault: dict[tuple, str] = {}
        self.default_keys: set[tuple] = {("llm", "openai"), ("llm", "anthropic")}
        # A key the fake vendors take: one that starts with this.
        self.good_key_prefix = "sk-good"
        self.key_checks: list[dict] = []
        # The next "check" of an OpenAI key, or "delete" of a key, waits: set once it is here, and to be set to go on.
        self.held: dict[str, tuple[threading.Event, threading.Event]] = {}
        # Keys the cloud re-wrapped for this Mac, as the sidecar handed them over (UA-634), and what the app answers.
        self.wrapped_keys: list[dict] = []
        self.wrapped_answer = lambda items: {"accepted": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items], "kept": []}
        # Keys the sidecar asked the app to seal and upload (keys up, UA-634), and what the app answers.
        self.uploaded_keys: list[dict] = []
        self.not_taken: list[tuple[str, list[str]]] = []
        self.not_taken_answer: Callable[[], object] = dict
        self.upload_answer = lambda items: {"uploaded": [{"kind": i["kind"], "vendor": i["vendor"]} for i in items],
                                            "failed": []}
        self.searches: list[dict] = []
        # Prompts whose call the gateway can't get to the vendor (502 VENDOR_UNREACHABLE).
        self.unreachable: set[str] = set()
        self.agents: dict[str, dict] = {}
        # The app's way to our API, for a test that syncs; and every SyncStatus the sidecar posted.
        self.cloud: FakeCloud | None = None
        self.sync_statuses: list[dict] = []
        self.realtime: list[dict] = []
        self.realtime_fail_with_transcription = False

    def key_names(self, partition: str) -> list[dict]:
        names = set(self.default_keys) | {(ns, v) for (p, ns, v) in self.vault if p == partition and not v.endswith("#staged")}
        return [{"namespace": ns, "vendor": v} for ns, v in sorted(names)]

    def answer_for(self, prompt: str) -> str:
        for key, text in self.answers.items():
            if prompt.startswith(key):
                return text
        return f"echo: {prompt[-40:]}"


class FakeCloud:
    """The app's `/cloud` routes (desktop-app/src/engine/cloud.ts) in front of a fake of our API
    (fake_sync_server.py): the calls of its list, the account's token added here, and a name good
    for one transfer in place of each address in the bucket."""

    ROUTES = json.loads((Path(__file__).parent / "fixtures" / "cloud_routes.json").read_text())
    MAX_FILE_BYTES = 20 * 1024 * 1024

    def __init__(self, api, runner_id: str, *, version: str = "1.0.0"):
        self.api = api
        self.runner_id = runner_id
        self.version = version
        # The account's token; None while the app isn't signed in to it.
        self.token: str | None = "token-1"
        # The accounts whose token our API refused, every call that arrived, and those that aren't on the list.
        self.rejected: list[str] = []
        self.calls: list[str] = []
        self.refused: list[str] = []
        # How far our API's clock is ahead of this Mac's, as the app would say with every answer.
        self.ahead_s: Callable[[], float] | None = None
        self._files: dict[str, tuple[str, str, str]] = {}
        # What our API has of further accounts; `api` is the first one's. And every call with its partition.
        self.others: dict[str, object] = {}
        self.seen: list[tuple[str, str]] = []
        self._holds: dict[tuple[str, str], tuple[threading.Event, threading.Event]] = {}

    def hold(self, partition: str, call: str) -> tuple[threading.Event, threading.Event]:
        """The partition's next `call` ("GET /api/v1/sync/build") waits: set once it is here, and to be set to go on."""
        held = self._holds[(partition, call)] = (threading.Event(), threading.Event())
        return held

    async def arrive(self, partition: str, call: str) -> None:
        arrived, go_on = self._holds.pop((partition, call), (None, None))
        if arrived is None:
            return
        arrived.set()
        while not go_on.is_set():
            await asyncio.sleep(0.005)

    def respond(self, method: str, path: str, query: dict, headers: dict, raw: bytes):
        partition = headers["x-engine-partition"]
        self.seen.append((partition, f"{method} {path}"))
        api = self.others.get(partition, self.api)
        if path == "/file":
            return self._file(method, query.get("name"), headers, raw)
        self.calls.append(f"{method} {path}")
        if f"{method} {path.replace(self.runner_id, '{device}')}" not in self.ROUTES:
            self.refused.append(f"{method} {path}")
            return 403, {"code": "CLOUD_NOT_ALLOWED"}
        sent = {"user-agent": f"GenflowlyDesktop/{self.version} runner/{self.runner_id}"}
        if path != "/health":
            if self.token is None:
                return 401, {"code": "ACCOUNT_NOT_SIGNED_IN"}
            sent["authorization"] = f"Bearer {self.token}"
        answer = None if api.dropped() else api.respond(method, path, query, sent, raw.decode("utf-8"))
        if answer is None:
            return 502, {"code": "CLOUD_UNREACHABLE"}
        status, body = answer
        if status == 401:
            self.rejected.append(partition)
        if path == "/api/v1/sync/blobs" and status == 200:
            body = {**body, "put": self._named(partition, "PUT", body["put"]), "get": self._named(partition, "GET", body["get"])}
        return status, body

    def _named(self, partition: str, method: str, addresses: dict) -> dict:
        names = {}
        for key, address in addresses.items():
            names[key] = secrets.token_hex(8)
            self._files[names[key]] = (partition, method, address)
        return names

    def _file(self, method: str, name: str, headers: dict, raw: bytes):
        from hosts.mac.tests.fake_sync_server import BUCKET

        partition, allowed, address = self._files.pop(name, (None, None, None))
        if (partition, allowed) != (headers["x-engine-partition"], method):
            return 404, {"code": "CLOUD_FILE_UNKNOWN"}
        if method == "PUT" and int(headers.get("content-length") or self.MAX_FILE_BYTES + 1) > self.MAX_FILE_BYTES:
            return 413, {"code": "CLOUD_FILE_TOO_LARGE"}
        return self.others.get(partition, self.api).respond_s3(method, address[len(BUCKET):], headers, raw)


def _last_user_text(body: dict) -> str:
    for message in reversed(body.get("messages") or []):
        if message.get("role") == "user":
            content = message.get("content")
            if isinstance(content, list):
                return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
            return content or ""
    return ""


def build_fake_host(token: bytes, script: Script):
    from fastapi import FastAPI, Request, WebSocket
    from fastapi.responses import JSONResponse, Response, StreamingResponse

    from hosts.mac import auth

    app = FastAPI()

    @app.post("/vendor/openai/v1/chat/completions")
    async def chat(request: Request):
        body = await request.json()
        prompt = _last_user_text(body)
        with script.lock:
            script.calls.append({"prompt": prompt, "messages": body.get("messages") or [],
                                 "auth": request.headers.get("authorization"),
                                 "partition": request.headers.get("x-engine-partition"),
                                 "tools": [t["function"]["name"] for t in body.get("tools") or []],
                                 "parameters": {t["function"]["name"]: t["function"].get("parameters") for t in body.get("tools") or []},
                                 "at": time.time()})
            failing = next((k for k, n in script.fail_first.items() if prompt.startswith(k) and n > 0), None)
            if failing:
                script.fail_first[failing] -= 1
        if failing:
            return JSONResponse({"error": {"message": "overloaded", "type": "overloaded_error"}}, status_code=529)
        refusal = next((r for k, r in script.fail_with.items() if prompt.startswith(k)), None)
        if refusal:
            return JSONResponse(refusal[1], status_code=refusal[0])
        if any(prompt.startswith(k) for k in script.unreachable):
            return JSONResponse({"error": "VENDOR_UNREACHABLE", "code": "VENDOR_UNREACHABLE"}, status_code=502)
        hold = next((s for k, s in script.hold.items() if prompt.startswith(k)), 0.0)
        asked = sum(bool(m.get("tool_calls")) for m in body.get("messages") or [])
        rounds = next((c for k, c in script.tool_calls.items() if prompt.startswith(k)), [])
        rounds = rounds if rounds and isinstance(rounds[0], list) else [rounds]
        tool_calls = rounds[asked] if asked < len(rounds) else None
        text = script.answer_for(prompt)
        model = body.get("model") or "gpt-test"

        def chunk(delta, finish=None):
            return "data: " + json.dumps({"id": "c1", "object": "chat.completion.chunk", "created": 0, "model": model,
                                          "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}) + "\n\n"

        if not body.get("stream"):
            message = {"role": "assistant", "content": None if tool_calls else text}
            if tool_calls:
                message["tool_calls"] = tool_calls
            await asyncio.sleep(hold)
            return {"id": "c1", "object": "chat.completion", "created": 0, "model": model,
                    "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if tool_calls else "stop"}],
                    "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}}

        async def stream():
            yield chunk({"role": "assistant", "content": ""})
            if hold:
                waited = 0.0
                while waited < hold:
                    await asyncio.sleep(0.1)
                    waited += 0.1
            if tool_calls:
                for i, call in enumerate(tool_calls):
                    yield chunk({"tool_calls": [{"index": i, **call}]})
                yield chunk({}, "tool_calls")
            else:
                for piece in [text[i:i + 6] for i in range(0, len(text), 6)]:
                    if script.delay_sec:
                        await asyncio.sleep(script.delay_sec)
                    yield chunk({"content": piece})
                yield chunk({}, "stop")
            yield "data: " + json.dumps({"id": "c1", "object": "chat.completion.chunk", "created": 0, "model": model,
                                         "choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 3,
                                                                  "total_tokens": 8}}) + "\n\n"
            yield "data: [DONE]\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream")

    @app.post("/vendor/anthropic/v1/messages")
    async def messages(request: Request):
        body = await request.json()
        prompt = _last_user_text(body)
        with script.lock:
            script.calls.append({"prompt": prompt, "auth": request.headers.get("x-api-key") or request.headers.get("authorization"), "vendor": "anthropic", "partition": request.headers.get("x-engine-partition"),
                                 "tools": [t.get("name") for t in body.get("tools") or []], "at": time.time(),
                                 "body": body})
        text = script.answer_for(prompt)
        model = body.get("model") or "claude-test"
        usage = {"input_tokens": 5, "output_tokens": 3}
        if not body.get("stream"):
            return {"id": "msg_1", "type": "message", "role": "assistant", "model": model,
                    "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "usage": usage}

        def event(kind, data):
            return f"event: {kind}\ndata: {json.dumps({'type': kind, **data})}\n\n"

        async def stream():
            yield event("message_start", {"message": {"id": "msg_1", "type": "message", "role": "assistant",
                                                      "model": model, "content": [], "stop_reason": None,
                                                      "usage": {"input_tokens": 5, "output_tokens": 0}}})
            yield event("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
            for piece in [text[i:i + 6] for i in range(0, len(text), 6)]:
                yield event("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": piece}})
            yield event("content_block_stop", {"index": 0})
            yield event("message_delta", {"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}})
            yield event("message_stop", {})

        return StreamingResponse(stream(), media_type="text/event-stream")

    async def _held(what: str) -> None:
        if what in script.held:
            arrived, go_on = script.held.pop(what)
            arrived.set()
            while not go_on.is_set():
                await asyncio.sleep(0.005)

    @app.get("/host/keys")
    async def key_names(request: Request):
        return {"keys": script.key_names(request.headers.get("x-engine-partition"))}

    @app.put("/host/keys/{namespace}/{vendor}")
    async def keep_key(namespace: str, vendor: str, request: Request):
        body = await request.json()
        name = vendor + ("#staged" if body.get("staged") else "")
        script.vault[(request.headers.get("x-engine-partition"), namespace, name)] = body["value"]
        return {"stored": True}

    @app.post("/host/keys/wrapped")
    async def wrapped_keys(request: Request):
        body = await request.json()
        items = body.get("keys") or []
        script.wrapped_keys.append({"partition": request.headers.get("x-engine-partition"), "keys": items})
        answer = script.wrapped_answer(items)
        return await answer if inspect.isawaitable(answer) else answer

    @app.post("/host/keys/upload")
    async def upload_keys(request: Request):
        body = await request.json()
        items = body.get("keys") or []
        script.uploaded_keys.append({"partition": request.headers.get("x-engine-partition"), "keys": items})
        answer = script.upload_answer(items)
        return await answer if inspect.isawaitable(answer) else answer

    @app.post("/host/keys/not-taken")
    async def keys_not_taken(request: Request):
        script.not_taken.append((request.headers.get("x-engine-partition"), (await request.json())["names"]))
        return script.not_taken_answer()

    @app.post("/host/keys/{namespace}/{vendor}/promote")
    async def promote_key(namespace: str, vendor: str, request: Request):
        partition = request.headers.get("x-engine-partition")
        value = script.vault.pop((partition, namespace, vendor + "#staged"), None)
        if value is not None:
            script.vault[(partition, namespace, vendor)] = value
        return {"promoted": value is not None}

    @app.delete("/host/keys/{namespace}/{vendor}")
    async def drop_key(namespace: str, vendor: str, request: Request):
        await _held("delete")
        name = vendor + ("#staged" if request.query_params.get("staged") == "1" else "")
        script.vault.pop((request.headers.get("x-engine-partition"), namespace, name), None)
        return {"deleted": True}

    def _checked(vendor: str, namespace: str, request: Request):
        partition = request.headers.get("x-engine-partition")
        staged = request.headers.get("x-engine-key-slot") == "staged"
        value = script.vault.get((partition, namespace, vendor + ("#staged" if staged else "")))
        script.key_checks.append({"vendor": vendor, "staged": staged, "auth": request.headers.get("authorization")})
        if value is None:
            return JSONResponse({"code": "VENDOR_KEY_MISSING"}, status_code=401)
        if not value.startswith(script.good_key_prefix):
            return JSONResponse({"error": {"message": "Incorrect API key provided"}}, status_code=401)
        return {"object": "list", "data": [{"id": "gpt-test"}]}

    @app.post("/vendor/tavily/search")
    async def tavily(request: Request):
        body = await request.json()
        script.searches.append({"query": body.get("query"), "auth": request.headers.get("authorization"),
                                "partition": request.headers.get("x-engine-partition")})
        return {"query": body.get("query"), "results": [
            {"title": "Porto", "url": "https://example.com/porto", "content": "Porto is a city in Portugal.",
             "score": 0.9}]}

    @app.get("/vendor/openai/v1/models")
    async def openai_models(request: Request):
        await _held("check")
        return _checked("openai", "llm", request)

    @app.get("/vendor/anthropic/v1/models")
    async def anthropic_models(request: Request):
        return _checked("anthropic", "llm", request)

    @app.post("/vendor/voyage/v1/embeddings")
    async def voyage_embed(request: Request):
        return _checked("voyage", "embedding", request)

    @app.post("/host/run-active")
    async def run_active(request: Request):
        body = await request.json()
        script.run_active.append((body.get("active"), request.headers.get("x-engine-partition")))
        if script.run_active_fails:
            return JSONResponse({"code": "BROKEN"}, status_code=500)
        return {"active": body.get("active")}

    @app.post("/coding/jobs")
    async def start_job(request: Request):
        job = await request.json()
        with script.lock:
            script.jobs[job["jobId"]] = {**job, "_partition": request.headers.get("x-engine-partition")}
        return {"jobId": job["jobId"]}

    @app.get("/coding/jobs/{job_id}/events")
    async def job_events(job_id: str, request: Request):
        start = int(request.query_params.get("from") or 0)
        if job_id not in script.jobs:
            return JSONResponse({"code": "NOT_FOUND"}, status_code=404)
        events = list(script.coding.get("default", []))

        async def stream():
            for seq, (kind, data, wait) in enumerate(events, start=1):
                if seq <= start:
                    continue
                if wait == "answer":
                    while not script.answers_to_questions:
                        await asyncio.sleep(0.1)
                else:
                    await asyncio.sleep(wait)
                yield f"id: {seq}\nevent: {kind}\ndata: {json.dumps(data)}\n\n"
                if kind in ("finish", "fail"):
                    return

        return StreamingResponse(stream(), media_type="text/event-stream")

    @app.post("/coding/jobs/{job_id}/answer")
    async def answer(job_id: str, request: Request):
        if script.fail_answers:
            script.fail_answers -= 1
            return JSONResponse({"code": "BUSY"}, status_code=503)
        script.answers_to_questions.append({"job": job_id, **(await request.json())})
        return {"ok": True}

    @app.post("/coding/jobs/{job_id}/stop")
    async def stop(job_id: str, request: Request):
        script.stopped.append(job_id)
        script.partitions.append(request.headers.get("x-engine-partition"))
        return {"ok": True}

    @app.post("/host/crash-report")
    async def crash_report(request: Request):
        script.crash_reports.append(await request.body())
        script.partitions.append(request.headers.get("x-engine-partition"))
        return JSONResponse({}, status_code=202)
    @app.post("/vendor/openai/v1/realtime/client_secrets")
    async def realtime_secret(request: Request):
        body = await request.json()
        script.realtime.append({"kind": "secret", "auth": request.headers.get("authorization"), "body": body,
                                "partition": request.headers.get("x-engine-partition")})
        if script.realtime_fail_with_transcription and (body["session"].get("audio") or {}).get("input"):
            return JSONResponse({"error": {"message": "bad transcription model"}}, status_code=400)
        return {"value": "ek_test_secret", "expires_at": 1999999999}

    @app.post("/vendor/openai/v1/realtime/calls")
    async def realtime_call(request: Request):
        from fastapi.responses import PlainTextResponse

        form = await request.form()
        script.realtime.append({"kind": "call", "auth": request.headers.get("authorization"),
                                "sdp": form.get("sdp"), "session": json.loads(form.get("session") or "{}")})
        return PlainTextResponse("v=0 answer", status_code=201, headers={"Location": "/v1/realtime/calls/rtc_test1"})

    @app.websocket("/vendor/openai/v1/realtime")
    async def realtime_sideband(websocket: WebSocket):
        script.realtime.append({"kind": "sideband", "call_id": websocket.query_params.get("call_id"),
                                "auth": websocket.headers.get("authorization"),
                                "partition": websocket.headers.get("x-engine-partition")})
        await websocket.accept()
        await websocket.send_text(json.dumps({"type": "session.created"}))
        try:
            while True:
                event = json.loads(await websocket.receive_text())
                script.realtime.append({"kind": "event", "event": event})
                if event.get("type") == "response.create":
                    responses = sum(1 for e in script.realtime if e.get("event", {}).get("type") == "response.create")
                    calls = [{"type": "function_call", "name": "lookup", "call_id": "fc_1", "arguments": "{}"}]
                    await websocket.send_text(json.dumps({"type": "response.done", "response": {
                        "output": calls if responses == 1 else [],
                        "usage": {"input_tokens": 7, "output_tokens": 5, "total_tokens": 12,
                                  "input_token_details": {"audio_tokens": 4, "text_tokens": 3},
                                  "output_token_details": {"audio_tokens": 5}}}}))
        except Exception:
            return

    @app.api_route("/cloud/{path:path}", methods=["GET", "POST", "PUT"])
    async def cloud(path: str, request: Request):
        if script.cloud is None:
            return JSONResponse({"code": "CLOUD_NOT_ALLOWED"}, status_code=404)
        raw = await request.body()
        await script.cloud.arrive(request.headers["x-engine-partition"], f"{request.method} /{path}")
        status, body = script.cloud.respond(request.method, f"/{path}", dict(request.query_params), dict(request.headers), raw)
        if isinstance(body, bytes):
            return Response(body, status_code=status, media_type="application/octet-stream")
        ahead_s = script.cloud.ahead_s
        return JSONResponse(body, status_code=status, headers={AHEAD_HEADER: str(round(ahead_s() * 1000))} if ahead_s else None)

    @app.post("/host/sync-status")
    async def sync_status(request: Request):
        script.sync_statuses.append(await request.json())
        return {}

    @app.post("/host/sync-keys")
    async def sync_keys(request: Request):
        return {}

    @app.post("/host/mac-keys")
    async def mac_keys(request: Request):
        return {"held": []}

    @app.get("/agents/{graph_id}")
    async def agent(graph_id: str, request: Request):
        script.partitions.append(request.headers.get("x-engine-partition"))
        found = script.agents.get(graph_id)
        if found is None:
            return JSONResponse({"code": "AGENT_NOT_FOUND"}, status_code=404)
        return found

    @app.post("/mcp/servers/{server_id}/call")
    async def mcp_call(server_id: str, request: Request):
        body = await request.json()
        script.mcp_calls.append({"server": server_id, **body})
        script.partitions.append(request.headers.get("x-engine-partition"))
        return {"content": [{"type": "text", "text": f"contents of {body['arguments'].get('path')}"}],
                "isError": False}

    @app.post("/mcp/connectors/{connector_id}/call")
    async def connector_call(connector_id: str, request: Request):
        body = await request.json()
        script.connector_calls.append({"connector": connector_id, **body})
        script.partitions.append(request.headers.get("x-engine-partition"))
        return {"content": [{"type": "text", "text": f"found {body['arguments'].get('q')}"}], "isError": False}

    return auth.AuthMiddleware(app, auth.Verifier(token), require_partition=True)


class FakeHost:
    def __init__(self, socket_path: str, token: bytes, script: Script):
        import uvicorn

        self.socket_path = socket_path
        self.script = script
        config = uvicorn.Config(build_fake_host(token, script), uds=socket_path, log_level="warning",
                                lifespan="off")
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def start(self):
        self.thread.start()
        deadline = time.time() + 10
        while not os.path.exists(self.socket_path):
            if time.time() > deadline:
                raise RuntimeError("the fake host did not start")
            time.sleep(0.02)
        return self

    def stop(self):
        self.server.should_exit = True
        self.thread.join(5)


IDENTITY = json.dumps({"mode": "local", "partition": "local", "user": None})


class Sidecar:
    """`python -m hosts.mac` with a launch line, under the profile the app runs it in (sandbox.py), and
    a signed client to its socket."""

    def __init__(self, base: Path, *, env: dict | None = None, models_dir: str = "", root: Path = ROOT):
        self.base = base
        self.root = root
        self.token = base64.b64encode(secrets.token_bytes(32))
        self.socket_dir = base / "s"
        self.socket_dir.mkdir(exist_ok=True)
        self.api_socket = str(self.socket_dir / "api.sock")
        self.host_socket = str(self.socket_dir / "host.sock")
        self.data_dir = str(base / "data")
        self.models_dir = models_dir or str(base / "models")
        # As the app's supervisor sets them: what the interpreter and its packages write goes into the data folder.
        (base / "data" / "tmp").mkdir(parents=True, exist_ok=True)
        self.env = {**os.environ, "LITELLM_LOCAL_MODEL_COST_MAP": "True", "TMPDIR": str(base / "data" / "tmp"),
                    "PYTHONPYCACHEPREFIX": str(base / "data" / "pycache"), **(env or {})}
        self.proc: subprocess.Popen | None = None
        self._reapers: list[subprocess.Popen] = []
        self.starts = 0
        self.version = (root / "hosts/mac/VERSION").read_text().strip()

    def launch_line(self, **overrides) -> str:
        line = {"token": self.token.decode(), "apiSocket": self.api_socket,
                "hostSocket": self.host_socket, "dataDir": self.data_dir, "modelsDir": self.models_dir,
                "engineVersion": self.version, **overrides}
        return json.dumps(line) + "\n"

    def command(self) -> list[str]:
        # Another tree (an earlier engine, a package) is run as it is.
        run = ["-c", loop_writes.SIDECAR] if self.root == ROOT else ["-m", "hosts.mac"]
        return sandbox.command([sys.executable, *run], engine=self.root, data=self.data_dir, models=self.models_dir,
                               sockets=self.socket_dir)

    def spawn(self, line: str | None = None) -> subprocess.Popen:
        self.starts += 1
        log = open(self.base / f"sidecar-{self.starts}.log", "w")
        proc = subprocess.Popen(self.command(), cwd=str(self.root), env=self.env,
                                stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, process_group=0)
        # Ends the sidecar's process group once this process is gone, however it went: only it holds the pipe's other
        # end. As a member it keeps the group's id from being given to anything else.
        self._reapers.append(subprocess.Popen(["/bin/sh", "-c", "trap '' TERM; read _; kill -9 0"], stdin=subprocess.PIPE,
                                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, process_group=proc.pid))
        proc.stdin.write((line or self.launch_line()).encode())
        proc.stdin.close()
        self.proc = proc
        return proc

    def run(self, line: str) -> subprocess.CompletedProcess:
        """A launch that ends by itself."""
        return subprocess.run(self.command(), cwd=str(self.root), env=self.env, input=line.encode(), capture_output=True, timeout=60)

    def start(self, timeout: float = 60.0) -> dict:
        self.spawn()
        return self.wait_ready(timeout)

    def wait_ready(self, timeout: float = 60.0) -> dict:
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"the sidecar exited {self.proc.returncode}: {self.logs()[-3000:]}")
            try:
                health = self.get("/engine/health").json()
                last = health
                if health.get("ready"):
                    return health
            except (httpx.HTTPError, ValueError):
                pass
            time.sleep(0.1)
        raise RuntimeError(f"the sidecar was not ready: {last} {self.logs()[-3000:]}")

    def client(self, timeout: float | None = 30.0) -> httpx.Client:
        from hosts.mac.hostclient import EngineAuth

        return httpx.Client(transport=httpx.HTTPTransport(uds=self.api_socket), base_url="http://engine",
                            auth=EngineAuth(self.token, required=False), timeout=timeout)

    def get(self, path: str, **kw) -> httpx.Response:
        with self.client() as c:
            return c.get(path, **kw)

    def post(self, path: str, **kw) -> httpx.Response:
        with self.client() as c:
            return c.post(path, headers={"X-Identity": IDENTITY, **kw.pop("headers", {})}, **kw)

    def kill9(self) -> None:
        os.killpg(self.proc.pid, signal.SIGKILL)
        self.proc.wait()

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(15)
            except subprocess.TimeoutExpired:
                self.kill9()
        while self._reapers:
            reaper = self._reapers.pop()
            reaper.stdin.close()
            reaper.wait()
        loop_writes.of_sidecar(self.logs())

    def logs(self) -> str:
        return "\n".join((self.base / f"sidecar-{i}.log").read_text() for i in range(1, self.starts + 1)
                         if (self.base / f"sidecar-{i}.log").exists())

    def db(self) -> sqlite3.Connection:
        conn = sqlite3.connect(f"file:{self.data_dir}/engine.sqlite?mode=ro", uri=True, timeout=30)
        conn.row_factory = sqlite3.Row
        return conn


FILES_TOOLS = [{"name": "read_file", "description": "Read a file", "inputSchema": {
    "type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}]


def add_files_server(sidecar: Sidecar, identity: str = IDENTITY, **settings) -> str:
    """A Mac-run server named `files`, added and its tools reported as the app does it; its id."""
    servers = "/api/v1/local-mcp-servers"
    with sidecar.client() as c:
        made = c.post(servers, json={"name": "files", "command": "npx", "args": ["server-files"], **settings}, headers={"X-Identity": identity})
        made.raise_for_status()
        c.put(f"{servers}/{made.json()['id']}/tools", json={"tools": FILES_TOOLS}, headers={"X-Identity": identity}).raise_for_status()
    return made.json()["id"]


def frames_of(text: str) -> list[dict]:
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def stream_turn(sidecar: Sidecar, body: dict, timeout: float = 60.0, identity: str = IDENTITY) -> tuple[httpx.Response, list[dict]]:
    with sidecar.client(timeout=timeout) as c:
        with c.stream("POST", "/api/v1/generate-text-stream", json=body,
                      headers={"X-Identity": identity}) as response:
            text = "".join(response.iter_text())
    if response.status_code >= 500:
        raise AssertionError(f"the turn answered {response.status_code}: {text[:500]}\n{sidecar.logs()[-4000:]}")
    return response, frames_of(text)


def cleanup(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)
