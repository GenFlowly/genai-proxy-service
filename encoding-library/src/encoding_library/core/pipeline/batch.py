"""An item's vectors, after its save. `embed_pending` makes them with a
synchronous call, `sweep` submits them to the vendor's batch endpoint and
`poll` stores what a job returns and embeds what waited past the cutoff.

Every path keeps these:
- vectors are stored only while the text index holds the version they were
  made from and, when a record store is set, while the item still exists; a
  record store that fails to answer never counts as "gone";
- an item's vectors are written whole, every chunk of it or none, and its
  chunks are embedded as one document. Items of a kind share a write, but each
  is checked right before it and confirmed right after it, and a write that is
  refused is made again for each alone;
- a version the text index holds and has no vectors for has a row: a row is
  closed only at the version that was embedded, or replaced by a later one;
- nothing is sent to a vendor or stored as a vector unless the host says that
  the partition's items of that kind may be embedded (`Rag.may_embed`): asked
  in every call, since the answer may change while an item waits, and an
  answer that cannot be had is no permission;
- nothing is bought that the vector store has: a page's items are looked for
  there first, since one may be queued because a save could not tell. While
  the store gives no answer the partition is on hold;
- a job runs on one partition's key and its results are stored under that
  partition only; a key is only ever shown to the vendor it belongs to;
- a job is recorded before anything is done for it, and a row is under it before
  its text is read. It is forgotten when its vendor holds nothing of it, and not
  before: its results are stored, its rows closed or released, it is ended, then
  the vendor is asked to delete what it has, as often as it takes;
- partitions take turns: one with many rows does not keep the others waiting,
  one for which nothing can be done now costs no reading of its rows, and a
  partition's failures take a bounded part of a pass;
- what is bought and cannot be used is bounded: an item's own failures wait
  longer each time and park it after `max_attempts`; a failure that is not the
  item's uses up none, and puts its partition on hold;
- a job whose status or results cannot be read is that job's trouble: its items
  go on synchronously, at once when no later read could do better, else at the
  cutoff. Only a call or a write that failed for the partition itself holds it;
- log lines and metric labels carry counts and stable codes, never text,
  keys or ids.

Any step may be cut short and any call may run beside another: every write
can be repeated, and a job or a row left behind is taken up by the next poll
or by the cutoff. The cost is an embed paid twice, never an item left without
its vectors. A host that has a time limit gives a `deadline`: no request to a
vendor is begun after it or goes on past it, only what is in hand already is
stored, and the rest waits for the next call. What the deadline cuts is no
failure of an item, a key or a vendor. Results it cuts are asked for again by
the next call; a job whose results never arrive in the time there is ends like
one that ends its process.
"""
import inspect
import logging
import math
import random
import re
import time
from collections import Counter, deque
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from itertools import islice
from typing import TYPE_CHECKING, Any, Callable, Collection, Iterable, Iterator, Mapping, Optional, Sequence, TypeVar

from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.embed.batching import line_bytes
from encoding_library.core.embed.calls import CONTEXT_WINDOW_CHUNKS
from encoding_library.core.embed.protocol import (
    EXTRA_ACCOUNT, INPUT_DOCUMENT, BatchEmbedder, BatchInput, BatchJob, BatchLimits, BatchResult, BatchState,
    EmbedderUnavailable, EmbeddingError, EmbedResult, Vendor,
)
from encoding_library.core.index.vectors import CurrentText
from encoding_library.core.net.time_limit import LEAST_SECONDS, OutOfTime, time_limit
from encoding_library.core.pipeline.ids import custom_id, group_id, key_mark, made_from, new_job_id
from encoding_library.core.pipeline.stores import (
    PHASE_ENDED, PHASE_FILLING, PHASE_SUBMITTED, PHASE_SUBMITTING, STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, Hold,
    JobRow, PendingItem,
)
from encoding_library.core.registry import ModelSpec, UnknownModel, split_model_id
from encoding_library.core.types import WORDS_ONLY, EmbedTarget, StoredChunk, VectorRow

if TYPE_CHECKING:
    from encoding_library.core.rag import Rag

logger = logging.getLogger(__name__)

ADAPTER = "pipeline"
STORE_TEXT = "text"
STORE_VECTORS = "vectors"

JOB_SUBMITTED = "submitted"
JOB_SUBMIT_FAILED = "submit_failed"
JOB_ABANDONED = "abandoned"
JOB_MODEL_CHANGED = "model_changed"
JOB_NOT_DISCARDED = "not_discarded"
JOB_LOST = "lost"
JOB_UNREADABLE = "unreadable"

# Why an item came back to the queue: these, `http_<status>` for a refused request, and the
# outcome of a job that gave it no result.
BAD_REQUEST = "bad_request"
BAD_RESPONSE = "bad_response"
INPUT_TOO_LARGE = "input_too_large"
RESPONSE_TOO_LARGE = "response_too_large"
NOT_FOUND = "not_found"
RESULT_FAILED = "result_failed"
RESULT_MISSING = "result_missing"
RESULT_MISPLACED = "result_misplaced"
WRONG_DIMS = "wrong_dims"
GIVEN_UP = "given_up"
# The process ended while it worked on the item, or on its job.
INTERRUPTED = "interrupted"
# Some of the requests a long item takes were answered, and what they brought is lost.
CUT_SHORT = "cut_short"
CONSENT_UNKNOWN = "consent_unknown"
# The registry does not have the customer's model, or could not be read.
MODEL_UNKNOWN = "unknown_model"

# Failures of one request, whatever the state of its vendor and its key.
_ITEM_CODES = frozenset({BAD_REQUEST, BAD_RESPONSE, INPUT_TOO_LARGE, RESPONSE_TOO_LARGE, RESULT_FAILED, RESULT_MISSING,
                         RESULT_MISPLACED, WRONG_DIMS})
# Statuses of a refused batch line that say nothing of the line: the key, the quota, the rate, a missing endpoint.
_PARTITION_STATUSES = frozenset({"http_401", "http_402", "http_403", "http_404", "http_408", "http_429"})
# What the same line in another batch would come back with again.
_NOT_FOR_BATCH = frozenset({"http_400", INPUT_TOO_LARGE, WRONG_DIMS})
# Refusals of a line that say the key or its quota is refused: a normal call would be too.
_KEY_STATUSES = frozenset({"http_401", "http_402", "http_403"})
# Failures to read a job that no later read could do without: the answer is at an address no transport
# goes to, or is more than one takes, or the adapter does not serve the model. The next job would end the same.
_NEVER_READABLE = frozenset({"redirected", "unsafe_request", "unsupported_model", "response_too_large"})
# The reasons of a hold that concern jobs too: the key, and the account's credit and the model, which reading
# does not need. For any other, normal calls wait alone: vendors limit the two apart, and what a job buys while a
# store is away is not lost, its results wait at the vendor.
_KEY_REFUSED = frozenset({"key_missing", "key_rejected", "http_401", "http_403"})
_NO_JOBS = _KEY_REFUSED | {"quota_exhausted", "http_402", MODEL_UNKNOWN}
_HTTP_CODE = re.compile(r"http_[1-5][0-9]{2}")

# The longest wait of an item, and of a partition whose tries are paid for; of one whose tries cost nothing.
WAIT_MAX_SECONDS = 12 * 3600.0
FREE_WAIT_MAX_SECONDS = 3600.0
# What a vendor may take to hand over a job it finished at the end of its window.
WINDOW_GRACE_HOURS = 1.0
# A job that has been on its way for longer has lost the process that sent it. No submit takes this long.
SUBMIT_SECONDS = 3600.0
_ON_ITS_WAY = frozenset({PHASE_FILLING, PHASE_SUBMITTING})
# After as many tries it is counted that a vendor keeps what it holds of a job. One that was cancelled needs a few.
KEPT_AFTER = 3
# How long other processes leave a model's batch endpoint alone once results of it could not be read;
# then one job finds out whether they still cannot.
BATCH_OFF_SECONDS = 24 * 3600.0
_BATCH_OFF = "batch-off:"
# Why something of a job may be left at its vendor.
KEPT = "kept"
KEY_MISSING = "key_missing"
_NOT_OF_THIS_KEY = frozenset({KEY_MISSING, "key_rejected", NOT_FOUND})
# The mark of no key, where the vendor is asked without one.
_NO_KEY = "none"
# For how long a vendor has to say so of a key: it may say it for a moment of any.
REFUSED_SECONDS = 3600.0
_READING = "reading:"
_CHECKING = "checking:"

_timer = time.monotonic

TargetResolver = Callable[[str], Optional[EmbedTarget]]
# A partition's targets from before, at other vendors or of other accounts.
FormerTargets = Callable[[str], Sequence[EmbedTarget]]
_Answer = TypeVar("_Answer")
Loaded = tuple[PendingItem, list[StoredChunk]]
Made = tuple[PendingItem, Sequence[StoredChunk], Sequence[Sequence[float]]]
JobName = tuple[str, str]


@dataclass(frozen=True)
class EmbedReport:
    """One synchronous pass. `waiting` items had no target, no embedder
    available, no answer on whether they may be embedded, or a partition that
    is on hold or that the pass gave up on; `not_allowed` ones may not be, and
    their rows were closed; `dropped` rows were superseded, taken by another
    worker, or their item was gone or had its vectors already. Of the `failed`, `parked` have used their
    attempts up. `passed_over` counts partitions that were on hold or without
    a target from the start: their rows are not read, nor counted here.
    `stopped`: the deadline came before the end."""
    items: int = 0
    chunks: int = 0
    waiting: int = 0
    passed_over: int = 0
    dropped: int = 0
    failed: int = 0
    parked: int = 0
    not_allowed: int = 0
    stopped: bool = False


@dataclass(frozen=True)
class SweepReport:
    """Counts of items, but for `jobs` and `passed_over`, the partitions on
    hold or without a target, whose rows are not read. `submitted` went out in
    a job; `stored` were embedded in this call, because no job is sent for
    them, and `oversize` ones of these because they fit none. `parked` have
    used their attempts up. `not_allowed` may not be embedded, and their rows
    were closed. `stopped`: the deadline came before the end."""
    due: int = 0
    jobs: int = 0
    submitted: int = 0
    oversize: int = 0
    stored: int = 0
    waiting: int = 0
    passed_over: int = 0
    dropped: int = 0
    failed: int = 0
    parked: int = 0
    not_allowed: int = 0
    stopped: bool = False


@dataclass(frozen=True)
class PollReport:
    """`jobs` were in flight; of them `completed`, `failed` (failed, expired
    or made for a model the partition left), `running` (or on its way),
    `waiting` (no target, a model the registry does not have, a partition on
    hold or given up on, or the deadline came before the vendor's answer), `retry`
    (results kept at the vendor for the next poll) and `abandoned` (its
    vendor's time is over, or the process that sent it ended first). Of
    `undiscarded` ones, ended in this call or before it, the vendor may still
    hold something: a later poll asks again. `stored`,
    `released`, `dropped`, `parked` and `not_allowed` (their results were
    dropped and their rows closed) count items. `errors` counts jobs a
    vendor or a store failed on, and items that came back without a vector or
    could not be checked or stored. `overdue` is the synchronous pass over what
    waited too long and over what no batch would answer otherwise. `stopped`:
    the deadline came before the end, and the jobs after it were not looked at."""
    jobs: int = 0
    completed: int = 0
    failed: int = 0
    running: int = 0
    waiting: int = 0
    retry: int = 0
    errors: int = 0
    abandoned: int = 0
    stored: int = 0
    released: int = 0
    dropped: int = 0
    parked: int = 0
    not_allowed: int = 0
    undiscarded: int = 0
    stopped: bool = False
    overdue: EmbedReport = EmbedReport()


@dataclass(frozen=True)
class _Model:
    target: EmbedTarget
    spec: ModelSpec
    vendor: Vendor


class _Patience:
    """A partition whose items fail `give_up_failures` times without one
    success, or whose failures took `give_up_seconds`, is left for the next
    pass: a customer's dead vector store does not hold the others back. So is
    one that is given up for another reason, whatever works for it after that."""

    def __init__(self, config: RagConfig):
        self._most_failures = config.give_up_failures
        self._most_seconds = config.give_up_seconds
        self._failures: Counter = Counter()
        self._seconds: Counter = Counter()
        self._given_up: set[str] = set()

    def failed(self, partition: str, seconds: float) -> None:
        self._failures[partition] += 1
        self._seconds[partition] += seconds

    def worked(self, partition: str) -> None:
        self._failures[partition] = 0
        self._seconds[partition] = 0.0

    def give_up(self, partition: str) -> None:
        self._given_up.add(partition)

    def gone(self, partition: str) -> bool:
        return (partition in self._given_up or self._failures[partition] >= self._most_failures
                or self._seconds[partition] >= self._most_seconds)


def error_code(error: BaseException) -> str:
    """A stable word for a failure: the vendor's code, else the exception class."""
    if isinstance(error, UnknownModel):
        return MODEL_UNKNOWN
    return error.code if isinstance(error, EmbeddingError) else type(error).__name__


def _count_error(operation: str, code: str) -> None:
    metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation=operation, code=code)


def _of_item(code: str) -> bool:
    if _HTTP_CODE.fullmatch(code):
        return code.startswith("http_4") and code not in _PARTITION_STATUSES
    return code in _ITEM_CODES


def _blame(error: BaseException) -> Optional[bool]:
    """True for a failure that is the item's own: it would fail with
    everything else in order. False for one that is not: the key, the quota,
    the vendor, the configuration. None when the error does not say: a store
    that is away and one that will not take this item can look the same."""
    if isinstance(error, EmbeddingError):
        return _of_item(error.code)
    if isinstance(error, UnknownModel):
        return False
    return True if isinstance(error, (ValueError, TypeError, LookupError, ArithmeticError)) else None


