"""What the hosted-vendor adapters share: the key on the way out, a status as
a coded EmbeddingError, retries, and an embeddings answer as unit vectors.

A vendor module names its host, its paths and its request body; nothing here
knows a vendor. No message built here holds a response body, a text or a key.
"""
import math
import re
from dataclasses import dataclass, field
from functools import partial
from typing import Any, Callable, Iterable, Mapping, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.embed.calls import cut_to, split_calls
from encoding_library.core.embed.estimate import TokenEstimate
from encoding_library.core.embed.protocol import (
    INPUT_DOCUMENT, INPUT_QUERY, BatchEmbedder, EmbedderUnavailable, EmbeddingError, EmbedResult, Limits,
)
from encoding_library.core.net.time_limit import LEAST_SECONDS, OutOfTime, seconds_left
from encoding_library.core.net.transport import HttpResponse, Transport
from encoding_library.core.registry import ModelSpec

DEFAULT_RETRIES = 2
DEFAULT_BACKOFF_SECONDS = 0.5
DEFAULT_TIMEOUT_SECONDS = 60.0
# With less time left no request is begun that embeds documents or moves a file: it would be cut for nothing. A
# query is one short text that somebody waits for: LEAST_SECONDS holds for it, or a search given less than this
# would never ask by meaning.
LEAST_SECONDS_LONG = 15.0
EMPTY_INPUT = " "
QUERY_RECUT = "query_recut"

_KEY = re.compile(r"[\x21-\x7e]+")

Refusal = Callable[[HttpResponse], Optional[tuple[str, bool]]]
Counter = Callable[[str], int]


def wire_text(text: str) -> str:
    """A text as it is sent. A vendor refuses an empty input, so a blank text
    goes as one space; an unpaired surrogate has no UTF-8 form and goes as `?`."""
    if not isinstance(text, str):
        raise TypeError("an input is a string")
    if not text.strip():
        return EMPTY_INPUT
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return text.encode("utf-8", "replace").decode("utf-8")
    return text


def unit(values: Any) -> list[float]:
    """The vector at unit length. ValueError for anything but a non-empty list
    of finite numbers that are not all zero."""
    if not isinstance(values, list) or not values:
        raise ValueError("not a vector")
    if not all(type(v) in (float, int) for v in values):
        raise ValueError("not a vector")
    try:
        norm = math.sqrt(math.fsum(v * v for v in values))
    except OverflowError:
        raise ValueError("not a vector") from None
    if not norm or not math.isfinite(norm):
        raise ValueError("not a vector")
    return [v / norm for v in values]


def token_count(body: Any) -> Optional[int]:
    usage = body.get("usage") if isinstance(body, dict) else None
    tokens = usage.get("total_tokens") if isinstance(usage, dict) else None
    return tokens if type(tokens) is int and tokens >= 0 else None


class VendorCalls:
    """One vendor's requests through a Transport. `refusal` lets a vendor name
    an answer that the status alone does not (code, retriable)."""

    def __init__(self, transport: Transport, vendor: str, *, retries: int = DEFAULT_RETRIES,
                 backoff: float = DEFAULT_BACKOFF_SECONDS, refusal: Optional[Refusal] = None,
                 operation: str = "embedding"):
        if retries < 0:
            raise ValueError("retries cannot be negative")
        self._transport = transport
        self._vendor = vendor
        self._retries = int(retries)
        self._backoff = float(backoff)
        self._longest_wait = self._backoff * 2.0 ** max(0, self._retries - 1)
        self._refusal = refusal
        self._operation = operation

    def can_send(self, key: Optional[str]) -> bool:
        return bool(key) or bool(getattr(self._transport, "injects_key", False))

    def _error(self, response: HttpResponse, what: str) -> Optional[EmbeddingError]:
        status = response.status
        if 200 <= status < 300:
            return None
        named = self._refusal(response) if self._refusal is not None else None
        if named is not None:
            code, retriable = named
        elif status in (401, 403):
            code, retriable = "key_rejected", False
        elif status == 429:
            code, retriable = "rate_limited", True
        elif status >= 500:
            code, retriable = "unavailable", True
        elif status < 400:
            code, retriable = "redirected", False
        elif status == 404:
            code, retriable = "not_found", False
        else:
            code, retriable = "bad_request", False
        return EmbeddingError(code, f"{self._vendor} {what}: HTTP {status}", retriable=retriable)

    def call(self, method: str, path: str, *, key: Optional[str], what: str, json: Any = None,
             files: Optional[Mapping[str, tuple]] = None, data: Optional[Mapping[str, str]] = None,
             timeout: float = DEFAULT_TIMEOUT_SECONDS, repeatable: bool = True, least: float = LEAST_SECONDS,
             labels: Optional[Mapping[str, str]] = None) -> HttpResponse:
        """A 2xx answer, or the EmbeddingError its status stands for. A rate
        limit, a 5xx and a network failure are tried again; when the request is
        not `repeatable` (it creates something at the vendor) only a rate limit
        is, the one refusal that says nothing was done. A key that no header
        can carry (a stray line break, a letter outside ASCII) is refused here
        as the vendor would refuse it: no request is made.

        No request goes on past the time limit it is made in
        (core.net.time_limit), and none is begun with less than `least` seconds left."""
        from encoding_library.utils.retry import retry_call

        if not self.can_send(key):
            raise EmbedderUnavailable(f"{self._vendor}: no key")
        if key and not _KEY.fullmatch(key):
            raise EmbeddingError("key_rejected", f"{self._vendor}: a key that no header can carry")
        headers = {"Authorization": f"Bearer {key}"} if key else {}

        def attempt() -> HttpResponse:
            left = seconds_left()
            if left < least:
                raise OutOfTime(self._vendor, cut=False)
            send = partial(self._transport.request, self._vendor, method, path, headers=headers, json=json, files=files,
                           data=data, timeout=min(timeout, left))
            try:
                if labels is None:
                    response = send()
                else:
                    metrics.count(metrics.EMBED_REQUESTS, **labels)
                    with metrics.timed(metrics.EMBED_LATENCY, **labels):
                        response = send()
            except EmbeddingError as e:
                if left <= timeout and e.retriable and seconds_left() < LEAST_SECONDS:
                    raise OutOfTime(self._vendor, cut=True) from None
                raise
            error = self._error(response, what)
            if error is not None:
                raise error
            return response

        def again(error: BaseException) -> bool:
            return bool(getattr(error, "retriable", False)) and seconds_left() > self._longest_wait and (
                repeatable or getattr(error, "code", "") == "rate_limited")

        return retry_call(attempt, operation=self._operation, max_attempts=self._retries + 1,
                          base_delay=self._backoff, retry_on=(EmbeddingError,), retry_if=again)


