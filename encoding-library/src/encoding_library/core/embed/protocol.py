"""How the library embeds: one protocol per vendor, a sync call and, where the
vendor has one, a batch endpoint. The pipeline and the search see only this.

A vendor never looks a key up. The host resolves it and passes it per call;
on the Mac it is None and the host's gateway adds it on the way out.

A call may have a time limit around it. An adapter whose calls leave the
process keeps to it: core.net.time_limit.
"""
from dataclasses import dataclass, field
from enum import Enum
from typing import Iterator, Mapping, Optional, Protocol, Sequence

from encoding_library.core.registry import ModelSpec

INPUT_DOCUMENT = "document"
INPUT_QUERY = "query"
GROUP_ID_CHARS = 40


class EmbeddingError(Exception):
    """A vendor call that failed. `code` is a short, stable word for metrics:

    key_missing, key_rejected   the partition's key: absent, refused by the vendor
    quota_exhausted             the key's account has no credit left
    rate_limited, unavailable   later may work (`retriable`)
    bad_request, not_found      the vendor refused the request, or knows no such thing
    unsupported_model           this adapter does not embed the model
    input_too_large             an input, or a document, that no batch job can hold
    batch_too_large             a batch job over the adapter's limits
    bad_response                an answer without the expected shape
    response_too_large          an answer over the transport's size cap
    redirected                  a 3xx: no transport follows one
    unsafe_request              refused by the transport before it left the process
    out_of_time                 the host's deadline came (core.net.time_limit), whatever the vendor
    """

    def __init__(self, code: str, message: str = "", *, retriable: bool = False):
        super().__init__(message or code)
        self.code = code
        self.retriable = retriable
        # Of a submit: the vendor may hold something of the job all the same.
        self.unsure = False
        # Of an embed: what its requests before this one brought. See Vendor.embed.
        self.answered: Optional["EmbedResult"] = None


class EmbedderUnavailable(EmbeddingError):
    """The model can't embed right now (no key, no network, model files absent):
    search answers by words and the pipeline leaves the item pending."""

    def __init__(self, message: str = ""):
        super().__init__("unavailable", message, retriable=True)


@dataclass(frozen=True)
class EmbedResult:
    vectors: Sequence[Sequence[float]] = field(repr=False)
    tokens: Optional[int] = None
    calls: int = 1


@dataclass(frozen=True)
class Limits:
    max_inputs: int
    max_tokens_per_call: Optional[int] = None


@dataclass(frozen=True)
class BatchInput:
    """One chunk to embed. Inputs with the same `group` are the chunks of one
    document, consecutive and in order; a job holds all of a group or none of
    it. `group` is opaque, at most GROUP_ID_CHARS characters."""
    custom_id: str
    text: str = field(repr=False)
    group: Optional[str] = None


@dataclass(frozen=True)
class BatchLimits:
    max_inputs: int
    max_bytes: int
    completion_window_hours: float
    # When the vendor itself deletes what it holds of a job.
    retention_days: float = 30.0


class BatchState(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    EXPIRED = "expired"

    @property
    def terminal(self) -> bool:
        return self in (BatchState.COMPLETED, BatchState.FAILED, BatchState.EXPIRED)


# In BatchJob.extra: the mark of the key a job is sent with (core.pipeline.ids.key_mark), "" when it is sent without one.
EXTRA_ACCOUNT = "account"


@dataclass(frozen=True)
class BatchJob:
    """What the pipeline stores about a job. `job_id` is the pipeline's own and
    is never shown to a vendor. `extra` holds what the adapter needs to find
    the job and its files again (ids only, never content). It is empty until
    something may have been sent, and holds EXTRA_ACCOUNT only while nothing is
    known of the vendor's answer: the adapter then looks for the job by the
    name it gave it."""
    vendor: str
    job_id: str
    model: str
    submitted_at: float
    input_count: int
    extra: Mapping[str, str] = field(default_factory=dict)

    @property
    def answered(self) -> bool:
        """The vendor has told what it calls the job."""
        return any(name != EXTRA_ACCOUNT for name in self.extra)


@dataclass(frozen=True)
class BatchResult:
    """What became of one input. A contextual model answers per document:
    `custom_id` is then the inputs' `group` and `index` the chunk's place in
    it, or None for an error that is the whole document's."""
    custom_id: str
    vector: Optional[Sequence[float]] = field(default=None, repr=False)
    error: Optional[str] = None
    tokens: Optional[int] = None
    index: Optional[int] = None


class BatchEmbedder(Protocol):
    limits: BatchLimits

    def submit(self, inputs: Sequence[BatchInput], *, spec: ModelSpec, key: Optional[str], job_id: str) -> BatchJob:
        """Starts a job over `inputs` (within `limits`; the pipeline splits),
        named so that `discard` finds it when this call's answer is lost. The
        job has `job_id` and an `extra` that is not empty.

        An EmbeddingError with `unsure` set, and any other exception, says that
        the vendor may hold something of the job. Without it nothing is left there."""

    def status(self, job: BatchJob, *, key: Optional[str]) -> BatchState:
        """EmbeddingError("not_found") when this key's account does not have
        the job. One whose submit had no answer is looked for by its name."""

    def results(self, job: BatchJob, *, key: Optional[str]) -> Iterator[BatchResult]:
        """A completed job's results, one per input, in any order (a document
        that failed as a whole may answer with one error for all its inputs)."""

    def cancel(self, job: BatchJob, *, key: Optional[str]) -> None: ...

    def discard(self, job: BatchJob, *, key: Optional[str]) -> bool:
        """Deletes what the vendor still holds of a job nobody waits for (the
        texts sent, the vectors made); one still running is cancelled. Whether
        nothing of it is left there, as far as the vendor tells: False for a
        refusal, for a job this key's account does not have and for one that
        may still write a file. Never an error. It is called again until it is True."""


class Vendor(Protocol):
    name: str
    batch: Optional[BatchEmbedder]

    def embed(self, texts: Sequence[str], *, spec: ModelSpec, key: Optional[str],
              input_type: str = INPUT_DOCUMENT, groups: Optional[Sequence[int]] = None) -> EmbedResult:
        """L2-normalized vectors in the order of `texts`. Splits into calls
        within `limits(spec)` itself; applies the spec's prefixes.

        `groups`: the lengths of the consecutive runs of `texts` that are one
        document's chunks each, in order; they add up to len(texts). A
        contextual model (ModelSpec.contextual) embeds a run together, split
        only where a document is longer than one call takes, and never puts two
        documents in one context; without `groups` every text is a document of
        its own. Any other model ignores it.

        A call that fails after the vendor has answered some of its requests
        says so in the exception's `answered`: the vectors of the first texts,
        in order, and the tokens and the number of the requests answered, one
        whose answer could not be read among them."""

    def limits(self, spec: ModelSpec) -> Limits: ...

    def available(self, spec: ModelSpec, key: Optional[str]) -> bool:
        """Whether an embed call can be attempted now without a network round
        trip to find out (a local model's files are loaded; a hosted model has
        a key or a gateway)."""
