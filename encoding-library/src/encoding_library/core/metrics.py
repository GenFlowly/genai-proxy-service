"""The library's one metric set: the same names from every host.

Adapters and the pipeline call count() and observe(); the host picks where
they go (set_sink). Labels are a fixed allowlist of bounded, non-identifying
values: never a customer id, an item key, a query or any text.
"""
import logging
import time
from contextlib import contextmanager
from typing import Optional, Protocol

logger = logging.getLogger(__name__)

ALLOWED_LABELS = frozenset({
    "host", "vendor", "model", "kind", "adapter", "store", "state", "mode", "policy", "leg", "code", "operation",
})

EMBED_REQUESTS = "rag_embed_requests_total"
EMBED_TOKENS = "rag_embed_tokens_total"
EMBED_LATENCY = "rag_embed_latency_seconds"
BATCH_JOBS = "rag_batch_jobs_total"
BATCH_JOB_AGE = "rag_batch_job_age_seconds"
PENDING_ITEMS = "rag_pending_items"
ITEMS_RELEASED = "rag_items_released_total"
ITEMS_PARKED = "rag_items_parked_total"
EMBED_NOT_ALLOWED = "rag_embed_not_allowed_total"
CHUNKS_WRITTEN = "rag_chunks_written_total"
CHUNKS_DELETED = "rag_chunks_deleted_total"
TEXT_INDEX_LAG = "rag_text_index_lag_seconds"
VECTOR_INDEX_LAG = "rag_vector_index_lag_seconds"
SEARCH_REQUESTS = "rag_search_requests_total"
SEARCH_LATENCY = "rag_search_latency_seconds"
LEG_HITS = "rag_leg_hits"
FUSED_RESULTS = "rag_fused_results"
SEARCH_MODELS_SKIPPED = "rag_search_models_skipped_total"
VECTOR_FLOOR_DROPPED = "rag_vector_floor_dropped_total"
MIN_TERMS_DROPPED = "rag_min_terms_dropped_total"
RECALL_SCORE = "rag_recall_score"
ADAPTER_ERRORS = "rag_adapter_errors_total"
ADAPTER_CALLS = "rag_adapter_calls_total"
COLLECTION_PARAM_MISMATCH = "rag_collection_param_mismatch_total"

NAMES = frozenset(v for k, v in list(globals().items()) if k.isupper() and isinstance(v, str) and v.startswith("rag_"))


class UnknownLabel(ValueError):
    pass


class MetricsSink(Protocol):
    def count(self, name: str, value: float, labels: dict) -> None: ...

    def observe(self, name: str, value: float, labels: dict) -> None: ...


class NullSink:
    def count(self, name, value, labels):
        pass

    def observe(self, name, value, labels):
        pass


class MemorySink:
    """Keeps what was emitted: for tests and for the Mac's diagnostics export (counts only)."""

    def __init__(self):
        self.counts: dict[tuple, float] = {}
        self.observations: dict[tuple, list[float]] = {}

    @staticmethod
    def _key(name: str, labels: dict) -> tuple:
        return (name, tuple(sorted(labels.items())))

    def count(self, name, value, labels):
        key = self._key(name, labels)
        self.counts[key] = self.counts.get(key, 0.0) + value

    def observe(self, name, value, labels):
        self.observations.setdefault(self._key(name, labels), []).append(value)

    def total(self, name: str, **labels) -> float:
        return sum(v for (n, ls), v in self.counts.items()
                   if n == name and all(dict(ls).get(k) == str(val) for k, val in labels.items()))

    def names(self) -> set[str]:
        return {n for n, _ in self.counts} | {n for n, _ in self.observations}


class ObservabilitySink:
    """encoding_library.observability (JSON log lines in a Lambda, Prometheus in a service)."""

    def count(self, name, value, labels):
        from encoding_library.observability import count as emit

        emit(name, value, **labels)

    def observe(self, name, value, labels):
        from encoding_library.observability import observe as emit

        emit(name, value, **labels)


_sink: MetricsSink = NullSink()
_host: Optional[str] = None
_strict = False


def set_sink(sink: MetricsSink, *, host: Optional[str] = None, strict: bool = False) -> None:
    """Where metrics go from now on. `host` labels every sample (lambda, engine,
    mac). `strict` raises on a label outside the allowlist instead of dropping
    it (the tests run strict)."""
    global _sink, _host, _strict
    _sink, _host, _strict = sink, host, strict


def _labels(labels: dict) -> dict:
    out = {}
    for key, value in labels.items():
        if key not in ALLOWED_LABELS:
            if _strict:
                raise UnknownLabel(key)
            continue
        if value is not None:
            out[key] = str(value)
    if _host is not None:
        out["host"] = _host
    return out


def count(name: str, value: float = 1, **labels) -> None:
    try:
        _sink.count(name, value, _labels(labels))
    except UnknownLabel:
        raise
    except Exception:
        logger.debug("A metric could not be emitted", exc_info=True)


def observe(name: str, value: float, **labels) -> None:
    try:
        _sink.observe(name, value, _labels(labels))
    except UnknownLabel:
        raise
    except Exception:
        logger.debug("A metric could not be emitted", exc_info=True)


@contextmanager
def timed(name: str, **labels):
    """Observes the block's duration in seconds under `name`."""
    start = time.monotonic()
    try:
        yield
    finally:
        observe(name, time.monotonic() - start, **labels)


@contextmanager
def adapter_call(adapter: str, operation: str):
    """Counts an adapter method's call, and its failure by exception class."""
    try:
        yield
    except Exception as e:
        count(ADAPTER_ERRORS, adapter=adapter, operation=operation, code=type(e).__name__)
        raise
    else:
        count(ADAPTER_CALLS, adapter=adapter, operation=operation)