def may_embed(rag: "Rag", partition: str, kind: str) -> Optional[bool]:
    """The host's answer on whether a partition's items of a kind may be
    embedded: None when it gave none, which is no permission."""
    try:
        answer = rag.may_embed(partition, kind)
    except Exception as e:
        code = type(e).__name__
    else:
        if isinstance(answer, bool):
            return answer
        code = "not_an_answer"
    logger.warning("Whether items may be embedded could not be read: code=%s", code)
    _count_error("may_embed", code)
    return None


def count_not_allowed(kind: str) -> None:
    metrics.count(metrics.EMBED_NOT_ALLOWED, kind=kind)


def own_failure(error: BaseException) -> bool:
    return _blame(error) is True


def _wait(config: RagConfig, times: int, most: float) -> float:
    """Seconds before the next try: one poll interval, doubled with every time, up to `most`."""
    return min(most, config.poll_interval_min * 60.0 * 2.0 ** min(max(0, times - 1), 40))


def _cutoff_of(config: RagConfig, row: PendingItem) -> float:
    return row.queued_at + config.batch_cutoff_hours * 3600.0


def hold_of(rag: "Rag", partition: str) -> Optional[Hold]:
    """The partition's hold, over or not; None too when it cannot be read."""
    try:
        return rag.pending.held(partition)
    except Exception as e:
        logger.warning("A partition's hold could not be read: code=%s", type(e).__name__)
        return None


def hold_back(rag: "Rag", partition: str, before: Optional[Hold], code: str, now: float, *, paid: bool = False,
              afresh: bool = False) -> Hold:
    """Holds the partition, whose last hold was `before`: longer each time in
    a row, longer yet when what was tried is paid for. `afresh`: something of
    it has worked in between. A hold that ended longer ago than any lasts is
    another failure's, not the one before in a row."""
    if before is not None and before.until > now:
        return before
    in_a_row = before is not None and not afresh and now - before.until <= WAIT_MAX_SECONDS
    waits = before.waits + 1 if in_a_row else 1
    hold = Hold(now + _wait(rag.config, waits, WAIT_MAX_SECONDS if paid else FREE_WAIT_MAX_SECONDS), waits, code)
    rag.pending.hold(partition, hold)
    logger.warning("A partition is on hold: code=%s waits=%d", code, waits)
    _count_error("hold", code)
    return hold


def by_a_store(hold: Hold) -> bool:
    """Whether a store is the reason of a hold: its failure goes by the name
    of a class, a vendor's by a word of `EmbeddingError` (`error_code`)."""
    return not hold.code[:1].islower()


def await_model(rag: "Rag", partition: str, now: float) -> Hold:
    """Holds a partition while the registry does not have its model. To look
    again costs nothing: no such hold is longer than one poll interval."""
    before = rag.pending.held(partition)
    if before is not None and before.until > now:
        return before
    hold = Hold(now + _wait(rag.config, 1, FREE_WAIT_MAX_SECONDS), code=MODEL_UNKNOWN)
    rag.pending.hold(partition, hold)
    logger.info("A partition is on hold: code=%s", MODEL_UNKNOWN)
    _count_error("hold", MODEL_UNKNOWN)
    return hold


def begin(rag: "Rag", row: PendingItem, now: float) -> Optional[PendingItem]:
    """Counts a try of a pending row before any work is done for it: a process
    that ends in the work has used it up. The row as it is stored from now on;
    None when it was no longer as `row` says: another worker has it."""
    begun = replace(row, attempts=row.attempts + 1, retry_at=now + _wait(rag.config, row.attempts + 1, WAIT_MAX_SECONDS))
    return begun if rag.pending.put_back(row, attempts=begun.attempts, retry_at=begun.retry_at) else None


def give_back(rag: "Rag", row: PendingItem, begun: PendingItem) -> None:
    """The try ended for no reason of the item's: its row is as it was before `begin`."""
    try:
        rag.pending.put_back(begun, attempts=row.attempts, retry_at=row.retry_at)
    except Exception as e:
        logger.warning("An attempt that was not an item's own stays counted: code=%s", error_code(e))
        _count_error("give_back", error_code(e))


def _park(rag: "Rag", held: PendingItem, attempts: int, code: str) -> bool:
    if not rag.pending.put_back(held, attempts=attempts, retry_at=0.0, state=STATE_FAILED):
        return False
    rag.progress.forget(*held.item)
    metrics.count(metrics.ITEMS_PARKED, kind=held.kind, code=code)
    logger.warning("An item has used its attempts up and is not tried again: code=%s attempts=%d", code, attempts)
    return True


def charge(rag: "Rag", row: PendingItem, code: str, now: float, *, from_batch: bool = False,
           begun: Optional[PendingItem] = None) -> Optional[PendingItem]:
    """Counts one failed attempt of the item's own: the row as it waits from
    now on, None when it is parked or was no longer as `row` (or `begun`, what
    `begin` made of it) says.

    A batch row goes on synchronously once a batch cannot help it: at once for
    an answer another batch would give again, else when its next try would
    come past its cutoff. The wait never carries it over the cutoff."""
    held = begun or row
    attempts = row.attempts + 1
    mode, retry_at = row.mode, now + _wait(rag.config, attempts, WAIT_MAX_SECONDS)
    if row.mode == MODE_BATCH:
        cutoff = _cutoff_of(rag.config, row)
        if from_batch and code in _NOT_FOR_BATCH:
            mode = MODE_SYNC
        elif retry_at >= cutoff:
            mode = MODE_SYNC
            if from_batch:
                retry_at = max(now, cutoff)
    if attempts >= rag.config.max_attempts:
        if _park(rag, held, attempts, code):
            return replace(row, state=STATE_FAILED, job_id=None, attempts=attempts, retry_at=0.0)
        return None
    if not rag.pending.put_back(held, attempts=attempts, retry_at=retry_at, mode=mode):
        return None
    return replace(row, state=STATE_PENDING, job_id=None, attempts=attempts, retry_at=retry_at, mode=mode)


def left_until(deadline: float, now: float) -> Callable[[], float]:
    """Tells the seconds left until `deadline`, when it is `now`; both in epoch seconds."""
    at = _timer() + deadline - now
    return lambda: at - _timer()


@dataclass
class _End:
    """When a call begins nothing more, on _timer's clock."""
    at: float = math.inf

    def left(self) -> float:
        return self.at - _timer()


