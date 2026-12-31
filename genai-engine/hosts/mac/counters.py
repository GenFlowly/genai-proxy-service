"""The search library's metrics (encoding_library.core.metrics, the cloud's
rag_* set) as numbers in memory since the engine started: how often, how many,
how long. `/engine/search/status` answers them and the app's diagnostics export
has them. They never leave the Mac by themselves."""
import threading

from encoding_library.core import metrics

HOST = "mac"
# Labels are bounded values; this holds even if one weren't.
MAX_SERIES = 2_000


class Counters:
    """An observation is kept as its count and its sum, never on its own."""

    def __init__(self):
        self._lock = threading.Lock()
        self._values: dict[tuple, float] = {}

    def _add(self, labels: dict, *samples: tuple[str, float]) -> None:
        of = tuple(sorted(labels.items()))
        with self._lock:
            for name, value in samples:
                if (name, of) in self._values or len(self._values) < MAX_SERIES:
                    self._values[(name, of)] = self._values.get((name, of), 0) + value

    def count(self, name, value, labels):
        self._add(labels, (name, value))

    def observe(self, name, value, labels):
        self._add(labels, (f"{name}_count", 1), (f"{name}_sum", value))

    def read(self) -> list[dict]:
        with self._lock:
            values = sorted(self._values.items())
        return [{"name": name, "labels": dict(labels), "value": round(value, 6)} for (name, labels), value in values]


_counters = Counters()


def install() -> None:
    metrics.set_sink(_counters, host=HOST)


def read() -> list[dict]:
    return _counters.read()
