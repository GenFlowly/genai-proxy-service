#!/usr/bin/env python3
"""Live checks of the engine path (UA-594) against a deployed proxy, for the
test account once its turns take the engine path (EnginePathSwitch).

    API_BASE=https://development.genflowly.com TOKEN=<the test account's bearer token> \
    MODEL=gpt-5.4-nano VENDOR=OPENAI python3 scripts/engine-path-live-check.py [--keep]

TOKEN is the account's Auth0 access token (from the web app's requests) or a
developer API key (gfy_…). Each check prints PASS or FAIL with what it saw;
the exit status is the number of failures. The checks make real vendor calls
on the account's own key (a few short turns). The conversations they create
are deleted at the end unless --keep is given.

What the checks cover, and what stays manual, is in the checklist on UA-594.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

API_BASE = os.environ.get("API_BASE", "").rstrip("/")
TOKEN = os.environ.get("TOKEN", "")
MODEL = os.environ.get("MODEL", "gpt-5.4-nano")
VENDOR = os.environ.get("VENDOR", "OPENAI")
TIMEOUT_SEC = float(os.environ.get("TURN_TIMEOUT_SEC", "180"))
results: list[tuple[str, bool, str]] = []
conversations: list[str] = []


def request(method: str, path: str, body=None, stream: bool = False):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{API_BASE}/api/v1{path}", data=data, method=method, headers={
        "Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json", "User-Agent": "engine-path-live-check"})
    return urllib.request.urlopen(req, timeout=TIMEOUT_SEC)


def turn_body(prompt: str, conversation_id: str = "", **extra) -> dict:
    return {"aiConfig": {"aiVendor": VENDOR, "model": MODEL},
            "prompt": {"instructionId": "", "instructionVersion": "", "prompt": prompt},
            "selectedResponseId": None, "conversationId": conversation_id or None, "client": "REACT_APP",
            "generationId": str(uuid.uuid4()), **extra}


def read_frames(response, stop_after=None) -> tuple[str, list[dict]]:
    raw = b""
    frames = []
    while True:
        chunk = response.read1(65536) if hasattr(response, "read1") else response.read(65536)
        if not chunk:
            break
        raw += chunk
        *lines, rest = raw.split(b"\n")
        raw = rest
        for line in lines:
            text = line.decode("utf-8").strip()
            if text:
                frames.append(json.loads(text))
                if stop_after and stop_after(frames[-1]):
                    return "", frames
    return raw.decode("utf-8"), frames


def stream_turn(body: dict, stop_after=None):
    response = request("POST", "/generate-text-stream", body, stream=True)
    first = response.read(1)
    headers = {k.lower(): v for k, v in response.headers.items()}
    _, frames = read_frames(response, stop_after)
    return first, headers, frames, response


def check(name: str, ok: bool, detail: str = "") -> bool:
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{('  — ' + detail) if detail else ''}", flush=True)
    return ok


def text_of(frames) -> str:
    out = ""
    for f in frames:
        if f.get("t") == "cr":
            out = ""
        elif f.get("t") == "c":
            out += f.get("v", "")
    return out


def done_of(frames) -> dict:
    return next((f for f in reversed(frames) if f.get("t") == "done"), {})


def conversation(conversation_id: str) -> dict:
    with request("GET", f"/chat?conversationId={conversation_id}") as response:
        return json.loads(response.read())


def main() -> int:
    if not API_BASE or not TOKEN:
        print("Set API_BASE and TOKEN (see the docstring).", file=sys.stderr)
        return 2

    # 1. A chat turn on a new conversation: the heartbeat, the headers, the frames.
    first, headers, frames, _ = stream_turn(turn_body("Name the capital of Portugal in one word."))
    conv = headers.get("x-conversation-id", "")
    reply_id = headers.get("x-response-message-id", "")
    if conv:
        conversations.append(conv)
    check("stream opens with the heartbeat space", first == b" ", repr(first))
    check("X-* headers", all(headers.get(h) for h in ("x-conversation-id", "x-message-id", "x-response-message-id", "x-ai-vendor")),
          json.dumps({k: v for k, v in headers.items() if k.startswith("x-")}))
    check("no engine-only header leaks", "x-engine-run-id" not in headers)
    kinds = [f.get("t") for f in frames]
    check("frames: run first, done last", bool(kinds) and kinds[0] == "run" and kinds[-1] == "done", " ".join(kinds[:12]))
    check("done ok", done_of(frames).get("status") == "ok", json.dumps(done_of(frames)))
    check("answer text", "lisbon" in text_of(frames).lower(), text_of(frames)[:120])
    check("activity frames", "ac" in kinds)
    seqs = [f["s"] for f in frames if "s" in f and f.get("t") != "run"]
    check("seqs ascend", seqs == sorted(seqs), str(seqs[:10]))

    # 2. The rows: the conversation reads back with both messages, priced.
    time.sleep(3)
    try:
        chat = conversation(conv)
        pairs = chat.get("promptAndResponseList") or []
        check("conversation reads back", bool(pairs), f"{len(pairs)} exchange(s), title={chat.get('title')!r}")
        flat = json.dumps(chat)
        check("reply saved with its id", reply_id in flat)
        check("reply priced", '"costUsd"' in flat, "costUsd present" if '"costUsd"' in flat else "no costUsd")
        check("no pending run left", not chat.get("pendingRunId"), str(chat.get("pendingRunId")))
    except urllib.error.HTTPError as e:
        check("conversation reads back", False, f"HTTP {e.code}")

    # 3. A follow-up sees the thread.
    _, headers2, frames2, _ = stream_turn(turn_body("What city did you just name? One word.", conv))
    check("follow-up stays in the conversation", headers2.get("x-conversation-id") == conv)
    check("follow-up sees the thread", "lisbon" in text_of(frames2).lower(), text_of(frames2)[:120])

    # 4. Regenerate the first answer.
    user_id = headers.get("x-message-id")
    _, _, frames3, _ = stream_turn(turn_body("Name the capital of Portugal in one word.", conv, regenerateMessageId=user_id))
    check("regenerate finishes", done_of(frames3).get("status") == "ok", json.dumps(done_of(frames3)))

    # 5. Cancel mid-reply by the client's generation id.
    body = turn_body("Count slowly from 1 to 300, one number per line.", conv)
    response = request("POST", "/generate-text-stream", body, stream=True)
    response.read(1)
    seen = []
    _, seen = read_frames(response, stop_after=lambda f: f.get("t") == "c")
    with request("POST", f"/generations/cancel?responseMessageId={body['generationId']}", {}) as r:
        cancelled = json.loads(r.read()).get("cancelled")
    _, rest = read_frames(response)
    check("cancel accepted", cancelled is True, str(cancelled))
    check("cancelled turn ends cancelled", done_of(seen + rest).get("status") == "cancelled", json.dumps(done_of(seen + rest)))

    # 6. Reattach after a dropped connection.
    response = request("POST", "/generate-text-stream", turn_body("Say hello in five languages.", conv), stream=True)
    response.read(1)
    _, opened = read_frames(response, stop_after=lambda f: f.get("t") == "run")
    run_id = opened[0].get("v") if opened else ""
    response.close()
    try:
        with request("GET", f"/runs/{run_id}/stream?conversationId={conv}&fromSeq=0", stream=True) as again:
            again.read(1)
            _, frames4 = read_frames(again)
        check("reattach streams to the end", done_of(frames4).get("status") == "ok", f"{len(frames4)} frames")
    except urllib.error.HTTPError as e:
        check("reattach streams to the end", False, f"HTTP {e.code} for run {run_id}")

    # 7. The non-streaming route.
    body = {**turn_body("Reply with the single word: pong", conv), "aiConfig": [{"aiVendor": VENDOR, "model": MODEL}]}
    with request("POST", "/generate-text", body) as r:
        batch = json.loads(r.read())
    first_result = (batch.get("results") or [{}])[0]
    check("generate-text answers", "pong" in (first_result.get("text") or "").lower(), json.dumps(first_result)[:160])

    failures = sum(1 for _, ok, _ in results if not ok)
    print(f"\n{len(results) - failures}/{len(results)} passed")
    if "--keep" not in sys.argv:
        for conversation_id in conversations:
            try:
                request("DELETE", f"/conversation/{conversation_id}").close()
            except urllib.error.HTTPError as e:
                print(f"could not delete conversation {conversation_id}: HTTP {e.code}", file=sys.stderr)
    return failures


if __name__ == "__main__":
    sys.exit(main())
