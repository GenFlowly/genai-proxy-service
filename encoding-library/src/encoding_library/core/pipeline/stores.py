"""What the write pipeline remembers between an item's save and its vectors."""
from dataclasses import dataclass, field
from typing import Mapping, Optional, Protocol, Sequence

from encoding_library.core.embed.protocol import BatchJob

STATE_PENDING = "pending"
STATE_SUBMITTED = "submitted"
STATE_FAILED = "failed"

PHASE_FILLING = "filling"
PHASE_SUBMITTING = "submitting"
PHASE_SUBMITTED = "submitted"
PHASE_ENDED = "ended"


@dataclass(frozen=True)
class PendingItem:
    """An item whose chunks are in the text index and whose vectors are not
    made yet. One row per (partition, kind, key): a later version replaces it.

    `attempts` are the tries that failed for a reason of the item's own, and
    the one under way; the row is not tried before `retry_at`. A failed row has
    used its attempts up: nothing tries it again, it stays to be seen until the
    item is saved again or deleted."""
    partition: str
    kind: str
    key: str
    version: int
    mode: str
    state: str = STATE_PENDING
    queued_at: float = 0.0
    job_id: Optional[str] = None
    attempts: int = 0
    retry_at: float = 0.0

    @property
    def item(self) -> tuple[str, str, str]:
        return (self.partition, self.kind, self.key)


@dataclass(frozen=True)
class Hold:
    """A partition for which something does not work now, for a reason that is
    no item's: its key, its vendor, its vector store. What the reason concerns
    is not tried before `until`; `waits` holds came one after another. `code`
    is the reason, a stable word."""
    until: float
    waits: int = 1
    code: str = ""


@dataclass(frozen=True)
class JobRow:
    """A batch job, from before it is sent until its vendor holds nothing of
    it; `job.job_id` is ours from the start.

    filling      takes its items; nothing of it was sent, and `job.extra` is empty
    submitting   on its way: the vendor may have it, and has not answered yet (`job.answered`)
    submitted    at the vendor, its results not stored yet
    ended        nobody waits for it any more; what the vendor holds is to be deleted

    `tries` are those of the present phase that did not come to an end, of
    reading the results or of deleting them. The next one is not made before
    `retry_at`. `refused`: the keys whose account does not have the job, as its
    vendor says, by their mark (`ids.key_mark`), and since when it has said so
    each time."""
    partition: str
    job: BatchJob
    phase: str = PHASE_SUBMITTING
    tries: int = 0
    retry_at: float = 0.0
    refused: Mapping[str, float] = field(default_factory=dict)


class PendingStore(Protocol):
    def upsert(self, item: PendingItem) -> bool:
        """Queues the item as pending, with no attempts used. An equal or older
        version than the stored one changes nothing (False), but for a failed
        row at the same version, which the save queues again; a newer version
        replaces the row whatever its state."""

    def partitions_due(self, mode: str) -> list[str]:
        """The partitions with a pending item of a mode, one that is not to be tried yet too."""

    def due(self, mode: str, partition: str, limit: int, *, now: Optional[float] = None) -> list[PendingItem]:
        """The partition's pending items of a mode, oldest first: none whose
        `retry_at` is after `now` (the store's clock when not given)."""

    def partitions_overdue(self, queued_before: float) -> list[str]:
        """The partitions with a pending or submitted item queued before the given time."""

    def overdue(self, queued_before: float, partition: str, limit: int, *, now: Optional[float] = None) -> list[PendingItem]:
        """The partition's pending items, then its submitted ones, queued
        before the given time: the oldest of each first, with the same
        exception as `due`."""

    def put_back(self, row: PendingItem, *, attempts: int, retry_at: float, mode: Optional[str] = None,
                 state: str = STATE_PENDING) -> bool:
        """The row leaves its job and waits until `retry_at` (or, in
        STATE_FAILED, for good), its mode changed when one is given. Only while
        it is as `row` says (version, job, attempts) and not failed: of calls
        that race over one failure, one counts it."""

    def mark_submitted(self, items: Sequence[PendingItem], job_id: str) -> int:
        """Items still pending at the given version move to submitted under
        the job; the number that moved. One item is moved by one call only."""

    def by_job(self, job_id: str, partition: str) -> list[PendingItem]:
        """The partition's items submitted under the job, as last written."""

    def release(self, job_id: str, partition: str) -> int:
        """The partition's items submitted under the job go back to pending."""

    def close(self, partition: str, kind: str, key: str, version: int) -> bool:
        """Removes the row when it is still at `version`."""

    def settle(self, row: PendingItem) -> bool:
        """Removes the row of an item whose vectors are stored, whatever job
        or try it is in by now, only while it is the one queued then: of
        `row`'s version and `queued_at`. One that was cancelled and queued
        again since waits for vectors of its own."""

    def cancel(self, partition: str, kind: str, key: str) -> bool: ...

    def cancel_partition(self, partition: str, kind: Optional[str] = None) -> int:
        """Removes every row of the partition, and its hold; or those of one
        kind, and the hold stays. The number of rows."""

    def get(self, partition: str, kind: str, key: str) -> Optional[PendingItem]:
        """The item's row as last written, whatever its state."""

    def of_kind(self, partition: str, kind: str) -> list[PendingItem]:
        """The partition's rows of a kind as last written, whatever their state."""

    def counts(self, most: Optional[int] = None) -> dict[tuple[str, str], int]:
        """Rows by (mode, state), each counted up to `most`."""

    def hold(self, partition: str, hold: Optional[Hold]) -> None:
        """Puts the partition on hold, or ends its hold with None."""

    def held(self, partition: str) -> Optional[Hold]:
        """The partition's hold, over or not, until it is ended."""


class JobStore(Protocol):
    def put(self, row: JobRow) -> None:
        """Records a job, in place of what is there under its id."""

    def change(self, row: JobRow, new: JobRow) -> bool:
        """Records `new` in place of `row`, only while the job is still in
        `row`'s phase with its number of tries: of calls that race, one wins."""

    def get(self, job_id: str, partition: str) -> Optional[JobRow]:
        """The partition's job as last written."""

    def of_partition(self, partition: str) -> list[JobRow]:
        """The partition's jobs, whatever their phase, oldest first, as last written."""

    def partitions(self) -> list[str]:
        """The partitions that have a job."""

    def finish(self, job_id: str, partition: str) -> bool:
        """Forgets the partition's job. True for the one call that removed it."""
