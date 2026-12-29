"""Voyage AI's Batch API for embeddings (docs.voyageai.com/docs/batch-inference).

A standard model has a request line per input. A contextual one has a line per
document window (core.embed.calls.document_windows), and the line's custom id
says which: `<group>~<first chunk>~<chunks>~<chunks of the document>`. The
results are put back together from those ids alone.
"""
import re
import time
from dataclasses import dataclass, field
from typing import Iterable, Iterator, Mapping, Optional, Sequence

from encoding_library.adapters import voyage
from encoding_library.adapters._hosted import (
    DEFAULT_BACKOFF_SECONDS, DEFAULT_RETRIES, DEFAULT_TIMEOUT_SECONDS, UNREADABLE, document_vectors_of, token_count,
)
from encoding_library.adapters._hosted_batch import (
    DEFAULT_TRANSFER_TIMEOUT_SECONDS, LINE_BAD_RESPONSE, HostedBatch, Line,
)
from encoding_library.core.embed.batching import by_group
from encoding_library.core.embed.calls import document_windows, shares
from encoding_library.core.embed.estimate import TokenEstimate
from encoding_library.core.embed.protocol import (
    GROUP_ID_CHARS, INPUT_DOCUMENT, BatchInput, BatchJob, BatchLimits, BatchResult,
)
from encoding_library.core.net.transport import Transport
from encoding_library.core.registry import ModelSpec

# Voyage takes 100K inputs a batch and its only completion window is 12 hours.
# A job is kept to what one download of its output can hold: a vector a line,
# up to about 50 kB at 2,048 dimensions.
LIMITS = BatchLimits(max_inputs=1000, max_bytes=50 * 1024 * 1024, completion_window_hours=12.0)

EXTRA_ENDPOINT = "endpoint"
# A group is at most GROUP_ID_CHARS (40) characters and a count 7 digits, so a window's id is at most 64.
# A window of a document whose other windows are in neither file.
INCOMPLETE = "incomplete"
_WINDOW_ID = re.compile(r"(.+)~([0-9]{1,7})~([0-9]{1,7})~([0-9]{1,7})", re.DOTALL)


@dataclass(frozen=True)
class Window:
    """Chunks `start` to `start + count` of a document of `total`."""
    group: str
    start: int
    count: int
    total: int

    @property
    def custom_id(self) -> str:
        return f"{self.group}~{self.start}~{self.count}~{self.total}"


def window_of(custom_id: str) -> Optional[Window]:
    match = _WINDOW_ID.fullmatch(custom_id)
    return Window(match[1], int(match[2]), int(match[3]), int(match[4])) if match else None


@dataclass
class _Document:
    seen: dict[int, int] = field(default_factory=dict)
    tokens: Optional[int] = None
    error: Optional[str] = None
    results: list[BatchResult] = field(default_factory=list)

    def complete(self, total: int) -> bool:
        return sum(self.seen.values()) >= total

    def take(self, window: Window, line: Line) -> None:
        if window.start in self.seen:
            return
        self.seen[window.start] = window.count
        tokens = token_count(line.body)
        if tokens is not None:
            self.tokens = (self.tokens or 0) + tokens
        error = line.error
        if error is None:
            try:
                vectors = document_vectors_of(line.body, [window.count])
            except UNREADABLE:
                error = LINE_BAD_RESPONSE
        if error is not None:
            self.error = error
            return
        self.results += [BatchResult(window.group, vector, None, count, window.start + n)
                         for n, (vector, count) in enumerate(zip(vectors, shares(tokens, [1] * window.count)))]

    def answer(self, group: str) -> Iterable[BatchResult]:
        return self.results if self.error is None else [BatchResult(group, error=self.error, tokens=self.tokens)]