@dataclass
class _Run:
    """One call. The tally's `behind` counts rows the text index has not
    caught up with, `charged` items whose own failure was counted, `doubted`
    failures nobody is blamed for yet, `returned` rows given back uncharged."""
    rag: "Rag"
    # The host's answer, and the one it gave first in this call.
    targets: TargetResolver
    resolve: TargetResolver
    # Nothing is embedded with these, and no result is read.
    former: FormerTargets
    now: float
    patience: _Patience
    end: _End = field(default_factory=_End)
    # When this call began, on _timer's clock.
    started: float = field(default_factory=lambda: _timer())
    tally: Counter = field(default_factory=Counter)
    # Jobs whose results this call read to the end, jobs it only took the rows from, and jobs that
    # stay because their results wait for a store.
    settled: set[JobName] = field(default_factory=set)
    freed: set[JobName] = field(default_factory=set)
    kept: set[JobName] = field(default_factory=set)
    # Of these, the ones whose results did not arrive in the time there was, so that nothing of them was stored.
    cut: set[JobName] = field(default_factory=set)
    # The rows this call gave back, as they are now: a listing that trails the store may show them under their job.
    returned: dict[tuple[str, str, str], PendingItem] = field(default_factory=dict)
    # Finished jobs whose results, and jobs whose status, could not be read, with the code.
    ended_unread: dict[JobName, str] = field(default_factory=dict)
    unknown: dict[JobName, str] = field(default_factory=dict)
    # The jobs this call has looked at, as last written.
    jobs: dict[JobName, JobRow] = field(default_factory=dict)
    # Rows whose try this call has begun, as it found them and as they are stored.
    begun: dict[tuple[str, str, str], tuple[PendingItem, PendingItem]] = field(default_factory=dict)
    # Rows a batch cannot help, to be embedded in this call.
    urgent: list[PendingItem] = field(default_factory=list)
    # Rows of a job that found out whether normal calls work.
    tried: list[PendingItem] = field(default_factory=list)
    # Failures that did not say whose they were, by partition, and the partitions' holds as read or set in this call.
    doubtful: dict[str, list[tuple[PendingItem, str]]] = field(default_factory=dict)
    holds: dict[str, Optional[Hold]] = field(default_factory=dict)
    # Partitions with a doubtful failure of something that was paid for.
    paid: set[str] = field(default_factory=set)
    # The host's answers in this call by (partition, kind).
    answers: dict[tuple[str, str], Optional[bool]] = field(default_factory=dict)

    @classmethod
    def of(cls, rag: "Rag", targets: TargetResolver, now: Optional[float], deadline: Optional[float],
           former: Optional[FormerTargets] = None) -> "_Run":
        now = time.time() if now is None else now
        end = _End() if deadline is None else _End(_timer() + deadline - now)
        return cls(rag, targets, _asked_once(targets, None), _asked_once(former or (lambda partition: ()), ()), now,
                   _Patience(rag.config), end)

    def stopped(self) -> bool:
        return self.end.left() < LEAST_SECONDS

    def stop(self) -> None:
        """A request was cut, or not begun, for want of time: so would the next one be."""
        self.end.at = min(self.end.at, _timer())

    def targets_of(self, partition: str) -> list[EmbedTarget]:
        """Whose keys may stop a job of the partition and have it deleted."""
        return [target for target in (self.resolve(partition), *(self.former(partition) or ())) if target is not None]

    def time(self) -> float:
        """`now` as it has moved on since the call began, in whole seconds."""
        return self.now + max(0, int(_timer() - self.started))

    def aside(self) -> "_Run":
        """The same call, with the same end, and a tally of its own."""
        return replace(self, tally=Counter())

    @contextmanager
    def attempt(self, partition: str):
        """A step for one item or job of the partition; its failure is timed and counted."""
        start = _timer()
        try:
            yield
        except Exception:
            self.patience.failed(partition, _timer() - start)
            raise

    # --- permission ----------------------------------------------------------
    def answer(self, partition: str, kind: str) -> Optional[bool]:
        """The host's answer for the kind, asked once in this call."""
        question = (partition, kind)
        if question not in self.answers:
            self.answers[question] = may_embed(self.rag, partition, kind)
        return self.answers[question]

    def permitted(self, partition: str, rows: Sequence[PendingItem]) -> list[PendingItem]:
        """The rows that may be embedded. One that may not is closed: the item
        stays findable by its words. One without an answer waits: longer the
        longer it has been waiting, or with its job; the partition's other
        kinds go on.

        An answer is as old as this call: a row queued since then may have
        been queued because it changed, and is left to the next one."""
        allowed = []
        for row in rows:
            answer = self.answer(partition, row.kind)
            if answer:
                allowed.append(row)
            elif answer is None:
                self.tally["unanswered"] += 1
                if row.state == STATE_PENDING:
                    wait = min(FREE_WAIT_MAX_SECONDS, max(_wait(self.rag.config, 1, FREE_WAIT_MAX_SECONDS),
                                                          self.now - row.queued_at))
                    self.rag.pending.put_back(row, attempts=row.attempts, retry_at=self.now + wait)
            elif row.queued_at > self.now:
                self.tally["unanswered"] += 1
            else:
                self.rag.pending.close(partition, row.kind, row.key, row.version)
                self.rag.progress.forget(partition, row.kind, row.key)
                self.tally["not_allowed"] += 1
                count_not_allowed(row.kind)
        return allowed

    def conclude(self) -> None:
        """The holds this call found reason for. They come last, so that what
        waits in a partition never closes it to the rest of its items."""
        for partition in list(self.doubtful):
            self._stand_back(partition)

    # --- the batch endpoint --------------------------------------------------
    def jobs_allowed(self, spec: ModelSpec) -> bool:
        """Whether a job may go to the batch endpoint for the model: not after
        one whose results nothing could read, in this process for good and in
        others for a day. Then one finds out whether they still cannot."""
        if spec.id in self.rag.batches_off:
            return False
        off = self.held(_BATCH_OFF + spec.id)
        return off is None or off.until <= self.now

    def job_goes_out(self, spec: ModelSpec) -> Callable[[], None]:
        """To be called before a job is sent; what it returns, when none was sent after all."""
        name = _BATCH_OFF + spec.id
        off = self.held(name)
        if off is None:
            return lambda: None
        self._batches_off(spec, off.waits + 1)

        def stayed() -> None:
            self.holds[name] = off
            self.rag.pending.hold(name, off)

        return stayed

    def _batches_off(self, spec: ModelSpec, waits: int) -> None:
        name = _BATCH_OFF + spec.id
        self.holds[name] = Hold(self.now + BATCH_OFF_SECONDS, waits)
        self.rag.pending.hold(name, self.holds[name])

    def turn_off_batches(self, spec: ModelSpec, code: str) -> None:
        if spec.id not in self.rag.batches_off:
            self.rag.batches_off.add(spec.id)
            self._batches_off(spec, 1)
            logger.error("No more batch jobs are sent for a model, their results cannot be read: code=%s", code)
            _count_error("batch_off", code)

    def batches_work(self, spec: ModelSpec) -> None:
        self.rag.batches_off.discard(spec.id)
        name = _BATCH_OFF + spec.id
        if self.held(name) is not None:
            self.rag.pending.hold(name, None)
            self.holds[name] = None

    # --- holds ---------------------------------------------------------------
    def held(self, partition: str) -> Optional[Hold]:
        """The partition's hold. One that is over still says that nothing has worked since."""
        if partition not in self.holds:
            self.holds[partition] = hold_of(self.rag, partition)
        return self.holds[partition]

    def open(self, partition: str, *, only: Optional[Collection[str]] = None) -> bool:
        """Whether the partition's items may be tried now: by a normal call,
        or by a way that `only` holds for these reasons concern."""
        hold = self.held(partition)
        return not self.stopped() and not self.patience.gone(partition) and (
            hold is None or hold.until <= self.now or only is not None and hold.code not in only)

    def open_to_jobs(self, partition: str) -> bool:
        return self.open(partition, only=_NO_JOBS)

    def open_to_reading(self, partition: str) -> bool:
        return self.open(partition, only=_KEY_REFUSED)

    def put_off(self, partition: str, code: str, *, paid: bool = False, afresh: bool = False) -> Hold:
        self.holds[partition] = hold_back(self.rag, partition, self.held(partition), code, self.now, paid=paid,
                                          afresh=afresh)
        return self.holds[partition]

    def model(self, partition: str, target: EmbedTarget) -> _Model:
        """What the partition embeds with. While the registry does not have
        it, the partition is on hold and there is nothing more to do for it."""
        try:
            return resolve_model(self.rag, target)
        except UnknownModel:
            self.holds[partition] = await_model(self.rag, partition, self.now)
            raise _StopPartition() from None

    def wary(self, partition: str) -> bool:
        """Whether something failed for the partition and nothing has worked since."""
        return self.held(partition) is not None or partition in self.doubtful

    def reachable(self, partition: str, spec: ModelSpec) -> bool:
        """Asks a partition's vector store whether it is ready, which is free, before a job's results
        are read for a partition where nothing has worked since a failure."""
        if not self.wary(partition):
            return True
        try:
            self.rag.vectors.ready(partition, spec)
        except Exception as e:
            return not self.no_answer(partition, e)
        return True

    def no_answer(self, partition: str, error: Exception) -> bool:
        """Whether a failed question is the store's trouble, and no item's own: the partition is on hold then."""
        if self.stopped():
            return True
        if _blame(error):
            return False
        self.put_off(partition, error_code(error))
        return True

    def to_buy(self, partition: str, spec: ModelSpec, rows: Sequence[PendingItem]) -> list[PendingItem]:
        """The rows whose items have no vectors of the model; the others are
        closed. The store is asked whether it is ready to take some, then once
        for each kind of the page, then about each item it names. A failure
        that is not an item's own is the store's: nothing is bought until it answers."""
        try:
            self.rag.vectors.ready(partition, spec)
        except Exception as e:
            if self.no_answer(partition, e):
                raise _StopPartition() from None
        named: dict[str, Mapping[str, Optional[int]]] = {}
        for kind in dict.fromkeys(row.kind for row in rows):
            try:
                named[kind] = self.rag.vectors.versions(partition, spec, kind, [row.key for row in rows if row.kind == kind])
            except Exception as e:
                if self.no_answer(partition, e):
                    raise _StopPartition() from None
        rest: list[PendingItem] = []
        closed: list[PendingItem] = []
        stopped = False
        for row in rows:
            try:
                # A store that records no version says None.
                there = named.get(row.kind, {}).get(row.key, -1) in (None, row.version) and _close_embedded(self.rag, row, spec)
            except Exception as e:
                there, stopped = False, self.no_answer(partition, e)
                if stopped:
                    break
            (closed if there else rest).append(row)
        self.tally["dropped"] += len(closed)
        self.tally["handled"] += len(closed)
        if closed and has_left(self.rag, self.targets, partition, spec):
            self.patience.give_up(partition)
            for row in closed:
                queue_item(self.rag, PendingItem(*row.item, row.version, row.mode))
        hold = self.held(partition)
        if closed and not stopped and hold is not None and by_a_store(hold):
            # As good as an item stored. A store that only answers may still take nothing.
            self._end_hold(partition)
        if stopped:
            raise _StopPartition()
        return rest

    # --- failures ------------------------------------------------------------
    def worked(self, partition: str) -> None:
        """An item was stored: the hold is over, and the failures before it that
        did not say whose they were are their items' own."""
        self.patience.worked(partition)
        for row, code in self.doubtful.pop(partition, ()):
            self.tally["doubted"] -= 1
            self.charge(row, code)
        if self.held(partition) is not None:
            self._end_hold(partition)

    def _end_hold(self, partition: str) -> None:
        self.rag.pending.hold(partition, None)
        self.holds[partition] = None

    def doubt(self, row: PendingItem, code: str) -> None:
        self.tally["doubted"] += 1
        self.doubtful.setdefault(row.partition, []).append((row, code))

    def _stand_back(self, partition: str) -> None:
        """Failures nobody can be blamed for, with nothing stored after them,
        are the partition's: it is held, and when that is over its other items
        go first, so that one of them can tell.

        A row whose results wait at the vendor stays with its job and costs
        nothing to try again: alone it holds nobody. It only makes the next
        calls careful, by a hold that is over already."""
        doubts = self.doubtful.pop(partition)
        if all(row.state == STATE_SUBMITTED for row, _ in doubts):
            if self.held(partition) is None:
                self.holds[partition] = Hold(self.now, code=doubts[-1][1])
                self.rag.pending.hold(partition, self.holds[partition])
            return
        hold = self.put_off(partition, doubts[-1][1], paid=partition in self.paid)
        for row, _ in doubts:
            if row.state == STATE_PENDING:
                self.after(row, hold)

    # --- tries ---------------------------------------------------------------
    def begin(self, row: PendingItem) -> bool:
        """Counts a try of a row before the work. False when there is none to
        do: another worker has it, or every attempt it has ended a process. A
        row in a job is tried on its job's count."""
        if row.state != STATE_PENDING:
            return True
        if row.attempts >= self.rag.config.max_attempts:
            parked = _park(self.rag, row, row.attempts, INTERRUPTED)
            self.tally["charged" if parked else "dropped"] += 1
            self.tally["parked"] += parked
            return False
        begun = begin(self.rag, row, self.time())
        if begun is None:
            self.tally["dropped"] += 1
            return False
        self.begun[row.item] = (row, begun)
        return True

    def _begun(self, row: PendingItem) -> PendingItem:
        """The row as it is stored, whose try is over with what is written now."""
        return self.begun.pop(row.item, (row, row))[1]

    def give_back(self) -> None:
        """Ends the tries that nothing else has ended. Rows that were closed
        or replaced are not there to be changed."""
        while self.begun:
            give_back(self.rag, *self.begun.popitem()[1])

    def after(self, row: PendingItem, hold: Hold) -> None:
        """The row waits until the partition's others have had a pass of their
        own after the hold; that is no attempt of its own."""
        self.rag.pending.put_back(self._begun(row), attempts=row.attempts,
                                  retry_at=hold.until + _wait(self.rag.config, 1, WAIT_MAX_SECONDS))

    def hand_over(self, row: PendingItem) -> bool:
        """A row whose job will never answer goes on synchronously, in this
        call when its budget allows. The failure is not the item's: it costs no attempt."""
        if not self.rag.pending.put_back(row, attempts=row.attempts, retry_at=0.0, mode=MODE_SYNC):
            return False
        after = replace(row, state=STATE_PENDING, job_id=None, retry_at=0.0, mode=MODE_SYNC)
        self.returned[row.item] = after
        self.urgent.append(after)
        return True

    def charge(self, row: PendingItem, code: str, *, from_batch: bool = False) -> Optional[PendingItem]:
        self.tally["charged"] += 1
        after = charge(self.rag, row, code, self.now, from_batch=from_batch, begun=self._begun(row))
        if after is not None:
            self.returned[row.item] = after
            if after.state == STATE_FAILED:
                self.tally["parked"] += 1
                return None
        return after

    def release(self, job_id: str, partition: str, vendor: Optional[str], codes: Counter, otherwise: str) -> None:
        """Gives a job's rows back to the queue as they were and counts them by
        the reason in `codes`, or by `otherwise`."""
        released = self.rag.pending.release(job_id, partition)
        self.tally["returned"] += released
        self.count_released(codes + Counter({otherwise: max(0, released - sum(codes.values()))}), released, vendor)

    def count_released(self, codes: Counter, items: int, vendor: Optional[str]) -> None:
        """An item that comes back every time is seen long before it is parked."""
        self.tally["released"] += items
        for code, count in codes.items():
            count = min(count, items)
            items -= count
            if count:
                metrics.count(metrics.ITEMS_RELEASED, count, vendor=vendor, code=code)
                logger.info("Items of a batch job wait again: code=%s items=%d", code, count)


class _StopPartition(Exception):
    """Nothing more of the partition can be done in this pass."""


def _asked_once(targets: Callable[[str], _Answer], nothing: _Answer) -> Callable[[str], _Answer]:
    """`targets`, asked once per partition. A partition whose target cannot
    be resolved now waits like one that has `nothing`."""
    known: dict[str, _Answer] = {}

    def resolve(partition: str) -> _Answer:
        if partition not in known:
            try:
                known[partition] = targets(partition)
            except Exception as e:
                logger.warning("A partition's embedding target could not be resolved: code=%s", type(e).__name__)
                _count_error("target", type(e).__name__)
                known[partition] = nothing
        return known[partition]

    return resolve


def _by_partition(items: Sequence[PendingItem]) -> dict[str, list[PendingItem]]:
    groups: dict[str, list[PendingItem]] = {}
    for item in items:
        groups.setdefault(item.partition, []).append(item)
    return groups


def _in_some_order(partitions: Iterable[str], now: float) -> list[str]:
    """Another one in every call: what cuts a pass short does not always cut the same ones off."""
    order = sorted(partitions)
    random.Random(repr(now)).shuffle(order)
    return order


def _apportion(run: _Run, partitions: Sequence[str], is_open: Callable[[str], bool],
               fetch: Callable[[str, int], list[PendingItem]], limit: int) -> dict[str, list[PendingItem]]:
    """The queue rows a pass takes, `limit` at most, by partition and each one's
    oldest first. Each gets the same number, what one does not need goes to
    the others, and none gets more than `partition_max_items`. No row is read
    of a partition for which nothing can be done now."""
    found: dict[str, list[PendingItem]] = {}
    for partition in _in_some_order(partitions, run.now):
        if len(found) >= limit or run.stopped():
            break
        if is_open(partition) and run.resolve(partition) is not None:
            found[partition] = []
        else:
            run.tally["passed_over"] += 1
    most, left, more = run.rag.config.partition_max_items, limit, list(found)
    while more and left > 0 and not run.stopped():
        (share, over), still = divmod(left, len(more)), []
        for n, partition in enumerate(more):
            had = len(found[partition])
            wanted = min(most, had + share + (n < over))
            if wanted > had:
                found[partition] = fetch(partition, wanted)
                left -= len(found[partition]) - had
            if len(found[partition]) == wanted < most:
                still.append(partition)
        more = still
    return {partition: rows for partition, rows in found.items() if rows}


def resolve_model(rag: "Rag", target: EmbedTarget) -> _Model:
    """The target's spec and vendor adapter; UnknownModel when either is missing."""
    spec = rag.spec(target.model_id)
    return _Model(target, spec, rag.vendor(spec))


def has_left(rag: "Rag", targets: TargetResolver, partition: str, spec: ModelSpec) -> bool:
    """Whether the partition embeds with another model than `spec` by now. To
    be asked once the vectors of `spec` are stored and their items' rows are
    closed: `queue_missing`, which the host calls after the change, may have
    come by before that, when a row was still there, and nothing else would
    embed the items with the new model. Without an answer it has not: items
    queued on a guess are bought again in every pass for as long as the
    answers fail. Nor has a partition whose `older_stay`: these are older
    items as soon as they are stored."""
    try:
        target = targets(partition)
        if target is None or target.older_stay or target.model_id in (spec.id, spec.name):
            return False
        try:
            return rag.spec(target.model_id).id != spec.id
        except UnknownModel:
            # Another one all the same: the items wait until the registry has it.
            return True
    except Exception as e:
        logger.warning("Whether a partition's model is still the same could not be read: code=%s", error_code(e))
        _count_error("target", error_code(e))
        return False


def _takes_mode(on_usage: Callable, call: Sequence[Any]) -> bool:
    """Whether a usage hook has a parameter `mode` beside the ones of `call`,
    itself or the function it wraps."""
    try:
        inspect.signature(on_usage, follow_wrapped=False).bind(*call, mode=MODE_SYNC)
        return "mode" in inspect.signature(on_usage).parameters
    except (TypeError, ValueError):
        return False


def report_usage(rag: "Rag", partition: str, spec: ModelSpec, tokens: Optional[int], calls: int,
                 input_type: str = INPUT_DOCUMENT, *, mode: str = MODE_SYNC) -> None:
    """`mode` tells a hook that asks for it what a vendor's price depends on:
    MODE_BATCH for a job of its batch endpoint, MODE_SYNC for normal calls."""
    on_usage = getattr(rag, "on_usage", None)
    if on_usage is None:
        return
    call = (partition, spec, tokens, calls, input_type)
    try:
        on_usage(*call, **({"mode": mode} if _takes_mode(on_usage, call) else {}))
    except Exception as e:
        logger.warning("Embedding usage could not be recorded: code=%s", type(e).__name__)
        _count_error("on_usage", type(e).__name__)


def report_answered(rag: "Rag", partition: str, spec: ModelSpec, error: BaseException, input_type: str) -> None:
    """Reports the requests a failed embed had answers to: they are paid for."""
    answered = getattr(error, "answered", None)
    if answered is not None:
        report_usage(rag, partition, spec, answered.tokens, answered.calls, input_type)


