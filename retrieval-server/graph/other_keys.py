"""
The part of a run's tokens that ran on platform keys this process's pool
picked, reported so the proxy can leave it out of the turn's own key.

The proxy adds a turn on platform key K to K's usage. A call whose
credentials the retrieval server resolves itself on a key its own pool
picked (graph.credentials.PooledCredentials: a helper or a step on another
vendor) is added to that key's usage here (llm_node._record_pooled_call).
So that every token lands on exactly one key, the run's usage carries those
calls as `other_keys`, shaped like `by_model` ("provider/model" -> token
buckets), and the proxy subtracts them from K's share. A proxy that predates
the field ignores it.

get_llm marks a chat model built on such credentials in its LangChain
metadata (mark); OtherKeyUsage, a callback handler a run puts in its config,
adds up the usage of every marked call that finished. Nothing secret is in
either: the marker is "provider/model".
"""
import threading
from typing import Any, Optional

from langchain_core.callbacks import BaseCallbackHandler

from graph.token_usage import BUCKETS, usage_of

OTHER_KEYS = "other_keys"
_MARKER = "pooled_platform_key"


def mark(llm: Any, credentials: Any, provider: str, model: Optional[str]) -> Any:
    """Marks `llm` as running on a key this process's pool picked when
    `credentials` say so (a `platform_key_id`); returns it."""
    if getattr(credentials, "platform_key_id", None) and model:
        llm.metadata = {**(getattr(llm, "metadata", None) or {}), _MARKER: f"{provider}/{model}"}
    return llm


class OtherKeyUsage(BaseCallbackHandler):
    """Adds up, per "provider/model", the token buckets of every finished
    chat model call that mark() marked, across the whole run (nested graphs,
    helpers, durable steps alike: the run's callbacks reach them all)."""

    # Called on the caller's thread or event loop, never a thread pool: the
    # work is a dict update under a lock.
    run_inline = True

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._running: dict = {}
        self._parts: dict = {}

    def on_chat_model_start(self, serialized, messages, *, run_id, metadata=None, **kwargs) -> None:
        part = (metadata or {}).get(_MARKER)
        if part:
            with self._lock:
                self._running[run_id] = part

    def on_llm_end(self, response, *, run_id, **kwargs) -> None:
        with self._lock:
            part = self._running.pop(run_id, None)
        if part is None:
            return
        try:
            message = response.generations[0][0].message
        except (AttributeError, IndexError, TypeError):
            return
        usage = usage_of(message)
        with self._lock:
            into = self._parts.setdefault(part, {})
            for bucket in BUCKETS:
                into[bucket] = into.get(bucket, 0) + usage.get(bucket, 0)

    def on_llm_error(self, error, *, run_id, **kwargs) -> None:
        with self._lock:
            self._running.pop(run_id, None)

    def parts(self) -> dict:
        """"provider/model" -> token buckets of the marked calls so far."""
        with self._lock:
            return {part: dict(buckets) for part, buckets in self._parts.items()}

    def add_to(self, usage: dict) -> dict:
        """`usage` with `other_keys` when any marked call finished."""
        parts = self.parts()
        return {**(usage or {}), OTHER_KEYS: parts} if parts else (usage or {})
