"""Run events as the proxy's NDJSON frames (StreamChunkNdjson.kt), so the web
app reads a Mac turn exactly as it reads a cloud one:

  c content  cr content reset  sr stop reason  ac activity  tc tool calls
  ws web sources  ga generated files  ai awaiting input  err error
  run run opened (v = run id, s = from seq, ms = turn clock)  done terminal
  "s": the run_events seq of the event a frame came from.

A stand-in for the frame protocol UA-584 moves into the engine; the mapping
mirrors parseRetrievalEvent and RunsClient.streamRun.
"""
import json
from typing import Optional

ACTIVITY_STEP_DETAIL = "step.detail"


def _dump(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def frame(kind: str, seq: Optional[int] = None, **fields) -> str:
    body = {"t": kind, **{k: v for k, v in fields.items() if v is not None}}
    if seq is not None:
        body["s"] = seq
    return _dump(body) + "\n"


def run_frame(run_id: str, from_seq: int, clock_ms: Optional[int]) -> str:
    return frame("run", from_seq, v=run_id, ms=clock_ms)


def done_frame(status: str, seq: Optional[int], error: Optional[dict] = None) -> str:
    fields = {}
    if error:
        fields = {"m": error.get("v"), "c": error.get("c"), "p": error.get("p"), "d": error.get("d")}
    return frame("done", seq, status=status, **fields)


def error_fields(event: dict) -> Optional[dict]:
    message = event.get("error")
    if not isinstance(message, str) or not message.strip():
        return None
    params = event.get("params") if isinstance(event.get("params"), dict) else None
    return {
        "v": message,
        "c": event.get("code") if isinstance(event.get("code"), str) else None,
        "p": {k: str(v) for k, v in params.items()} if params else None,
        "d": event.get("detail") if isinstance(event.get("detail"), str) else None,
    }


def event_frame(event: dict, seq: Optional[int]) -> Optional[str]:
    """One non-terminal run event as its frame, or None when it has none."""
    if "content" in event:
        text = event.get("content")
        return frame("c", seq, v=text) if isinstance(text, str) and text else None
    if "content_reset" in event or "run_restarted" in event:
        return frame("cr", seq)
    if "stop_reason" in event:
        reason = event.get("stop_reason")
        return frame("sr", seq, v=reason) if isinstance(reason, str) and reason.strip() else None
    if "activity" in event:
        activity = event.get("activity")
        if not isinstance(activity, dict) or activity.get("type") == ACTIVITY_STEP_DETAIL:
            return None
        return frame("ac", seq, v=activity)
    for key, kind in (("web_sources", "ws"), ("generated_artifacts", "ga"), ("tool_calls", "tc"),
                      ("awaiting_input", "ai")):
        if key in event:
            value = event.get(key)
            return frame(kind, seq, v=value) if value is not None else None
    if "error" in event:
        fields = error_fields(event)
        return frame("err", seq, **fields) if fields else None
    return None


class Relay:
    """Turns one run's events into frames, across reconnects of one stream."""

    def __init__(self, from_seq: int = 0):
        self.seq: Optional[int] = None
        self.from_seq = from_seq
        self.restarted = False
        self.streamed = False
        self.text = ""
        self.terminal: Optional[dict] = None
        self.usage: Optional[dict] = None
        self.activity: list[dict] = []
        self.awaiting: Optional[dict] = None

    def feed(self, seq: int, event: dict) -> list[str]:
        self.seq = seq
        if "usage" in event and "status" not in event:
            self.usage = event.get("usage")
            return []
        if "run_restarted" in event:
            self.restarted, self.streamed, self.text = True, False, ""
        if "status" in event and "run_id" in event:
            return self._terminal(seq, event)
        if "content" in event and isinstance(event.get("content"), str):
            self.streamed = True
            self.text += event["content"]
        if "content_reset" in event:
            self.streamed, self.text = False, ""
        if "awaiting_input" in event:
            self.awaiting = event.get("awaiting_input")
        elif any(k in event for k in ("content", "activity")):
            self.awaiting = None
        if isinstance(event.get("activity"), dict):
            self.activity.append(event["activity"])
        out = event_frame(event, seq)
        return [out] if out else []

    def _terminal(self, seq: int, event: dict) -> list[str]:
        self.terminal = event
        if event.get("usage"):
            self.usage = event["usage"]
        frames = []
        answer = event.get("generated_response")
        completed = event.get("status") == "completed"
        if (self.restarted or (self.from_seq == 0 and completed)) and not self.streamed \
                and isinstance(answer, str) and answer:
            self.text = answer
            frames.append(frame("c", seq, v=answer))
        if event.get("generated_artifacts"):
            frames.append(frame("ga", seq, v=event["generated_artifacts"]))
        fields = error_fields(event)
        if fields:
            frames.append(frame("err", seq, **fields))
        return frames

    def done(self, status: Optional[str] = None) -> str:
        if status is None:
            error = error_fields(self.terminal or {})
            status = "error" if error else "ok"
            return done_frame(status, self.seq, error)
        return done_frame(status, self.seq)