def document_results(lines: Iterable[Line]) -> Iterator[BatchResult]:
    """The results of a contextual job, a document at a time: all of its
    chunks, by group and place, or one error for the whole of it. A document
    is answered when its last window is read, so one that lost a window never
    gives the vectors of the others."""
    open_documents: dict[str, _Document] = {}
    for line in lines:
        window = window_of(line.custom_id)
        if window is None:
            yield _single(line)
            continue
        document = open_documents.setdefault(window.group, _Document())
        document.take(window, line)
        if document.complete(window.total):
            del open_documents[window.group]
            yield from document.answer(window.group)
    for group, document in open_documents.items():
        document.error = document.error or INCOMPLETE
        yield from document.answer(group)


def _single(line: Line) -> BatchResult:
    """An input without a group, a document of its own under its own custom id."""
    document = _Document()
    document.take(Window(line.custom_id, 0, 1, 1), line)
    result, = document.answer(line.custom_id)
    return BatchResult(result.custom_id, result.vector, result.error, result.tokens)


class VoyageBatch(HostedBatch):
    """`tokens` counts a contextual document's chunks, by the counter the
    host's VoyageVendor has: both cut a document alike. A window Voyage refuses
    is its document's error here; a sync call cuts it smaller."""

    name = voyage.NAME
    contextual = True

    def __init__(self, transport: Transport, *, limits: BatchLimits = LIMITS, clock=time.time,
                 retries: int = DEFAULT_RETRIES, backoff: float = DEFAULT_BACKOFF_SECONDS,
                 timeout: float = DEFAULT_TIMEOUT_SECONDS, transfer_timeout: float = DEFAULT_TRANSFER_TIMEOUT_SECONDS,
                 tokens: Optional[voyage.Counter] = None):
        super().__init__(transport, limits=limits, clock=clock, retries=retries, backoff=backoff, timeout=timeout,
                         transfer_timeout=transfer_timeout)
        self._tokens = tokens or TokenEstimate()

    def _line(self, item: BatchInput, spec: ModelSpec) -> dict:
        return {"custom_id": item.custom_id, "body": {"input": [item.text]}}

    def _batch(self, file_id: str, spec: ModelSpec) -> dict:
        return {"endpoint": voyage.CONTEXTUAL_PATH if spec.contextual else self.endpoint,
                "completion_window": self._window, "input_file_id": file_id,
                "request_params": {"model": spec.name, "input_type": INPUT_DOCUMENT}}

    def _facts(self, spec: ModelSpec) -> Mapping[str, str]:
        return {EXTRA_ENDPOINT: voyage.CONTEXTUAL_PATH} if spec.contextual else {}

    def _lines(self, inputs: Sequence[BatchInput], spec: ModelSpec) -> Iterable[dict]:
        if not spec.contextual:
            return super()._lines(inputs, spec)
        return self._document_lines(by_group(inputs), spec)

    def _document_lines(self, documents: Sequence[Sequence[BatchInput]], spec: ModelSpec) -> Iterator[dict]:
        limits = voyage.contextual_limits(spec)
        for document in documents:
            first = document[0]
            if first.group is None:
                if window_of(first.custom_id) is not None:
                    raise ValueError("a custom id that reads as a document's window")
                yield {"custom_id": first.custom_id, "body": {"inputs": [[first.text]]}}
                continue
            if not 0 < len(first.group) <= GROUP_ID_CHARS:
                raise ValueError(f"a group is a string of at most {GROUP_ID_CHARS} characters")
            start = 0
            for texts in document_windows([item.text for item in document], limits, tokens=self._tokens):
                window = Window(first.group, start, len(texts), len(document))
                yield {"custom_id": window.custom_id, "body": {"inputs": [texts]}}
                start += len(texts)

    def _read(self, job: BatchJob, lines: Iterable[Line]) -> Iterator[BatchResult]:
        if job.extra.get(EXTRA_ENDPOINT) == voyage.CONTEXTUAL_PATH:
            return document_results(lines)
        return super()._read(job, lines)
