"""Run events as the proxy's NDJSON frames, on the engine's frame protocol
(engine/turn_semantics): the Mac reads a turn exactly as the cloud streams it.
`Relay` keeps the per-stream state the Mac's routes and tests use."""
import json
from typing import Optional

from turn_semantics.frames import Framer
from turn_semantics.turn import Collected


def run_frame(run_id: str, from_seq: int, clock_ms: Optional[int]) -> str:
    return Framer().frame({"kind": "run_started", "run_id": run_id, "from_seq": from_seq, "elapsed_ms": clock_ms})


class Relay:
    """One run's events as frames, across reconnects of one stream."""

    def __init__(self, from_seq: int = 0):
        self.framer = Framer()
        self.from_seq = from_seq
        self.collected = Collected()

    @property
    def seq(self) -> Optional[int]:
        return self.framer.seq

    @seq.setter
    def seq(self, value: Optional[int]) -> None:
        self.framer.seq = value

    @property
    def text(self) -> str:
        return self.collected.text

    @property
    def usage(self) -> Optional[dict]:
        return self.collected.usage

    @property
    def terminal(self) -> Optional[dict]:
        return self.collected.terminal

    @property
    def activity(self) -> list[dict]:
        return [json.loads(a) for a in self.collected.activity]

    def feed(self, seq: int, event: dict) -> list[str]:
        self.framer.frame({"kind": "position", "seq": seq})
        out = []
        for chunk in self.collected.feed(event, from_start=self.from_seq == 0):
            frame = self.framer.frame(chunk)
            if frame:
                out.append(frame)
        return out

    def done(self, status: Optional[str] = None) -> str:
        if status is None:
            error = self.collected.error
            return self.framer.done("error" if error else "ok", error)
        return self.framer.done(status)