@dataclass(frozen=True)
class Embedded:
    """The vectors of the items a call finished, in order, one per chunk.
    `error` ended the call before the others. `cut`: the first of these takes
    more than one request, and some of it was answered; `lost`: nothing shows
    that its next try will go on from there, as this one did not go on from an
    earlier one, or got no further."""
    vectors: Sequence[Sequence[Sequence[float]]] = field(repr=False)
    error: Optional[Exception] = None
    cut: bool = False
    lost: bool = False


def embed_items(rag: "Rag", partition: str, model: _Model, loaded: Sequence[Loaded], now: float) -> Embedded:
    """Embeds items in one call of the vendor. The vendor cuts what is over its
    limits; an item's chunks are one group, which a contextual model reads
    together. An item that was cut short before goes on where it was, when
    this process still has what was made of it. Raises when the call failed
    before it brought anything."""
    spec, progress = model.spec, rag.progress
    items = [(item, [chunk.text for chunk in chunks]) for item, chunks in loaded]
    kept = [progress.take(item, spec, texts) for item, texts in items]
    texts = [text for (_, own), had in zip(items, kept) for text in own[len(had):]]
    groups = [len(own) - len(had) for (_, own), had in zip(items, kept)]
    error: Optional[Exception] = None
    try:
        result = model.vendor.embed(texts, spec=spec, key=model.target.key, input_type=INPUT_DOCUMENT, groups=groups)
        report_usage(rag, partition, spec, result.tokens, result.calls)
        if len(result.vectors) != len(texts):
            result, error = EmbedResult(()), EmbeddingError(BAD_RESPONSE)
    except Exception as e:
        report_answered(rag, partition, spec, e, INPUT_DOCUMENT)
        result, error = getattr(e, "answered", None) or EmbedResult(()), e
    vectors = iter(result.vectors)
    made = [[*had, *islice(vectors, size)] for had, size in zip(kept, groups)]
    whole = next((n for n, (_, own) in enumerate(items) if len(made[n]) < len(own)), len(items))
    for item, _ in items[:whole]:
        progress.forget(*item.item)
    if whole == len(items):
        return Embedded(made)
    grew = len(made[whole]) > len(kept[whole])
    for n in range(whole, len(items)):
        item, own = items[n]
        # A contextual model reads runs of a document: the rest of one begins where a run does.
        size = min(len(made[n]), progress.most)
        size -= size % CONTEXT_WINDOW_CHUNKS if spec.contextual else 0
        held = progress.keep(item, spec, own, made[n][:size], now)
        if n == whole:
            lost = not held or size <= len(kept[n]) or not kept[n]
    if not whole and not grew:
        raise error
    cut = grew and not whole
    return Embedded(made[:whole], error, cut, cut and lost)


# --- one item -----------------------------------------------------------------
def is_embedded(rag: "Rag", spec: ModelSpec, chunks: Sequence[StoredChunk]) -> bool:
    """Whether the vector store holds the item's vectors of the model, made
    from these very chunks."""
    ref = chunks[0].ref
    return rag.vectors.holds(ref.partition, spec, ref.kind, ref.key, made_from(spec, chunks), len(chunks))


def _exists(rag: "Rag", item: PendingItem, chunks: Sequence[StoredChunk]) -> bool:
    """Whether the item's record is still there. A store may key a record
    under its parent, which the item's chunks carry; a store that fails raises."""
    return rag.records is None or rag.records.exists(item.partition, item.kind, item.key, parent=chunks[0].parent)


def queue_item(rag: "Rag", row: PendingItem) -> bool:
    """Queues an item the text index holds. False when a deletion took its
    text meanwhile: it may have been at the queue before this row was, and
    nothing else would remove the row of a partition that has no target."""
    rag.pending.upsert(row)
    return rag.text.version(row.partition, row.kind, row.key) is not None or close_without_text(rag, row)


def close_without_text(rag: "Rag", row: PendingItem) -> bool:
    """Closes the row of an item found without a text. An item saved again
    since may have counted on that row: its text was there before it came to
    the queue, so it is asked for once more, and True says that it is queued."""
    rag.pending.close(row.partition, row.kind, row.key, row.version)
    stored = rag.text.version(row.partition, row.kind, row.key)
    return stored is not None and queue_item(rag, PendingItem(row.partition, row.kind, row.key, stored, row.mode))


def _close_embedded(rag: "Rag", row: PendingItem, spec: ModelSpec) -> bool:
    """Closes the row of an item that has its vectors, those made from the
    chunks the text index holds, while its record is there."""
    chunks = rag.text.chunks(*row.item)
    if not chunks or not is_embedded(rag, spec, chunks) or not _exists(rag, row, chunks):
        return False
    if not rag.pending.settle(row):
        return False
    rag.progress.forget(*row.item)
    _still_holds(rag, (row, chunks, ()), spec)
    return True


def _forget(rag: "Rag", item: PendingItem) -> None:
    """An item its record store no longer has leaves both indexes, then the
    queue: a removal cut short is finished by the row it left."""
    vectors = rag.vectors.delete(item.partition, item.kind, keys=[item.key])
    text = rag.text.remove(item.partition, item.kind, item.key)
    rag.progress.forget(*item.item)
    close_without_text(rag, item)
    metrics.count(metrics.CHUNKS_DELETED, text, store=STORE_TEXT, kind=item.kind)
    metrics.count(metrics.CHUNKS_DELETED, vectors, store=STORE_VECTORS, kind=item.kind)


def _moved_on(rag: "Rag", item: PendingItem, stored: Optional[int]) -> bool:
    """Settles the row of an item the text index holds at another version,
    with another text under this one, or not at all. What it holds now takes
    the row over unless it has its own: the save that wrote it may not have
    come to queue it. False when the text index is behind the row, which then
    stays."""
    if stored is None:
        close_without_text(rag, item)
        return True
    if stored >= item.version:
        queue_item(rag, PendingItem(item.partition, item.kind, item.key, stored, item.mode))
        return True
    return False


def _load(run: _Run, item: PendingItem, *, records: bool) -> Optional[list[StoredChunk]]:
    """The chunks to embed for a row; None when there is nothing to do for it now."""
    chunks = run.rag.text.chunks(item.partition, item.kind, item.key)
    stored = chunks[0].version if chunks else None
    if stored != item.version:
        run.tally["dropped" if _moved_on(run.rag, item, stored) else "behind"] += 1
        return None
    if records and not _exists(run.rag, item, chunks):
        _forget(run.rag, item)
        run.tally["dropped"] += 1
        return None
    if chunks[0].meta.get(WORDS_ONLY):
        run.rag.pending.close(item.partition, item.kind, item.key, item.version)
        run.rag.progress.forget(*item.item)
        run.tally["dropped"] += 1
        return None
    return chunks


def _held(rag: "Rag", made: Made, spec: ModelSpec) -> tuple[Optional[int], bool]:
    """The version the text index holds of an item, and whether its vectors
    were made from the very chunks it holds: a save can change the text under
    the same version, and a new cutting does."""
    (item, chunks, _), held = made, rag.text.chunks(made[0].partition, made[0].kind, made[0].key)
    if not held:
        return None, False
    return held[0].version, held[0].version == item.version and made_from(spec, held) == made_from(spec, chunks)


def _still_holds(rag: "Rag", made: Made, spec: ModelSpec) -> bool:
    """Asks for the text once more after the item's row is closed: a save under
    the same version finds that row, and counts on it. When another text is
    there by now, the item is queued again."""
    item = made[0]
    try:
        stored, same = _held(rag, made, spec)
    except Exception:
        rag.pending.upsert(PendingItem(*item.item, item.version, item.mode))
        raise
    if not same and stored is not None:
        queue_item(rag, PendingItem(*item.item, stored, item.mode))
    return same


def _may_write(rag: "Rag", made: Made, spec: ModelSpec, tally: Counter, *, records: bool) -> Optional[PendingItem]:
    """What is asked of an item right before its vectors are written: that
    they fit, that its record is there, that its row still waits for them (one
    that is gone was taken by another worker, or cancelled with the kind's
    vectors) and that the text index holds what they were made from. The row
    as it is stored, or None when they are not to be written."""
    item, chunks, vectors = made
    if any(len(vector) != spec.dims for vector in vectors):
        raise EmbeddingError(WRONG_DIMS)
    if records and not _exists(rag, item, chunks):
        _forget(rag, item)
        tally["dropped"] += 1
        return None
    waiting = rag.pending.get(item.partition, item.kind, item.key)
    if waiting is None or waiting.version < item.version:
        tally["dropped"] += 1
        return None
    stored, same = _held(rag, made, spec)
    if not same:
        tally["dropped" if _moved_on(rag, item, stored) else "behind"] += 1
        return None
    return waiting


def _written(rag: "Rag", made: Made, spec: ModelSpec, waiting: PendingItem, now: float, tally: Counter) -> bool:
    """What is asked right after, and closes the row, which was `waiting`
    before the write. What changed while the vectors were written wins over
    them: those of a deleted item are deleted, a later version or another text
    is embedded again, since this write may have come over its own, and when
    the row went, the vectors go too, and the item is queued again for the
    next call to ask whether it may be embedded."""
    item, chunks, _ = made
    where = (item.partition, item.kind, item.key)
    stored, same = _held(rag, made, spec)
    if not same:
        if stored is None or rag.pending.get(*where) is None:
            rag.vectors.delete(item.partition, item.kind, keys=[item.key])
        tally["dropped" if _moved_on(rag, item, stored) else "behind"] += 1
        return False
    if waiting.version != item.version or not rag.pending.settle(waiting):
        rag.vectors.delete(item.partition, item.kind, keys=[item.key])
        queue_item(rag, PendingItem(*where, item.version, item.mode))
        tally["dropped"] += 1
        return False
    if not _still_holds(rag, made, spec):
        tally["dropped"] += 1
        return False
    metrics.count(metrics.CHUNKS_WRITTEN, len(chunks), store=STORE_VECTORS, kind=item.kind)
    if item.queued_at:
        metrics.observe(metrics.VECTOR_INDEX_LAG, max(0.0, now - item.queued_at), kind=item.kind, mode=item.mode)
    tally["items"] += 1
    tally["chunks"] += len(chunks)
    return True


def _write(rag: "Rag", spec: ModelSpec, group: Sequence[Made]) -> None:
    """One write of items of one partition and kind."""
    rows = [VectorRow(chunk.ref.key, chunk.ref.n, vector, chunk.version, chunk.text, chunk.scope, chunk.parent,
                      chunk.created_at, dict(chunk.meta), mark)
            for _, chunks, vectors in group for mark in [made_from(spec, chunks)]
            for chunk, vector in zip(chunks, vectors)]
    rag.vectors.upsert(group[0][0].partition, group[0][0].kind, spec, rows)


def drop_outdated(rag: "Rag", targets: Optional[TargetResolver], spec: ModelSpec, stored: Sequence[Made]) -> None:
    """Deletes the vectors these items, of one partition and kind, have in
    other models of a text that is no longer theirs: a search that asks the
    earlier models too would find them by it. For items whose vectors of
    `spec` are stored, and only while the partition is known to embed with
    `spec`: another model's may be the newer ones otherwise. The host asks
    has_left after it, since that can change meanwhile. A failure costs
    nothing that was stored; the item's next vectors try again."""
    if targets is None:
        return
    partition, kind, _ = stored[0][0].item

    def sure() -> bool:
        target = targets(partition)
        return target is not None and rag.spec(target.model_id).id == spec.id

    try:
        now = {item.key: CurrentText(item.version, [chunk.text for chunk in chunks]) for item, chunks, _ in stored}
        gone = rag.vectors.delete_outdated(partition, kind, now, besides=spec, sure=sure)
        metrics.count(metrics.CHUNKS_DELETED, gone, store=STORE_VECTORS, kind=kind)
    except Exception as e:
        logger.warning("Vectors of an earlier text could not be deleted: code=%s items=%d", error_code(e), len(stored))
        _count_error("drop_outdated", error_code(e))


def store_item(rag: "Rag", item: PendingItem, spec: ModelSpec, chunks: Sequence[StoredChunk],
               vectors: Sequence[Sequence[float]], now: float) -> bool:
    """Writes one item's vectors and closes its row. False when it changed
    before or while they were written: nothing of it stays then."""
    made = (item, chunks, vectors)
    tally: Counter = Counter()
    waiting = _may_write(rag, made, spec, tally, records=False)
    if waiting is None:
        return False
    _write(rag, spec, [made])
    return _written(rag, made, spec, waiting, now, tally)


def _groups(made: Sequence[Made], most: int) -> Iterator[list[Made]]:
    """Items of one kind each, in order, of `most` rows together; an item is never cut."""
    waiting: dict[str, list[Made]] = {}
    rows: Counter = Counter()
    for one in made:
        kind, size = one[0].kind, len(one[1])
        if rows[kind] and rows[kind] + size > most:
            yield waiting.pop(kind)
            rows[kind] = 0
        waiting.setdefault(kind, []).append(one)
        rows[kind] += size
    yield from waiting.values()


