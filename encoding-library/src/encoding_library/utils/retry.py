"""Retry with exponential backoff for third-party API calls.

Every outbound call to a third-party service (Zilliz/Milvus, Voyage/OpenAI
embeddings, Tavily, ...) goes through this module — see the "Observability"
section of genai-proxy-server/development.md. LLM chat calls are the one
exception: they retry inside the vendor SDKs (``max_retries`` in
llm_factory), because re-issuing a generation from our layer can double-bill
when the original request actually succeeded.

Backoff: delay = min(max_delay, base_delay * backoff_rate**attempt), with
equal jitter (uniform in [delay/2, delay]) so synchronized callers fan out.

Each retry emits ``retry_attempt_total{operation}`` and exhaustion emits
``retry_exhausted_total{operation}`` (see encoding_library.observability),
so "we only succeeded on the 3rd try" is visible on dashboards before it
becomes an outage.

The log lines name the operation, the exception's class and a code, never its
message: a vendor's text can quote the key, and a store's the text it refused.

Usage:

    @retry("tavily", retry_if=is_transient_http_error)
    async def call_tavily(...): ...

    result = retry_call(client.insert, ..., operation="milvus")

    client = RetryingProxy(MilvusClient(...), operation="milvus")
"""
from __future__ import annotations

import asyncio
import functools
import inspect
import logging
import random
import re
import time
from typing import Any, Callable, Optional, Tuple, Type

from encoding_library.observability import count

logger = logging.getLogger(__name__)

DEFAULT_MAX_ATTEMPTS = 3
DEFAULT_BASE_DELAY = 0.5
DEFAULT_BACKOFF_RATE = 2.0
DEFAULT_MAX_DELAY = 8.0


def is_transient_http_error(exc: BaseException) -> bool:
    """retry_if predicate for HTTP client errors (httpx and requests alike).

    Retries connection/timeout errors (no response attached) and 429/5xx
    responses; never retries other 4xx — a 401/404 won't heal with backoff.
    """
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    if status is None:
        return True
    return status == 429 or status >= 500


# Vendor answers a retry can't fix: a refused key or exhausted credits.
_NON_RETRIABLE_VENDOR_MARKERS = (
    "invalid api key", "invalid_api_key", "incorrect api key", "invalid x-api-key", "api key not valid",
    "authentication", "unauthorized", "unauthenticated", "permission denied", "permission_denied",
    "insufficient_quota", "exceeded_current_quota",
)


def _status_of(exc: BaseException) -> Optional[int]:
    """The HTTP status a vendor SDK's exception carries, on itself or its response."""
    for holder in (exc, getattr(exc, "response", None)):
        for attr in ("status_code", "http_status"):
            value = getattr(holder, attr, None)
            if isinstance(value, int):
                return value
    return None


def is_retriable_vendor_error(exc: BaseException) -> bool:
    """retry_if predicate for embedding vendors' SDK calls (Voyage, OpenAI).

    Never retries a refused key (401/403, an invalid key) or exhausted
    credits (insufficient_quota): neither heals with backoff (UA-513).
    Other 4xx aren't retried either; rate limits, 5xx and transport errors
    are, as before.
    """
    status = _status_of(exc)
    if status in (401, 403):
        return False
    text = f"{type(exc).__name__}: {exc}".lower()
    if any(marker in text for marker in _NON_RETRIABLE_VENDOR_MARKERS):
        return False
    return status is None or status == 429 or status >= 500


def _delay_for(attempt: int, base_delay: float, backoff_rate: float, max_delay: float) -> float:
    delay = min(max_delay, base_delay * (backoff_rate ** attempt))
    return random.uniform(delay / 2, delay)


def _should_retry(exc: BaseException,
                  retry_on: Tuple[Type[BaseException], ...],
                  retry_if: Optional[Callable[[BaseException], bool]]) -> bool:
    if not isinstance(exc, retry_on):
        return False
    if retry_if is not None:
        try:
            return bool(retry_if(exc))
        except Exception:
            return True
    return True


# A stable word a client library or a vendor gives an error, not a sentence.
_CODE_WORD = re.compile(r"[a-z]{2,24}(?:_[a-z0-9]{1,24}){0,4}")


def _code_of(exc: BaseException) -> str:
    """What may be logged of an error beside its class: the HTTP status, or
    the error's own `code` when that is a number or a stable word."""
    status = _status_of(exc)
    if status is not None:
        return str(status)
    code = getattr(exc, "code", None)
    if isinstance(code, int) and not isinstance(code, bool):
        return str(int(code))
    return code if isinstance(code, str) and _CODE_WORD.fullmatch(code) else "-"


def _on_retry(operation: str, attempt: int, max_attempts: int,
              exc: BaseException, delay: float) -> None:
    count("retry_attempt_total", operation=operation)
    logger.warning(
        "Retry %d/%d for %s in %.2fs after %s code=%s",
        attempt + 1, max_attempts - 1, operation, delay, type(exc).__name__, _code_of(exc),
    )


def _on_exhausted(operation: str, max_attempts: int, exc: BaseException) -> None:
    count("retry_exhausted_total", operation=operation)
    logger.error("All %d attempts failed for %s: %s code=%s", max_attempts, operation, type(exc).__name__, _code_of(exc))