def _rows(answer: Mapping[str, Any], count: int) -> list[Mapping[str, Any]]:
    """The `count` entries of an answer's `data`, by their `index`."""
    rows = sorted(answer["data"], key=lambda row: row["index"])
    if [row["index"] for row in rows] != list(range(count)):
        raise ValueError("indexes")
    return rows


def vectors_of(answer: Any, count: int) -> list[list[float]]:
    """Unit vectors in input order of {"data": [{"index", "embedding"}]}."""
    return [unit(row["embedding"]) for row in _rows(answer, count)]


def document_vectors_of(answer: Any, sizes: Sequence[int]) -> list[list[float]]:
    """Unit vectors in input order of a contextual answer, a `data` of a
    `data` per document: {"data": [{"index", "data": [{"index", "embedding"}]}]}."""
    return [vector for document, size in zip(_rows(answer, len(sizes)), sizes) for vector in vectors_of(document, size)]


UNREADABLE = (ValueError, KeyError, TypeError, AttributeError)


@dataclass(frozen=True)
class EmbedCall:
    """One request of an embed: where it goes, and how its answer reads."""
    path: str
    body: Mapping[str, Any] = field(repr=False)
    read: Callable[[Any], list[list[float]]]


def model_check(spec: ModelSpec, vendor: str, contextual: bool) -> None:
    """EmbeddingError("unsupported_model") for another vendor's model, and for
    a contextual one at a vendor that has none."""
    if spec.vendor != vendor:
        raise EmbeddingError("unsupported_model", f"{vendor}: not a {vendor} model")
    if spec.contextual and not contextual:
        raise EmbeddingError("unsupported_model", f"{vendor}: contextual models are not embedded here")


def _together(answers: Sequence[EmbedResult]) -> EmbedResult:
    reported = [answer.tokens for answer in answers if answer.tokens is not None]
    return EmbedResult([vector for answer in answers for vector in answer.vectors],
                       sum(reported) if reported else None, sum(answer.calls for answer in answers))