def _store(run: _Run, spec: ModelSpec, group: Sequence[Made], refused: Callable[[PendingItem, Exception], None], *,
           records: bool) -> Sequence[Made]:
    """Stores a group in one write; the items it did not come to, because the
    pass gave up on the partition. A group the store refuses is written again
    an item at a time, so that what is wrong with one is charged to that one.
    `refused` is told of each failure and may end the pass: everything that
    was written is confirmed first.

    When the partition embeds with another model by now, the items wait for
    that, and the pass, which does not know its target, is done with the partition."""
    partition = group[0][0].partition
    checks = _CHECKING + partition
    ready: list[Made] = []
    waiting: list[PendingItem] = []
    for n, one in enumerate(group):
        if run.patience.gone(checks):
            run.patience.give_up(partition)
            return [*ready, *group[n:]]
        try:
            with run.attempt(checks):
                row = _may_write(run.rag, one, spec, run.tally, records=records)
                if row is not None:
                    ready.append(one)
                    waiting.append(row)
            run.patience.worked(checks)
        except Exception as e:
            refused(one[0], e)
    if not ready:
        return ()
    try:
        with run.attempt(partition):
            _write(run.rag, spec, ready)
    except Exception as e:
        if len(ready) == 1:
            refused(ready[0][0], e)
            return ()
        logger.warning("Vectors of several items were refused together and are written one item at a time: code=%s items=%d",
                       error_code(e), len(ready))
        _count_error("store_group", error_code(e))
        for n, one in enumerate(ready):
            if run.patience.gone(partition):
                return ready[n:]
            _store(run, spec, [one], refused, records=records)
        return ()
    outcomes: list[tuple[PendingItem, bool, Optional[Exception]]] = []
    for one, row in zip(ready, waiting):
        if run.patience.gone(partition):
            break
        try:
            with run.attempt(partition):
                kept = _written(run.rag, one, spec, row, run.now, run.tally)
            outcomes.append((one[0], kept, None))
            if kept:
                run.patience.worked(partition)
        except Exception as e:
            outcomes.append((one[0], False, e))
    stored = [item for item, kept, _ in outcomes if kept]
    if stored and not run.patience.gone(partition):
        drop_outdated(run.rag, run.targets, spec, [one for one, (_, kept, _) in zip(ready, outcomes) if kept])
    if stored and has_left(run.rag, run.targets, partition, spec):
        run.patience.give_up(partition)
        for item in stored:
            queue_item(run.rag, PendingItem(*item.item, item.version, item.mode))
    for item, kept, error in outcomes:
        if error is not None:
            refused(item, error)
        elif kept:
            run.begun.pop(item.item, None)
            run.worked(partition)
    return ready[len(outcomes):]


def _observe_pending(rag: "Rag") -> None:
    try:
        counts = rag.pending.counts(rag.config.sweep_max_items)
    except Exception as e:
        logger.warning("The queue could not be counted: code=%s", type(e).__name__)
        return
    for (mode, state), rows in counts.items():
        metrics.observe(metrics.PENDING_ITEMS, rows, mode=mode, state=state)


# --- the synchronous worker ---------------------------------------------------
class _SyncPass:
    """Embeds pending rows within a budget of chunks, a partition at a time,
    several items a vendor call. An item is never cut by the budget: the first
    one of a partition is embedded whatever its size, as long as there is any
    budget left. Only stored items spend it: an item that always fails takes
    nothing from the ones behind it.

    Of a partition where nothing has worked since its last hold, one item goes
    first: what a store still refuses is not bought for the others. One that
    failed before, or ended a process, goes alone for the same reason.

    Every row's try is counted before its text is read, and given back when it
    ends for a reason that is not the item's."""

    _MOVED = ("items", "dropped", "charged", "not_allowed")
    _LEFT = ("waiting", "failed", "doubted", "behind", "unanswered")

    def __init__(self, run: _Run, budget: float):
        self.run = run
        self.budget = budget
        self.spent = 0
        # The rows the last turn did not come to, for want of budget.
        self.rest: list[PendingItem] = []
        self._careful = False
        # What may be spent when this turn ends, and whether its next item is embedded whatever its size.
        self._until = 0.0
        self._any_size = True

    def done(self) -> bool:
        return self.spent >= self.budget or self.run.stopped()

    def take_turns(self, rows_of: Mapping[str, Sequence[PendingItem]]) -> None:
        """A turn for every partition, of an even share of what is left of the
        budget; then more of them while any is left and something moves. A
        partition that left a row where it was has had its last."""
        turns = deque((partition, rows_of[partition], True) for partition in _in_some_order(rows_of, self.run.now))
        while turns and not self.done():
            partition, rows, first = turns.popleft()
            moved = self.serve(partition, rows, share=(self.budget - self.spent) / (len(turns) + 1), any_size=first)
            if moved and 0 < len(self.rest) < len(rows):
                turns.append((partition, self.rest, False))

    def _counted(self, outcomes: Sequence[str]) -> int:
        return sum(self.run.tally[outcome] for outcome in outcomes)

    def serve(self, partition: str, rows: Sequence[PendingItem], *, share: float = math.inf, any_size: bool = True) -> bool:
        """Whether every row this turn came to has moved; then `rest` holds the others."""
        moved, counted = self._counted(self._MOVED), self._counted(self._MOVED + self._LEFT)
        self._careful = self.run.wary(partition)
        self._until, self._any_size, self.rest = self.spent + min(share, self.budget - self.spent), any_size, []
        try:
            self._partition(partition, rows)
        except _StopPartition:
            self.run.tally["waiting"] += len(rows) - (self._counted(self._MOVED + self._LEFT) - counted)
        except Exception:
            self.run.give_back()
            raise
        self.run.give_back()
        return self._counted(self._MOVED) - moved == len(rows) - len(self.rest)

    def _go_on(self, partition: str) -> None:
        if not self.run.open(partition):
            raise _StopPartition()

    def _left(self, items: int, error: BaseException) -> None:
        self.run.tally["failed"] += items
        logger.warning("Items could not be embedded and stay pending: code=%s items=%d", error_code(error), items)
        _count_error("embed", error_code(error))

    def _refused(self, row: PendingItem, error: BaseException) -> None:
        """One item's failure: its own, its partition's, or nobody's yet."""
        code = error_code(error)
        blame = _blame(error)
        if blame is False:
            self._left(1, error)
            self.run.put_off(row.partition, code)
            raise _StopPartition()
        logger.warning("An item could not be embedded: code=%s", code)
        _count_error("embed", code)
        # It failed before and nothing else is in doubt: something of the partition was stored since.
        if blame or row.retry_at and not self._careful and row.partition not in self.run.doubtful:
            self.run.charge(row, code)
            return
        self.run.doubt(row, code)
        if self._careful:
            raise _StopPartition()

    def _not_stored(self, row: PendingItem, error: BaseException) -> None:
        self.run.paid.add(row.partition)
        self._refused(row, error)

    def _partition(self, partition: str, rows: Sequence[PendingItem]) -> None:
        run = self.run
        if not rows:
            return
        self._go_on(partition)
        rows = run.permitted(partition, rows)
        if not rows:
            return
        target = run.resolve(partition)
        if target is None:
            raise _StopPartition()
        try:
            model = run.model(partition, target)
            size = max(1, model.vendor.limits(model.spec).max_inputs)
            ready = model.vendor.available(model.spec, target.key)
        except _StopPartition:
            raise
        except Exception as e:
            self._left(len(rows), e)
            return
        if not ready:
            raise _StopPartition()
        rows = run.to_buy(partition, model.spec, rows)
        bundle: list[Loaded] = []
        held = 0
        for n, item in enumerate(rows):
            alone = self._careful or item.attempts > 0
            if alone and bundle:
                self._embed(partition, model, bundle)
                bundle, held = [], 0
            if self.spent >= self._until:
                self.rest = list(rows[n:])
                break
            self._go_on(partition)
            try:
                with run.attempt(partition):
                    chunks = _load(run, item, records=True) if run.begin(item) else None
            except Exception as e:
                self._refused(item, e)
                continue
            if chunks is None:
                continue
            if run.rag.progress.waits(item, len(chunks), run.now):
                run.after(item, Hold(run.now))
                run.tally["waiting"] += 1
                continue
            if bundle and (held + len(chunks) > size or self.spent + held + len(chunks) > self._until):
                self._embed(partition, model, bundle)
                bundle, held = [], 0
            if not self._any_size and self.spent + len(chunks) > self._until:
                self.rest = list(rows[n:])
                break
            self._any_size = False
            bundle.append((item, chunks))
            held += len(chunks)
            if alone:
                self._embed(partition, model, bundle)
                bundle, held = [], 0
        if bundle:
            self._embed(partition, model, bundle)

    def _embed(self, partition: str, model: _Model, bundle: Sequence[Loaded]) -> None:
        run = self.run
        self._go_on(partition)
        try:
            with run.attempt(partition):
                embedded = embed_items(run.rag, partition, model, bundle, run.now)
        except Exception as e:
            self._not_embedded(partition, model, bundle, Embedded((), e))
            return
        made = [(item, chunks, of_item) for (item, chunks), of_item in zip(bundle, embedded.vectors)]
        for group in _groups(made, run.rag.config.store_rows):
            # These are paid for: the deadline does not keep them from being stored.
            if run.patience.gone(partition):
                raise _StopPartition()
            before = run.tally["chunks"]
            left = _store(run, model.spec, group, self._not_stored, records=False)
            if run.tally["chunks"] > before:
                self.spent += run.tally["chunks"] - before
                self._careful = False
            if left:
                raise _StopPartition()
        if embedded.error is not None:
            self._not_embedded(partition, model, bundle[len(made):], embedded)

    def _not_embedded(self, partition: str, model: _Model, bundle: Sequence[Loaded], embedded: Embedded) -> None:
        """What becomes of the items a call did not come to, or not to the end of."""
        run, error, first = self.run, embedded.error, bundle[0][0]
        if isinstance(error, OutOfTime):
            run.stop()
            if embedded.lost:
                run.charge(first, CUT_SHORT)
            raise _StopPartition()
        blame = _blame(error)
        if blame or blame is None and not embedded.cut:
            if len(bundle) == 1:
                self._refused(first, error)
                return
            # One item's failure must not hold the others of its call back.
            for one in bundle:
                self._embed(partition, model, [one])
            return
        # Answers of the vendor end what was wrong with it before.
        hold = run.put_off(partition, error_code(error), afresh=embedded.cut or bool(embedded.vectors))
        if isinstance(error, EmbedderUnavailable):
            raise _StopPartition()
        charged = run.tally["charged"]
        if embedded.lost:
            run.charge(first, CUT_SHORT)
        elif embedded.cut and first.state == STATE_PENDING:
            run.after(first, hold)
        self._left(len(bundle), error)
        run.tally["failed"] -= run.tally["charged"] - charged
        raise _StopPartition()


def _embed_report(tally: Counter) -> EmbedReport:
    return EmbedReport(items=tally["items"], chunks=tally["chunks"],
                       waiting=tally["waiting"] + tally["behind"] + tally["unanswered"], passed_over=tally["passed_over"],
                       dropped=tally["dropped"], failed=tally["failed"] + tally["doubted"] + tally["charged"],
                       parked=tally["parked"],
                       not_allowed=tally["not_allowed"])


def embed_pending(rag: "Rag", *, targets: TargetResolver, limit: Optional[int] = None, mode: Optional[str] = None,
                  now: Optional[float] = None, deadline: Optional[float] = None) -> EmbedReport:
    """Embeds due rows of `mode` (sync by default), each partition's oldest
    first, within `limit` chunks. A partition without a target, or whose
    embedder is not available, keeps its rows; one item's failure leaves the
    others alone and is counted against that item."""
    if rag.vectors is None or rag.pending is None:
        return EmbedReport()
    budget = rag.config.embed_pass_chunks if limit is None else int(limit)
    if budget <= 0:
        return EmbedReport()
    run = _Run.of(rag, targets, now, deadline)
    mode = mode or MODE_SYNC
    work = _SyncPass(run, budget)
    with time_limit(run.end.left):
        work.take_turns(_apportion(run, rag.pending.partitions_due(mode), run.open,
                                   lambda partition, most: rag.pending.due(mode, partition, most, now=run.now),
                                   max(budget, rag.config.sweep_max_items)))
    run.conclude()
    return replace(_embed_report(run.tally), stopped=run.stopped())


# --- a job at its vendor ------------------------------------------------------
def _batch_of(rag: "Rag", job: BatchJob) -> Optional[BatchEmbedder]:
    return getattr(rag.vendors.get(job.vendor), "batch", None)


def _keys_for(job: BatchJob, targets: Sequence[EmbedTarget]) -> list[Optional[str]]:
    """The keys of the targets that are of the job's vendor: another vendor's
    key never goes there. The model's id names it, whatever the registry knows
    at the moment."""
    keys: dict[Optional[str], None] = {}
    for target in targets:
        try:
            vendor, _ = split_model_id(target.model_id)
        except UnknownModel:
            continue
        if vendor == job.vendor:
            keys[target.key] = None
    return list(keys)


def cancel_job(rag: "Rag", job: BatchJob, targets: Sequence[EmbedTarget], embedder: Optional[BatchEmbedder] = None) -> None:
    """Asks the job's vendor to stop it; a vendor that refuses is ignored. One
    the vendor never answered for is stopped when it is found and deleted."""
    embedder = embedder or _batch_of(rag, job)
    if embedder is None or not job.answered:
        return
    for key in _keys_for(job, targets) or [None]:
        try:
            embedder.cancel(job, key=key)
            return
        except Exception as e:
            logger.info("A batch job could not be cancelled at the vendor: code=%s", error_code(e))