def retry(operation: str,
          max_attempts: int = DEFAULT_MAX_ATTEMPTS,
          base_delay: float = DEFAULT_BASE_DELAY,
          backoff_rate: float = DEFAULT_BACKOFF_RATE,
          max_delay: float = DEFAULT_MAX_DELAY,
          retry_on: Tuple[Type[BaseException], ...] = (Exception,),
          retry_if: Optional[Callable[[BaseException], bool]] = None,
          on_done: Optional[Callable[[bool], None]] = None,
          time_left: Optional[Callable[[], float]] = None):
    """Decorator: retry the wrapped sync or async callable with backoff.

    retry_on: exception types eligible for retry (others re-raise at once).
    retry_if: optional predicate refining retry_on, e.g. "HTTP 5xx/429 only".
    on_done: optional, called exactly once per logical call — on_done(True)
        right before a successful return, on_done(False) right before the
        final raise (covers both "retries exhausted" and "hit a
        non-retryable error immediately"). Never called on interim retry
        attempts (those already have retry_attempt_total). Used to count a
        call whether it ultimately succeeded or failed — a failed-after-
        retries external call still consumed real backend work on each
        attempt, so counting only successes would under-report usage.
    time_left: optional, the seconds left for the call with all its attempts.
        None is begun when the wait before it would use them up.
    """
    def failed(exc: BaseException, attempt: int) -> Optional[float]:
        """The seconds to wait before the next attempt, None after the last one."""
        if not _should_retry(exc, retry_on, retry_if):
            return None
        delay = _delay_for(attempt, base_delay, backoff_rate, max_delay)
        if attempt >= max_attempts - 1 or time_left is not None and time_left() <= delay:
            _on_exhausted(operation, attempt + 1, exc)
            return None
        _on_retry(operation, attempt, max_attempts, exc, delay)
        return delay

    def decorator(fn):
        if inspect.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def async_wrapper(*args, **kwargs):
                for attempt in range(max_attempts):
                    try:
                        result = await fn(*args, **kwargs)
                        if on_done is not None:
                            on_done(True)
                        return result
                    except BaseException as exc:
                        delay = failed(exc, attempt)
                        if delay is None:
                            if on_done is not None:
                                on_done(False)
                            raise
                        await asyncio.sleep(delay)
            return async_wrapper

        @functools.wraps(fn)
        def sync_wrapper(*args, **kwargs):
            for attempt in range(max_attempts):
                try:
                    result = fn(*args, **kwargs)
                    if on_done is not None:
                        on_done(True)
                    return result
                except BaseException as exc:
                    delay = failed(exc, attempt)
                    if delay is None:
                        if on_done is not None:
                            on_done(False)
                        raise
                    time.sleep(delay)
        return sync_wrapper

    return decorator


def retry_call(fn: Callable, *args,
               operation: str = "external_call",
               max_attempts: int = DEFAULT_MAX_ATTEMPTS,
               base_delay: float = DEFAULT_BASE_DELAY,
               backoff_rate: float = DEFAULT_BACKOFF_RATE,
               max_delay: float = DEFAULT_MAX_DELAY,
               retry_on: Tuple[Type[BaseException], ...] = (Exception,),
               retry_if: Optional[Callable[[BaseException], bool]] = None,
               time_left: Optional[Callable[[], float]] = None,
               **kwargs) -> Any:
    """Imperative form: call ``fn(*args, **kwargs)`` with retry/backoff."""
    wrapped = retry(operation, max_attempts=max_attempts, base_delay=base_delay,
                    backoff_rate=backoff_rate, max_delay=max_delay,
                    retry_on=retry_on, retry_if=retry_if, time_left=time_left)(fn)
    return wrapped(*args, **kwargs)


class RetryingProxy:
    """Wraps a client object so every public method call retries with backoff.

    Used for MilvusClient: all Zilliz traffic (search/insert/delete/...) gets
    the same retry policy without touching each call site. Non-callable
    attributes pass through untouched.

    A `timeout` given to a call is the time it has with all its attempts:
    each gets what the ones before it left. (An async client's attempts get
    it each.)

    Note on idempotency: retries fire only when the call RAISED. For Milvus
    insert, chunk ids are deterministic per source item, so a retry of a
    partially applied insert rewrites the same primary keys rather than
    growing the collection unboundedly.
    """

    def __init__(
        self,
        target: Any,
        operation: str = "external_call",
        on_complete: Optional[Callable[[str, bool], None]] = None,
        **retry_kwargs,
    ):
        object.__setattr__(self, "_target", target)
        object.__setattr__(self, "_operation", operation)
        object.__setattr__(self, "_on_complete", on_complete)
        object.__setattr__(self, "_retry_kwargs", retry_kwargs)

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._target, name)
        if name.startswith("_") or not callable(attr):
            return attr
        on_complete = self._on_complete
        on_done = (lambda success: on_complete(name, success)) if on_complete is not None else None
        repeated = functools.partial(retry, f"{self._operation}.{name}", on_done=on_done, **self._retry_kwargs)
        if inspect.iscoroutinefunction(attr):
            return repeated()(attr)

        @functools.wraps(attr)
        def call(*args, **kwargs):
            seconds = kwargs.pop("timeout", None)
            if seconds is None:
                return repeated()(attr)(*args, **kwargs)
            end = time.monotonic() + seconds
            return repeated(time_left=lambda: end - time.monotonic())(
                lambda: attr(*args, **kwargs, timeout=end - time.monotonic()))()

        return call

    def __repr__(self) -> str:
        return f"RetryingProxy({self._target!r})"