class HostedVendor:
    """core.embed.protocol.Vendor over an embeddings endpoint that takes
    {"model", "input": [...]} and answers as `vectors_of` reads. A subclass
    sets `name`, `path`, the request body and its default limits.

    A query over the model's window is cut to it, counted by `tokens`: a vendor
    refuses a longer one (OpenAI over 8,192 tokens, Voyage's contextual models
    over 32,000), and a search whose query is refused answers by words alone.
    The count is an estimate; a query still refused as a bad request is cut by
    the byte bound and sent again, once. A document is never cut: its chunks
    are sized before they get here, and a vector of half a chunk would pass for
    the chunk's.

    EmbedResult.calls counts the requests the vendor answered; a retried
    request counts once."""

    name: str
    path = "/v1/embeddings"
    contextual = False

    def __init__(self, transport: Transport, *, batch: Optional[BatchEmbedder] = None, max_inputs: int,
                 max_tokens_per_call: Optional[int], retries: int = DEFAULT_RETRIES,
                 backoff: float = DEFAULT_BACKOFF_SECONDS, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                 refusal: Optional[Refusal] = None, tokens: Optional[Counter] = None):
        if max_inputs < 1:
            raise ValueError("max_inputs must be at least 1")
        self.batch = batch
        self._calls = VendorCalls(transport, self.name, retries=retries, backoff=backoff, refusal=refusal)
        self._max_inputs = int(max_inputs)
        self._max_tokens_per_call = max_tokens_per_call
        self._timeout = float(timeout)
        self._tokens = tokens or TokenEstimate()

    def _body(self, texts: Sequence[str], spec: ModelSpec, input_type: str) -> dict:
        raise NotImplementedError

    def _requests(self, texts: list[str], spec: ModelSpec, input_type: str,
                  groups: Optional[Sequence[int]]) -> Iterable[EmbedCall]:
        """The calls that embed `texts`, in their order."""
        for run in split_calls(texts, self.limits(spec)):
            yield EmbedCall(self.path, self._body(run, spec, input_type), partial(vectors_of, count=len(run)))

    def _smaller(self, call: EmbedCall, spec: ModelSpec, input_type: str) -> list[EmbedCall]:
        """What to send, once, in place of a call the vendor refused as a bad
        request; nothing when the refusal stands."""
        if input_type != INPUT_QUERY:
            return []
        texts = [cut_to(text, self._window(spec)) for text in call.body["input"]]
        if texts == list(call.body["input"]):
            return []
        metrics.count(metrics.ADAPTER_ERRORS, adapter=self.name, operation="embed", code=QUERY_RECUT)
        return list(self._requests(texts, spec, input_type, None))

    def _window(self, spec: ModelSpec) -> int:
        """The tokens the model reads of one query."""
        return int(spec.max_tokens)

    def limits(self, spec: ModelSpec) -> Limits:
        """The budget is never under one input's own limit (spec.max_tokens),
        so an input the model accepts always fits a call."""
        budget = self._max_tokens_per_call
        return Limits(self._max_inputs, None if budget is None else max(int(budget), int(spec.max_tokens)))

    def available(self, spec: ModelSpec, key: Optional[str]) -> bool:
        return self._calls.can_send(key)

    def embed(self, texts: Sequence[str], *, spec: ModelSpec, key: Optional[str],
              input_type: str = INPUT_DOCUMENT, groups: Optional[Sequence[int]] = None) -> EmbedResult:
        if input_type not in (INPUT_DOCUMENT, INPUT_QUERY):
            raise ValueError(f"input_type is {INPUT_DOCUMENT} or {INPUT_QUERY}")
        try:
            result = self._embed(list(texts), spec, key, input_type, groups)
        except EmbeddingError as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=self.name, operation="embed", code=e.code)
            raise
        metrics.count(metrics.ADAPTER_CALLS, adapter=self.name, operation="embed")
        return result

    def _embed(self, texts: list[str], spec: ModelSpec, key: Optional[str], input_type: str,
               groups: Optional[Sequence[int]]) -> EmbedResult:
        model_check(spec, self.name, self.contextual)
        prefix = (spec.query_prefix if input_type == INPUT_QUERY else spec.document_prefix) or ""
        sent = [wire_text(prefix + text) for text in texts]
        if input_type == INPUT_QUERY:
            sent = [cut_to(text, self._window(spec), tokens=self._tokens) for text in sent]
        least = LEAST_SECONDS if input_type == INPUT_QUERY else LEAST_SECONDS_LONG
        answers: list[EmbedResult] = []
        try:
            for call in self._requests(sent, spec, input_type, groups):
                try:
                    answers.append(self._send(call, spec, key, least))
                except EmbeddingError as e:
                    smaller = self._smaller(call, spec, input_type) if e.code == "bad_request" else []
                    if not smaller:
                        raise
                    for one in smaller:
                        answers.append(self._send(one, spec, key, least))
        except Exception as e:
            unread = getattr(e, "answered", None)
            if answers or unread is not None:
                e.answered = _together(answers if unread is None else [*answers, unread])
            raise
        return _together(answers)

    def _send(self, call: EmbedCall, spec: ModelSpec, key: Optional[str], least: float) -> EmbedResult:
        labels = {"vendor": self.name, "model": spec.name}
        response = self._calls.call("POST", call.path, key=key, what="embeddings", timeout=self._timeout, json=call.body,
                                    least=least, labels=labels)
        try:
            body = response.json()
        except ValueError:
            body = None
        tokens = token_count(body)
        if tokens is not None:
            metrics.count(metrics.EMBED_TOKENS, tokens, **labels)
        try:
            vectors = call.read(body)
            if any(len(vector) != spec.dims for vector in vectors):
                raise ValueError("dimensions")
        except UNREADABLE:
            error = EmbeddingError("bad_response", f"{self.name} embeddings: an answer without the expected vectors")
            error.answered = EmbedResult((), tokens)
            raise error from None
        return EmbedResult(vectors, tokens)