def discard_job(rag: "Rag", row: JobRow, targets: Sequence[EmbedTarget], now: float,
                embedder: Optional[BatchEmbedder] = None) -> tuple[Optional[str], Mapping[str, float]]:
    """Asks the job's vendor to delete the texts and vectors it holds of it.
    None when nothing of it is left there. Else KEPT, when that may work later,
    or KEY_MISSING, only when it is certain that none of the targets can do it:
    none is of the vendor, or it has said of each for REFUSED_SECONDS that its
    account does not have the job. With it, the row's `refused` from now on."""
    job, refused = row.job, dict(row.refused)
    embedder = embedder or _batch_of(rag, job)
    if embedder is None:
        # Another process may have an adapter for the vendor.
        return KEPT, refused
    marks = {key: key_mark(job.job_id, key) or _NO_KEY for key in _keys_for(job, targets)}
    may_work = False
    for key, mark in marks.items():
        try:
            if embedder.discard(job, key=key):
                return None, refused
        except OutOfTime:
            return KEPT, refused
        except Exception as e:
            logger.warning("A batch job could not be deleted at the vendor: code=%s", error_code(e))
            _count_error("discard", error_code(e))
        if may_work:
            continue
        may_work = _may_have(embedder, job, key)
        if may_work:
            refused.pop(mark, None)
        else:
            refused.setdefault(mark, now)
    certain = not may_work and all(now - refused[mark] >= REFUSED_SECONDS for mark in marks.values())
    return KEY_MISSING if certain else KEPT, refused


def _may_have(embedder: BatchEmbedder, job: BatchJob, key: Optional[str]) -> bool:
    """Whether the key's account has the job, as far as its vendor tells."""
    if key and not job.answered and job.extra.get(EXTRA_ACCOUNT) == key_mark(job.job_id, key):
        return True
    try:
        embedder.status(job, key=key)
    except Exception as e:
        return error_code(e) not in _NOT_OF_THIS_KEY
    return True


def _retention(rag: "Rag", job: BatchJob) -> float:
    """The seconds after which the vendor itself has deleted what it held of a job."""
    limits = getattr(_batch_of(rag, job), "limits", None)
    return (limits.retention_days if limits is not None else BatchLimits.retention_days) * 24 * 3600.0


def _clear_away(rag: "Rag", row: JobRow, targets: Sequence[EmbedTarget], now: float,
                embedder: Optional[BatchEmbedder] = None) -> Optional[str]:
    """The last step of a job, whose results cannot be read after it: the
    vendor deletes what it holds of it, and it is forgotten. Otherwise why
    something may be left there (`discard_job`): the job is kept and `poll`
    comes back to it."""
    age = now - row.job.submitted_at
    # A job that ended while it was filled was never sent: who would send it changes its phase first.
    left, refused = discard_job(rag, row, targets, now, embedder) if row.job.extra else (None, row.refused)
    if row.job.extra and not row.job.answered and age <= SUBMIT_SECONDS:
        # Its submit may still be under way somewhere, with a key that was replaced since: what it is about to leave
        # is in no list yet, and it deletes that itself when it finds the job ended.
        left = KEPT
    if left is None or age > _retention(rag, row.job):
        rag.jobs.finish(row.job.job_id, row.partition)
        return None
    tries = row.tries + 1
    rag.jobs.change(row, replace(row, tries=tries, retry_at=now + _wait(rag.config, tries, WAIT_MAX_SECONDS),
                                 refused=refused))
    if tries == KEPT_AFTER:
        logger.warning("What a vendor holds of a batch job could not be deleted yet: tries=%d", tries)
        metrics.count(metrics.BATCH_JOBS, state=JOB_NOT_DISCARDED, vendor=row.job.vendor)
    return left


def _wanted(rag: "Rag", row: JobRow) -> bool:
    return bool(row.phase != PHASE_ENDED and rag.pending is not None
                and rag.pending.by_job(row.job.job_id, row.partition))


def end_jobs(rag: "Rag", partition: str, targets: Sequence[EmbedTarget], now: float, *,
             unwanted_only: bool = False) -> tuple[int, Counter]:
    """Stops a partition's jobs and has their vendors delete them: how many
    there were, and of how many something may be left, by why (`discard_job`).
    `unwanted_only`: those no item waits for, and one that may still be on its
    way is only counted, since it takes its items one by one."""
    rows = [row for row in rag.jobs.of_partition(partition) if not (unwanted_only and _wanted(rag, row))]
    left: Counter = Counter()
    for row in rows:
        if unwanted_only and row.phase in _ON_ITS_WAY and now - row.job.submitted_at <= SUBMIT_SECONDS:
            left[KEPT] += row.phase == PHASE_SUBMITTING
            continue
        ended = row
        while ended is not None and ended.phase != PHASE_ENDED:
            # A sweep that sends it, or a poll that reads it, may write its row at the same time.
            before, ended = ended, replace(ended, phase=PHASE_ENDED, tries=0, retry_at=0.0)
            if rag.jobs.change(before, ended):
                cancel_job(rag, ended.job, targets)
                metrics.count(metrics.BATCH_JOBS, state=JOB_ABANDONED, vendor=ended.job.vendor)
            else:
                ended = rag.jobs.get(row.job.job_id, partition)
        why = _clear_away(rag, ended, targets, now) if ended is not None else None
        if why is not None:
            left[why] += 1
    if left[KEY_MISSING]:
        logger.warning("No key given can delete batch jobs at their vendor: jobs=%d", left[KEY_MISSING])
        metrics.count(metrics.ADAPTER_ERRORS, left[KEY_MISSING], adapter=ADAPTER, operation="discard", code=KEY_MISSING)
    return len(rows), left


def _end(run: _Run, row: JobRow, outcome: str, embedder: Optional[BatchEmbedder] = None) -> bool:
    """Ends a job whose rows are closed or released. Of calls that race, one ends it and counts it."""
    ended = replace(row, phase=PHASE_ENDED, tries=0, retry_at=0.0)
    if not run.rag.jobs.change(row, ended):
        return False
    metrics.count(metrics.BATCH_JOBS, state=outcome, vendor=row.job.vendor)
    run.tally["undiscarded"] += _clear_away(run.rag, ended, run.targets_of(row.partition), run.now, embedder) is not None
    return True


def _give_back(run: _Run, row: JobRow, outcome: str, embedder: Optional[BatchEmbedder] = None) -> None:
    """Ends a job whose results are not wanted: it is stopped, its rows wait
    again, and the vendor deletes it."""
    job, partition = row.job, row.partition
    cancel_job(run.rag, job, run.targets_of(partition), embedder)
    run.release(job.job_id, partition, job.vendor, Counter(), outcome)
    run.freed.add((partition, job.job_id))
    _end(run, row, outcome, embedder)


def _begin_reading(run: _Run, row: JobRow) -> Optional[JobRow]:
    """The job as one of its tries to be read, counted before it is made: a
    process that ends in it has used one up. None when another call has the job."""
    wait = _wait(run.rag.config, row.tries + 1, FREE_WAIT_MAX_SECONDS)
    begun = replace(row, tries=row.tries + 1, retry_at=run.time() + wait)
    if not run.rag.jobs.change(row, begun):
        return None
    run.jobs[(row.partition, row.job.job_id)] = begun
    return begun


def _stop_reading(run: _Run, begun: JobRow) -> None:
    """The job stays. Only a try that was cut counts for it; what else kept it
    from being read is counted elsewhere."""
    tries = begun.tries if (begun.partition, begun.job.job_id) in run.cut else 0
    row = replace(begun, tries=tries, retry_at=0.0)
    if run.rag.jobs.change(begun, row):
        run.jobs[(row.partition, row.job.job_id)] = row


class _Answers:
    """A job's results put back on the items they are for. A result names an
    input by its custom id, or an item by its group with the chunk's place in
    it (none for an error that is the whole item's). An item is complete once
    every chunk has a vector; one bad result fails it. Results for anything
    else, an earlier text of the item too, are left aside."""

    def __init__(self, job_id: str, loaded: Sequence[Loaded], spec: ModelSpec):
        self._loaded = loaded
        self._dims = spec.dims
        self._inputs: dict[str, tuple[int, int]] = {}
        self._groups: dict[str, int] = {}
        for slot, (item, chunks) in enumerate(loaded):
            mark = made_from(spec, chunks)
            self._groups[group_id(job_id, *item.item, mark)] = slot
            for place, chunk in enumerate(chunks):
                self._inputs[custom_id(job_id, *item.item, mark, chunk.ref.n)] = (slot, place)
        self._parts: dict[int, dict[int, Sequence[float]]] = {}
        self._settled: set[int] = set()
        # item -> why it has no vectors from this job
        self.failed: dict[tuple[str, str, str], str] = {}

    def _find(self, result: BatchResult) -> tuple[Optional[int], Optional[int]]:
        if result.custom_id in self._groups:
            return self._groups[result.custom_id], result.index
        slot, place = self._inputs.get(result.custom_id, (None, None))
        return slot, place if result.index is None else None

    def take(self, result: BatchResult) -> Optional[tuple[PendingItem, list[StoredChunk], list[Sequence[float]]]]:
        """The item this result completes, with its vectors in order.
        EmbeddingError when it fails its item, whose other results are then ignored."""
        slot, place = self._find(result)
        if slot is None or slot in self._settled:
            return None
        item, chunks = self._loaded[slot]
        code = None
        if result.error or result.vector is None:
            known = result.error == INPUT_TOO_LARGE or _HTTP_CODE.fullmatch(result.error or "")
            code = result.error if known else RESULT_FAILED
        elif type(place) is not int or not 0 <= place < len(chunks):
            code = RESULT_MISPLACED
        elif len(result.vector) != self._dims:
            code = WRONG_DIMS
        if code is not None:
            self._settled.add(slot)
            self._parts.pop(slot, None)
            self.failed[item.item] = code
            raise EmbeddingError(code)
        parts = self._parts.setdefault(slot, {})
        parts[place] = result.vector
        if len(parts) < len(chunks):
            return None
        self._settled.add(slot)
        del self._parts[slot]
        return item, chunks, [parts[n] for n in range(len(chunks))]

    def without(self, state: BatchState, *, given_up: bool) -> dict[tuple[str, str, str], str]:
        """The items that got no vectors from the job, each with a code. A
        failed or expired job is itself the reason for one it did not get to."""
        missing = RESULT_MISSING if state == BatchState.COMPLETED else state.value
        out = {item.item: GIVEN_UP if given_up else missing
               for slot, (item, _) in enumerate(self._loaded) if slot not in self._settled}
        for item, code in self.failed.items():
            out[item] = missing if code == RESULT_FAILED and state != BatchState.COMPLETED else code
        return out


