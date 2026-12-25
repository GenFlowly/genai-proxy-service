"""The NDJSON frames a turn stream carries (the proxy's StreamChunkNdjson.kt).

  c  content token        ac activity event      tc tool calls
  ws web sources          ga generated files     ai awaiting input
  err error: v English text, c code, p params, d the vendor's own words
  cr content reset        sr stop reason
  run durable run opened: v run id, s from seq, ms turn clock
  done terminal frame: status ok | error | cancelled, and the error's fields

Every frame after a run's first position carries "s", the run_events seq of
the event it came from. A keep-alive is a bare space. The stream itself opens
with one space before any frame (the heartbeat clients wait for).

A chunk is a dict {"kind": ..., ...} with the kinds of the fixtures
(frames.json): content, content_reset, run_restarted, stop_reason, activity,
activity_detail, tool_calls, web_sources, generated_artifacts, awaiting_input,
error, usage, run_started, position, keep_alive. `json` fields hold JSON text,
embedded as it is.
"""
import json
from typing import Optional

HEARTBEAT = " "
ACTIVITY_STEP_DETAIL = "step.detail"

_EMBEDDED = {"activity": "ac", "tool_calls": "tc", "web_sources": "ws",
             "generated_artifacts": "ga", "awaiting_input": "ai"}


def _text(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _seq(seq: Optional[int]) -> str:
    return f',"s":{seq}' if seq is not None else ""


def _codes(error: dict) -> str:
    out = ""
    if error.get("code"):
        out += f',"c":{_text(error["code"])}'
    if error.get("params"):
        out += f',"p":{_text({k: str(v) for k, v in error["params"].items()})}'
    if error.get("detail"):
        out += f',"d":{_text(error["detail"])}'
    return out


def frame_of(chunk: dict, seq: Optional[int] = None) -> Optional[str]:
    """The frame of one chunk, or None for a chunk with no frame."""
    kind = chunk.get("kind")
    if kind == "content":
        return f'{{"t":"c","v":{_text(chunk["text"])}{_seq(seq)}}}\n'
    if kind in ("content_reset", "run_restarted"):
        return f'{{"t":"cr"{_seq(seq)}}}\n'
    if kind == "stop_reason":
        return f'{{"t":"sr","v":{_text(chunk["reason"])}{_seq(seq)}}}\n'
    if kind in _EMBEDDED:
        return f'{{"t":"{_EMBEDDED[kind]}","v":{chunk["json"]}{_seq(seq)}}}\n'
    if kind == "error":
        return f'{{"t":"err","v":{_text(chunk["message"])}{_codes(chunk)}{_seq(seq)}}}\n'
    if kind == "run_started":
        elapsed = chunk.get("elapsed_ms")
        ms = f',"ms":{elapsed}' if elapsed is not None else ""
        return f'{{"t":"run","v":{_text(chunk["run_id"])},"s":{chunk["from_seq"]}{ms}}}\n'
    if kind == "keep_alive":
        return " "
    return None


def done_frame(status: str, error: Optional[dict] = None, seq: Optional[int] = None) -> str:
    message = f',"m":{_text(error["message"])}{_codes(error)}' if error else ""
    return f'{{"t":"done","status":{_text(status)}{message}{_seq(seq)}}}\n'


class Framer:
    """Frames one client stream, stamping each frame with the latest position."""

    def __init__(self, seq: Optional[int] = None):
        self.seq = seq

    def frame(self, chunk: dict) -> Optional[str]:
        kind = chunk.get("kind")
        if kind == "position":
            self.seq = chunk["seq"]
        elif kind == "run_started":
            self.seq = chunk["from_seq"]
        return frame_of(chunk, self.seq)

    def done(self, status: str, error: Optional[dict] = None) -> str:
        return done_frame(status, error, self.seq)


def frames(chunks: list[dict], done: Optional[dict] = None) -> list[str]:
    """Every frame one framer writes for `chunks`, closed by `done` when given."""
    framer = Framer()
    out = [f for f in (framer.frame(c) for c in chunks) if f is not None]
    if done is not None:
        out.append(framer.done(done["status"], done.get("error")))
    return out


def error_chunk(event: dict) -> Optional[dict]:
    """A run event's error as an error chunk, or None when it carries none."""
    message = event.get("error")
    if not isinstance(message, str) or not message.strip():
        return None
    params = event.get("params") if isinstance(event.get("params"), dict) else None
    chunk = {"kind": "error", "message": message, "error_type": event.get("error_type")}
    if isinstance(event.get("code"), str):
        chunk["code"] = event["code"]
    if params:
        chunk["params"] = {k: str(v) for k, v in params.items()}
    if isinstance(event.get("detail"), str):
        chunk["detail"] = event["detail"]
    return chunk


def chunks_of_event(event: dict) -> list[dict]:
    """One non-terminal run event (a run_events row) as chunks, as the
    proxy's parseRetrievalEvent reads the same event."""
    if "content" in event:
        text = event.get("content")
        return [{"kind": "content", "text": text}] if isinstance(text, str) and text else []
    if "content_reset" in event:
        return [{"kind": "content_reset"}]
    if "run_restarted" in event:
        return [{"kind": "run_restarted"}]
    if "stop_reason" in event:
        reason = event.get("stop_reason")
        return [{"kind": "stop_reason", "reason": reason}] if isinstance(reason, str) and reason.strip() else []
    if "activity" in event:
        activity = event.get("activity")
        if not isinstance(activity, dict):
            return []
        kind = "activity_detail" if activity.get("type") == ACTIVITY_STEP_DETAIL else "activity"
        return [{"kind": kind, "json": _text(activity)}]
    for key in ("web_sources", "generated_artifacts", "tool_calls", "awaiting_input"):
        if key in event:
            value = event.get(key)
            return [{"kind": key, "json": _text(value)}] if value is not None else []
    if "usage" in event:
        return [{"kind": "usage", "usage": event.get("usage") or {}}]
    error = error_chunk(event)
    return [error] if error else []