def _passed_over(run: _Run, partition: str, items: int) -> int:
    """How many items of a job are passed over at first. The first ones may be
    what the store refuses: where nothing has worked since a failure, every
    poll begins as many items further on as it tries before it gives up."""
    most = run.rag.config.give_up_failures
    if items <= most or not run.wary(partition):
        return 0
    return int(run.now // (run.rag.config.poll_interval_min * 60)) * most % items


def _settle(run: _Run, row: JobRow, model: _Model, embedder: BatchEmbedder, loaded: Sequence[Loaded], state: BatchState, *,
            unread: bool = False) -> bool:
    """Stores what a finished job holds for `loaded`, the rows waiting on it: an
    expired or failed one may hold part of its results, already paid for. An
    item without a vector for every chunk waits again, charged with an attempt
    when the failure is its own.

    When a store is away, a row could not be read (`unread`) or a completed
    job's results could not be, the job stays as it is for a later poll, which
    embeds nothing again. Results no later poll could read either end the job:
    what is not stored goes on synchronously.

    False when the store took items again and others were passed over: the job
    is to be read once more."""
    rag, spec = run.rag, model.spec
    job, partition = row.job, row.partition
    name = (partition, job.job_id)
    answers = _Answers(job.job_id, loaded, spec)
    charged: Counter = Counter()
    doubted: dict[tuple[str, str, str], str] = {}
    tokens: Optional[int] = None
    answered = begun = False
    out_of_time: Optional[OutOfTime] = None
    stored_before = run.tally["items"]
    unreadable: Optional[str] = None
    keep = unread
    passed_over = begin = _passed_over(run, partition, len(loaded))
    # Complete items by kind, until they are enough for one write.
    complete: dict[str, list[Made]] = {}
    rows_of: Counter = Counter()

    def charge_own(item: PendingItem, code: str) -> None:
        after = run.charge(item, code, from_batch=True)
        if after is not None:
            charged[code] += 1
            if code in _NOT_FOR_BATCH:
                run.urgent.append(after)

    def not_stored(item: PendingItem, error: BaseException) -> None:
        code = error_code(error)
        run.tally["errors"] += 1
        logger.warning("A batch result could not be stored: code=%s", code)
        _count_error("store", code)
        if _blame(error):
            # It leaves the job now: one that stays with it is not to find it before the others again.
            charge_own(item, code)
        else:
            doubted[item.item] = code
            run.doubt(item, code)

    def left_out(made: Sequence[Made]) -> None:
        nonlocal keep
        if made:
            keep = True
            answers.failed.update({item.item: GIVEN_UP for item, _, _ in made})

    def store(kind: str) -> None:
        nonlocal begun
        begun = True
        rows_of[kind] = 0
        left_out(_store(run, spec, complete.pop(kind), not_stored, records=True))

    def enough() -> bool:
        """The vendor still holds the results: they can wait for the next call. One write is made after the
        deadline too, or a job whose results take long to arrive would never get on."""
        return run.patience.gone(partition) or begun and run.stopped()

    start = _timer()
    try:
        for result in embedder.results(job, key=model.target.key):
            answered = True
            if result.tokens is not None:
                tokens = (tokens or 0) + result.tokens
            if enough():
                keep = True
                break
            try:
                whole = answers.take(result)
            except EmbeddingError as e:
                run.tally["errors"] += 1
                _count_error("result", e.code)
                continue
            if whole is None:
                continue
            if passed_over:
                passed_over -= 1
                left_out([whole])
                continue
            kind, size = whole[0].kind, len(whole[1])
            if rows_of[kind] and rows_of[kind] + size > rag.config.store_rows:
                store(kind)
            complete.setdefault(kind, []).append(whole)
            rows_of[kind] += size
    except OutOfTime as e:
        run.stop()
        keep, out_of_time = True, e
    except Exception as e:
        unreadable = error_code(e)
        run.patience.failed(_READING + partition, _timer() - start)
        run.tally["errors"] += 1
        logger.warning("A batch job's results could not be read: code=%s", unreadable)
        _count_error("results", unreadable)
        keep = keep or state == BatchState.COMPLETED
    for kind in list(complete):
        if run.patience.gone(partition):
            left_out(complete[kind])
        else:
            store(kind)
    hopeless = unreadable in _NEVER_READABLE or unreadable == NOT_FOUND
    if unreadable in _NEVER_READABLE:
        run.turn_off_batches(spec, unreadable)
    elif unreadable is None and state == BatchState.COMPLETED and out_of_time is None:
        run.batches_work(spec)
    in_doubt = {row.item for row, _ in run.doubtful.get(partition, ())}
    if out_of_time is not None and out_of_time.cut and run.tally["items"] == stored_before and not (
            in_doubt or run.patience.gone(partition)):
        run.cut.add(name)
    # The doubted items that a later success blamed have left the job already.
    blamed = Counter(code for item, code in doubted.items()
                     if item not in in_doubt and item in run.returned and run.returned[item].state != STATE_FAILED)
    run.count_released(blamed, sum(blamed.values()), job.vendor)
    keep = keep or bool(in_doubt)
    if begin and unreadable is None and run.tally["items"] > stored_before and not run.wary(partition):
        run.count_released(charged, sum(charged.values()), job.vendor)
        return False
    if keep and not hopeless:
        if unreadable is None:
            run.kept.add(name)
        else:
            run.ended_unread[name] = unreadable
        run.tally["retry"] += 1
        run.count_released(charged, sum(charged.values()), job.vendor)
        return True
    rows = {item.item: item for item, _ in loaded}
    without = answers.without(state, given_up=run.patience.gone(partition))
    without.update({item: code for item, code in doubted.items() if item in in_doubt})
    handed: Counter = Counter()
    left: Counter = Counter()
    for item, code in without.items():
        if hopeless and code in (RESULT_MISSING, state.value):
            handed[unreadable] += run.hand_over(rows[item])
            continue
        if item in in_doubt or not _of_item(code):
            left[code] += 1
            run.returned[item] = replace(rows[item], state=STATE_PENDING, job_id=None)
            continue
        charge_own(rows[item], code)
    run.count_released(charged + handed, sum(charged.values()) + sum(handed.values()), job.vendor)
    run.release(job.job_id, partition, job.vendor, left, RESULT_MISSING)
    if in_doubt:
        run.paid.add(partition)
        run.doubtful[partition] = [(run.returned.get(row.item, row), code) for row, code in run.doubtful[partition]]
    run.settled.add(name)
    refused = next((code for code in left if code in _KEY_STATUSES), None)
    if refused is not None and run.tally["items"] == stored_before:
        run.put_off(partition, refused)
    run.tally["completed" if state == BatchState.COMPLETED and not hopeless else "failed_jobs"] += 1
    if not _end(run, row, JOB_UNREADABLE if hopeless else state.value, embedder):
        return True
    if answered or state == BatchState.COMPLETED:
        report_usage(rag, partition, spec, tokens, 1, mode=MODE_BATCH)
    if tokens:
        metrics.count(metrics.EMBED_TOKENS, tokens, vendor=spec.vendor, model=spec.name)
    if state == BatchState.COMPLETED:
        metrics.observe(metrics.BATCH_JOB_AGE, max(0.0, run.now - job.submitted_at), vendor=job.vendor)
    return True


def _read(run: _Run, row: JobRow, model: _Model, embedder: BatchEmbedder, state: BatchState) -> None:
    """Reads a job that has come to its end, for the rows that wait on it."""
    rag, job, partition = run.rag, row.job, row.partition
    name = (partition, job.job_id)

    def later() -> None:
        run.kept.add(name)
        run.tally["retry"] += 1

    if row.tries >= rag.config.max_attempts:
        _give_up(run, row, INTERRUPTED)
        return
    begun = _begin_reading(run, row)
    if begun is None:
        later()
        return
    try:
        again = True
        while again:
            waiting = rag.pending.by_job(job.job_id, partition)
            rows = run.permitted(partition, waiting)
            # A row without an answer keeps its job: the results are read again when there is one.
            unread = any(run.answer(partition, item.kind) is None for item in waiting)
            if rows and not run.reachable(partition, model.spec) or unread and not rows:
                later()
                break
            loaded, all_loaded = _load_waiting(run, partition, rows, job.vendor)
            if run.stopped():
                later()
                break
            again = not _settle(run, begun, model, embedder, loaded, state, unread=unread or not all_loaded)
    except Exception:
        _stop_reading(run, begun)
        raise
    if name in run.kept or name in run.ended_unread:
        _stop_reading(run, begun)


def _load_waiting(run: _Run, partition: str, rows: Sequence[PendingItem], vendor: str) -> tuple[list[Loaded], bool]:
    """The chunks of a job's rows, and whether none was left out that a later call could have."""
    loaded: list[Loaded] = []
    complete = True
    for item in rows:
        if run.patience.gone(partition) or run.stopped():
            return loaded, False
        try:
            with run.attempt(partition):
                chunks = _load(run, item, records=False)
        except Exception as e:
            run.tally["errors"] += 1
            _count_error("load", error_code(e))
            if not _blame(e):
                complete = False
            elif run.charge(item, error_code(e), from_batch=True) is not None:
                run.count_released(Counter({error_code(e): 1}), 1, vendor)
            continue
        if chunks is not None:
            loaded.append((item, chunks))
    return loaded, complete


# --- sweep --------------------------------------------------------------------
def _needs_stores(rag: "Rag") -> bool:
    if rag.vectors is None or rag.pending is None:
        return False
    if rag.jobs is None:
        raise ValueError("batch embedding needs a job store")
    return True


def _inputs(job_id: str, loaded: Loaded, spec: ModelSpec) -> list[BatchInput]:
    item, chunks = loaded
    mark = made_from(spec, chunks)
    group = group_id(job_id, *item.item, mark)
    return [BatchInput(custom_id(job_id, *item.item, mark, chunk.ref.n), chunk.text, group) for chunk in chunks]


class _Jobs:
    """A partition's batch rows on their way into jobs of its vendor.

    A job is recorded before its first row is taken, and a row goes under it
    before its text is read. So whatever ends the process, `poll` finds the job
    and the rows it had, counts an attempt for each and has the vendor delete
    what was sent. A row whose work has ended a process before goes into a
    smaller job, in the end into one of its own: the ones beside it are not
    charged for it for long.

    An item is never cut across two jobs. `other_way` collects the rows no job
    can take, or that no job is sent for any more."""

    def __init__(self, run: _Run, partition: str, model: _Model, embedder: BatchEmbedder):
        self._run = run
        self._partition = partition
        self._model = model
        self._embedder = embedder
        self._row: Optional[JobRow] = None
        self._loaded: list[Loaded] = []
        self._taken: list[PendingItem] = []
        self._inputs = self._bytes = 0
        self.oversize: list[PendingItem] = []
        self.other_way: list[PendingItem] = []

    def send(self, rows: Sequence[PendingItem]) -> None:
        rows = sorted(rows, key=lambda row: row.attempts)
        try:
            for n, row in enumerate(rows):
                if self._taken and row.attempts != self._taken[-1].attempts:
                    self._submit()
                while True:
                    self._go_on()
                    if not self._run.jobs_allowed(self._model.spec):
                        self.other_way += rows[n:]
                        self._drop()
                        return
                    if self._take(row):
                        break
                    self._submit()
            self._go_on()
            self._submit()
            self._drop()
        except Exception:
            self._drop()
            raise

    def _go_on(self) -> None:
        if not self._run.open_to_jobs(self._partition):
            raise _StopPartition()

    def _most(self, row: PendingItem) -> int:
        return max(1, self._embedder.limits.max_inputs // 10 ** min(row.attempts, 9))

    def _take(self, row: PendingItem) -> bool:
        """Puts a row into the job, or finds that there is nothing to do for
        it. False when the job has no room for it."""
        run, tally, pending = self._run, self._run.tally, self._run.rag.pending
        if self._loaded and self._inputs >= self._most(row):
            return False
        if self._row is None:
            spec = self._model.spec
            self._row = JobRow(self._partition, BatchJob(spec.vendor, new_job_id(), spec.id, run.time(), 0), PHASE_FILLING)
            run.rag.jobs.put(self._row)
        job_id = self._row.job.job_id
        if not pending.mark_submitted([row], job_id):
            # Another sweep has it, or a later version replaced it.
            tally["dropped"] += 1
            tally["handled"] += 1
            return True
        mine = replace(row, state=STATE_SUBMITTED, job_id=job_id)

        def give_back() -> None:
            pending.put_back(mine, attempts=row.attempts, retry_at=row.retry_at)

        behind = tally["behind"]
        try:
            with run.attempt(self._partition):
                chunks = _load(run, mine, records=True)
        except Exception as e:
            tally["handled"] += 1
            _count_error("load", error_code(e))
            if _blame(e):
                tally["refused"] += 1
                run.charge(mine, error_code(e))
            else:
                tally["failed"] += 1
                give_back()
            return True
        if chunks is None:
            tally["handled"] += 1
            if tally["behind"] > behind:
                give_back()
            return True
        limits = self._embedder.limits
        inputs = _inputs(job_id, (mine, chunks), self._model.spec)
        size = sum(line_bytes(one) for one in inputs)
        if len(inputs) > limits.max_inputs or size > limits.max_bytes:
            give_back()
            self.oversize.append(row)
            return True
        if self._loaded and (self._inputs + len(inputs) > self._most(row) or self._bytes + size > limits.max_bytes):
            give_back()
            return False
        self._loaded.append((mine, chunks))
        self._taken.append(row)
        self._inputs += len(inputs)
        self._bytes += size
        return True

    def _reset(self) -> tuple[Optional[JobRow], list[Loaded], list[PendingItem]]:
        held = self._row, self._loaded, self._taken
        self._row, self._loaded, self._taken, self._inputs, self._bytes = None, [], [], 0, 0
        return held

    def _drop(self) -> None:
        """Gives back the rows of a job that is not sent, and forgets it."""
        row, loaded, _ = self._reset()
        if row is None:
            return
        if loaded:
            self._run.rag.pending.release(row.job.job_id, self._partition)
        self._run.rag.jobs.finish(row.job.job_id, self._partition)

    def _submit(self) -> None:
        if not self._loaded:
            return
        run, model, embedder, partition = self._run, self._model, self._embedder, self._partition
        rag, spec, tally = run.rag, model.spec, run.tally
        job_id = self._row.job.job_id
        # The last thing before the vendor is asked: what ends in an earlier phase has left nothing there.
        row = replace(self._row, phase=PHASE_SUBMITTING, job=replace(
            self._row.job, submitted_at=run.time(), extra={EXTRA_ACCOUNT: key_mark(job_id, model.target.key)}))
        goes = rag.jobs.change(self._row, row)
        _, loaded, taken = self._reset()
        if not goes:
            # A deletion of the partition ended it, or a poll took this process for a dead one.
            rag.pending.release(job_id, partition)
            tally["handled"] += len(taken)
            tally["dropped"] += len(taken)
            return
        stayed = run.job_goes_out(spec)
        try:
            with run.attempt(partition):
                job = embedder.submit([one for item in loaded for one in _inputs(job_id, item, spec)], spec=spec,
                                      key=model.target.key, job_id=job_id)
        except Exception as e:
            code = error_code(e)
            metrics.count(metrics.BATCH_JOBS, state=JOB_SUBMIT_FAILED, vendor=spec.vendor)
            rag.pending.release(job_id, partition)
            if getattr(e, "unsure", True):
                rag.jobs.change(row, replace(row, phase=PHASE_ENDED))
            else:
                rag.jobs.finish(job_id, partition)
            if isinstance(e, OutOfTime):
                run.stop()
                if not e.cut:
                    stayed()
                raise _StopPartition() from None
            if code in _NEVER_READABLE:
                # The endpoint is of no use to anyone: nothing was sent, and nothing should be.
                run.turn_off_batches(spec, code)
                self.other_way += taken
                return
            tally["failed"] += len(taken)
            tally["handled"] += len(taken)
            logger.warning("A batch job could not be submitted; its items stay pending: code=%s items=%d", code, len(taken))
            if _blame(e) is False:
                raise _StopPartition() from None
            return
        sent = JobRow(partition, job, PHASE_SUBMITTED)
        try:
            recorded = rag.jobs.change(row, sent)
        except Exception:
            # The job is in the store as one on its way: a poll finds it by its name if this does not end it.
            cancel_job(rag, job, [model.target], embedder)
            raise
        tally["handled"] += len(taken)
        if not recorded:
            # A deletion of the partition ended it meanwhile, or a poll took this process for a dead one.
            cancel_job(rag, job, [model.target], embedder)
            rag.jobs.put(replace(sent, phase=PHASE_ENDED))
            _clear_away(rag, replace(sent, phase=PHASE_ENDED), [model.target], run.now, embedder)
            tally["dropped"] += len(taken)
            return
        wanted = rag.pending.by_job(job_id, partition)
        if not wanted:
            _give_back(run, sent, JOB_ABANDONED, embedder)
            tally["dropped"] += len(taken)
            return
        tally["jobs"] += 1
        tally["submitted"] += len(wanted)
        tally["dropped"] += len(taken) - len(wanted)
        metrics.count(metrics.BATCH_JOBS, state=JOB_SUBMITTED, vendor=spec.vendor)


def _embed_here(run: _Run, partition: str, rows: Sequence[PendingItem], outcome: str) -> None:
    """Embeds rows no job is sent for in the sweep itself: they would wait for one forever."""
    aside = run.aside()
    _SyncPass(aside, math.inf).serve(partition, rows)
    for one in ("dropped", "waiting", "failed", "behind", "parked", "not_allowed", "unanswered"):
        run.tally[one] += aside.tally[one]
    run.tally["failed"] += aside.tally["doubted"]
    run.tally["refused"] += aside.tally["charged"]
    run.tally[outcome] += aside.tally["items"]
    run.tally["handled"] += len(rows)


def _sweep_rows(run: _Run, partition: str, rows: Sequence[PendingItem]) -> None:
    allowed = run.permitted(partition, rows)
    run.tally["handled"] += len(rows) - len(allowed)
    if not allowed:
        return
    model = run.model(partition, run.resolve(partition))
    allowed = run.to_buy(partition, model.spec, allowed)
    if not allowed:
        return
    embedder = model.vendor.batch if model.spec.batch_capable else None
    if embedder is None:
        _embed_here(run, partition, allowed, "items")
        return
    jobs = _Jobs(run, partition, model, embedder)
    jobs.send(allowed)
    if jobs.oversize:
        _embed_here(run, partition, jobs.oversize, "oversize")
    if jobs.other_way:
        _embed_here(run, partition, jobs.other_way, "items")


def sweep(rag: "Rag", *, targets: TargetResolver, now: Optional[float] = None,
          deadline: Optional[float] = None) -> SweepReport:
    """Submits due batch rows, one job per partition and model within the
    batch embedder's limits, and leaves the jobs to `poll`. What no job is sent
    for is embedded in this call: an item no job can hold, and every item of a
    model without a batch endpoint. A partition without a target or on hold,
    and a job whose submit fails, stay pending."""
    if not _needs_stores(rag):
        return SweepReport()
    run = _Run.of(rag, targets, now, deadline)
    tally = run.tally
    due = 0
    with time_limit(run.end.left):
        for partition, rows in _apportion(run, rag.pending.partitions_due(MODE_BATCH), run.open_to_jobs,
                                          lambda one, most: rag.pending.due(MODE_BATCH, one, most, now=run.now),
                                          rag.config.sweep_max_items).items():
            if run.stopped():
                break
            due += len(rows)
            handled, stopped = tally["handled"], "waiting"
            try:
                _sweep_rows(run, partition, rows)
            except _StopPartition:
                pass
            except Exception as e:
                stopped = "failed"
                logger.warning("A partition's items could not be submitted and stay pending: code=%s", error_code(e))
                _count_error("submit", error_code(e))
            tally[stopped] += len(rows) - (tally["handled"] - handled)
    run.conclude()
    _observe_pending(rag)
    return SweepReport(due=due, jobs=tally["jobs"], submitted=tally["submitted"], oversize=tally["oversize"],
                       stored=tally["items"] + tally["oversize"],
                       waiting=tally["waiting"] + tally["behind"] + tally["unanswered"], passed_over=tally["passed_over"],
                       dropped=tally["dropped"], failed=tally["failed"] + tally["refused"], parked=tally["parked"],
                       not_allowed=tally["not_allowed"], stopped=run.stopped())


# --- poll ---------------------------------------------------------------------
def _poll_row(run: _Run, row: JobRow) -> None:
    if row.phase == PHASE_ENDED:
        if row.retry_at <= run.now:
            run.tally["undiscarded"] += _clear_away(run.rag, row, run.targets_of(row.partition), run.now) is not None
        return
    run.tally["jobs"] += 1
    run.jobs[(row.partition, row.job.job_id)] = row
    if row.phase == PHASE_SUBMITTED:
        _poll_job(run, row)
    elif run.now - row.job.submitted_at > SUBMIT_SECONDS:
        _interrupted(run, row)
    else:
        run.tally["running"] += 1


def _interrupted(run: _Run, row: JobRow) -> None:
    """Ends a job whose process ended while it filled or sent it. Which of its
    items that was, if any, nobody knows: each has used up an attempt."""
    codes: Counter = Counter()
    for item in run.rag.pending.by_job(row.job.job_id, row.partition):
        codes[INTERRUPTED] += run.charge(item, INTERRUPTED, from_batch=True) is not None
    run.count_released(codes, sum(codes.values()), row.job.vendor)
    _give_back(run, row, JOB_ABANDONED)
    run.tally["abandoned"] += 1


def _poll_job(run: _Run, row: JobRow) -> None:
    rag, job, partition = run.rag, row.job, row.partition
    name = (partition, job.job_id)
    target = run.resolve(partition)
    if target is None or not run.open_to_reading(partition) or run.patience.gone(_READING + partition):
        run.tally["waiting"] += 1
        return
    try:
        model = resolve_model(rag, target)
    except UnknownModel:
        if job.model == target.model_id:
            # Its results are paid for. They wait at the vendor, whatever the job's age, until the model is known.
            run.kept.add(name)
        run.tally["waiting"] += 1
        _count_error("poll", MODEL_UNKNOWN)
        return
    embedder = model.vendor.batch
    if embedder is None or job.vendor != model.spec.vendor or job.model not in (model.spec.id, model.spec.name):
        # Its vectors belong to an index the partition no longer searches, or nothing here reads jobs of its
        # vendor any more: the rows go out again on the model the partition has now.
        _give_back(run, row, JOB_MODEL_CHANGED)
        run.tally["failed_jobs"] += 1
        return
    if row.retry_at > run.now:
        # Another call reads it now, or ended with its process while it did.
        run.kept.add(name)
        run.tally["retry"] += 1
        return
    try:
        state = embedder.status(job, key=target.key)
    except Exception as e:
        code = error_code(e)
        if code not in _NEVER_READABLE and code != NOT_FOUND:
            run.unknown[name] = code
            raise
        if code in _NEVER_READABLE:
            run.turn_off_batches(model.spec, code)
        _give_up(run, row, code)
        return
    if state.terminal:
        _read(run, row, model, embedder, state)
    else:
        run.tally["running"] += 1


def _give_up(run: _Run, row: JobRow, code: str) -> None:
    """Ends a job that will never answer; its items go on synchronously."""
    handed = sum(run.hand_over(item) for item in run.rag.pending.by_job(row.job.job_id, row.partition))
    run.count_released(Counter({code: handed}), handed, row.job.vendor)
    _give_back(run, row, JOB_LOST if code == NOT_FOUND else JOB_UNREADABLE)
    run.tally["failed_jobs"] += 1


def _poll_failed(run: _Run, error: BaseException) -> None:
    run.tally["errors"] += 1
    logger.warning("A batch job could not be polled: code=%s", error_code(error))
    _count_error("poll", error_code(error))


def _time_of(rag: "Rag", job: BatchJob) -> float:
    """The seconds a job is given from its submission: its vendor's window and
    what it takes to hand the job over, and at least the cutoff."""
    limits = getattr(_batch_of(rag, job), "limits", None)
    window = limits.completion_window_hours + WINDOW_GRACE_HOURS if limits is not None else 0.0
    return max(rag.config.batch_cutoff_hours, window) * 3600.0


def _calls_work(run: _Run, work: _SyncPass, job: BatchJob, partition: str) -> bool:
    """Whether the items of a job that cannot be read could be embedded by a
    normal call now. The first of them finds out: what refuses it, the key or
    a store, would keep the others from it too, and the job may still be read
    when that is over, for vectors that are paid for already. One that waits
    for the customer's permission says nothing."""
    waiting = False
    for row in run.rag.pending.by_job(job.job_id, partition):
        if work.done() or not run.open(partition):
            return False
        if run.answer(partition, row.kind) is None:
            waiting = True
            continue
        stored = work.run.tally["items"]
        run.tried.append(row)
        if not work.serve(partition, [row]):
            return False
        if work.run.tally["items"] > stored:
            return True
    return not waiting


def _over(run: _Run, work: _SyncPass, name: JobName) -> bool:
    """Whether a job of an earlier call is to be abandoned: one still running,
    when its vendor's time is over; one that cannot be read, at the cutoff, or
    at that time when it may still be running, if normal calls work."""
    rag, row = run.rag, run.jobs[name]
    job = row.job
    if name in run.settled or name in run.freed or name in run.kept or row.phase != PHASE_SUBMITTED:
        return False
    given = rag.config.batch_cutoff_hours * 3600.0 if name in run.ended_unread else _time_of(rag, job)
    if run.now - job.submitted_at <= given:
        return False
    if name in run.ended_unread or name in run.unknown:
        if row.tries >= rag.config.max_attempts:
            return True
        # A row stays with its job while this is found out, so the try is counted for the job.
        begun = _begin_reading(run, row)
        if begun is None:
            return False
        try:
            works = _calls_work(run, work, job, name[0])
        except Exception:
            _stop_reading(run, begun)
            raise
        _stop_reading(run, begun)
        return works
    return run.open_to_reading(name[0]) and not run.patience.gone(_READING + name[0])


def _cutoff(run: _Run) -> EmbedReport:
    """Abandons the jobs whose time is over, with rows or without. Then,
    synchronously and within one budget: the rows a batch cannot help, and
    those queued before the cutoff, whatever their mode, but for the ones in a
    job: it has its own window. Rows under a job the job store does not have,
    or has ended, are given back first.

    A row a batch cannot help that is left over is a synchronous row from now
    on: it is never batched again."""
    rag = run.rag
    before = run.now - rag.config.batch_cutoff_hours * 3600.0
    late = run.aside()
    work = _SyncPass(late, rag.config.embed_pass_chunks)
    for name in list(run.jobs):
        if run.stopped():
            break
        partition = name[0]
        try:
            with run.attempt(partition):
                if not _over(run, work, name):
                    continue
                _give_back(run, run.jobs[name], JOB_ABANDONED)
            run.tally["abandoned"] += 1
        except Exception as e:
            _poll_failed(run, e)

    def in_a_job(name: JobName) -> bool:
        """This call may not have come to the job, or a sweep beside it has sent it since."""
        if name not in run.jobs:
            row = rag.jobs.get(name[1], name[0])
            if row is None or row.phase == PHASE_ENDED:
                return False
            run.jobs[name] = row
        return True

    served = {row.item for row in (*run.urgent, *run.tried)}

    def as_it_is(row: PendingItem) -> Optional[PendingItem]:
        """The row as this call left it; None when it is not to be tried now."""
        if row.item in served:
            return None
        known = run.returned.get(row.item)
        if known is not None and known.version == row.version:
            return known if known.state == STATE_PENDING and known.retry_at <= run.now else None
        if row.state != STATE_SUBMITTED:
            return row
        name = (row.partition, row.job_id)
        if name not in run.freed:
            if name in run.settled or in_a_job(name):
                return None
            run.release(row.job_id, row.partition, None, Counter(), JOB_LOST)
            run.freed.add(name)
        return replace(row, state=STATE_PENDING, job_id=None)

    rows_of = _by_partition(run.urgent)
    if not work.done():
        overdue = _apportion(late, rag.pending.partitions_overdue(before), late.open,
                             lambda partition, most: rag.pending.overdue(before, partition, most, now=run.now),
                             rag.config.sweep_max_items)
        for partition, rows in overdue.items():
            rows_of.setdefault(partition, []).extend(now_is for now_is in map(as_it_is, rows) if now_is is not None)
    work.take_turns(rows_of)
    return _embed_report(late.tally)


def _in_turns(rag: "Rag", now: float, limit: int) -> Iterator[JobRow]:
    """Up to `limit` jobs, one of a partition at a time and its oldest first,
    so that one with many does not keep the others waiting. Ended ones that
    are not due yet are left out."""
    turns = deque(_in_some_order(rag.jobs.partitions(), now))
    waiting: dict[str, deque[JobRow]] = {}
    while turns and limit > 0:
        partition = turns.popleft()
        if partition not in waiting:
            due = (row for row in rag.jobs.of_partition(partition) if row.phase != PHASE_ENDED or row.retry_at <= now)
            waiting[partition] = deque(islice(due, rag.config.partition_max_items))
        if not waiting[partition]:
            continue
        limit -= 1
        yield waiting[partition].popleft()
        turns.append(partition)


def poll(rag: "Rag", *, targets: TargetResolver, former_targets: Optional[FormerTargets] = None,
         now: Optional[float] = None, deadline: Optional[float] = None) -> PollReport:
    """Looks at every job: a finished one's results are stored and what it holds
    no result for goes back to the queue; of one that is ended the vendor is
    asked to delete what it still has. Then the cutoff: what was queued more
    than `batch_cutoff_hours` ago and is in no running job is embedded
    synchronously.

    `former_targets` is asked for a partition with a job to end or to delete:
    one at another vendor or of another account than the present target's is
    deleted with a key of those. Nothing else is done with them."""
    if not _needs_stores(rag):
        return PollReport()
    run = _Run.of(rag, targets, now, deadline, former_targets)
    with time_limit(run.end.left):
        for row in _in_turns(rag, run.now, rag.config.sweep_max_items):
            if run.stopped():
                break
            try:
                with run.attempt(_READING + row.partition):
                    _poll_row(run, row)
            except OutOfTime:
                run.stop()
                run.tally["waiting"] += 1
            except Exception as e:
                _poll_failed(run, e)
        overdue = _cutoff(run)
    run.conclude()
    _observe_pending(rag)
    tally = run.tally
    return PollReport(jobs=tally["jobs"], completed=tally["completed"], failed=tally["failed_jobs"],
                      running=tally["running"], waiting=tally["waiting"], retry=tally["retry"], errors=tally["errors"],
                      abandoned=tally["abandoned"], stored=tally["items"], released=tally["released"],
                      dropped=tally["dropped"], parked=tally["parked"], not_allowed=tally["not_allowed"],
                      undiscarded=tally["undiscarded"], stopped=run.stopped(), overdue=overdue)
