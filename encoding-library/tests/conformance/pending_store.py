"""What every PendingStore and JobStore adapter does, held to MemoryPending
and MemoryJobs. Mix a class into a unittest.TestCase that makes the store."""
import threading
from dataclasses import replace

from conformance.named import OverAnAdapter
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.embed.protocol import BatchJob
from encoding_library.core.pipeline.stores import (
    PHASE_ENDED, PHASE_SUBMITTED, PHASE_SUBMITTING, STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, Hold, JobRow, PendingItem,
)

KIND = "memory"
START = 1_700_000_000.0


class Clock:
    def __init__(self, at: float = START):
        self.at = at

    def __call__(self) -> float:
        return self.at

    def advance(self, seconds: float) -> float:
        self.at += seconds
        return self.at


def row(partition, key, version=1, mode=MODE_BATCH, *, kind=KIND, state=STATE_PENDING, queued_at=0.0, job_id=None,
        attempts=0, retry_at=0.0):
    return PendingItem(partition, kind, key, version, mode, state, queued_at, job_id, attempts, retry_at)


class PendingStoreConformance(OverAnAdapter):
    def make_pending(self, clock):
        """A new, empty PendingStore that stamps rows with `clock()`."""
        raise NotImplementedError

    def made(self):
        return self.store

    def setUp(self):
        super().setUp()
        self.clock = Clock()
        self.store = self.make_pending(self.clock)

    def queue(self, partition, key, version=1, mode=MODE_BATCH, *, kind=KIND, later=1.0) -> PendingItem:
        """Queues an item a second after the one before it."""
        self.clock.advance(later)
        self.assertTrue(self.store.upsert(row(partition, key, version, mode, kind=kind)))
        return row(partition, key, version, mode, kind=kind, queued_at=self.clock())

    def due(self, mode, limit, *, now=None) -> list[PendingItem]:
        """What is due in all partitions, oldest first."""
        rows = [one for partition in self.store.partitions_due(mode)
                for one in self.store.due(mode, partition, limit, now=now)]
        return sorted(rows, key=lambda one: (one.queued_at, one.item))[:limit]

    def overdue(self, before, limit, *, now=None) -> list[PendingItem]:
        rows = [one for partition in self.store.partitions_overdue(before)
                for one in self.store.overdue(before, partition, limit, now=now)]
        return sorted(rows, key=lambda one: (one.queued_at, one.item))[:limit]

    def every(self) -> list[PendingItem]:
        """Every row but the failed ones, whenever they are to be tried."""
        return self.overdue(self.clock() + 1_000_000.0, 1000, now=self.clock() + 1_000_000.0)

    # --- upsert --------------------------------------------------------------
    def test_upsert_queues_a_pending_row_stamped_by_the_clock(self):
        self.assertEqual(self.due(MODE_BATCH, 10), [])
        queued = self.queue("A", "k1", 3)
        self.assertEqual(self.due(MODE_BATCH, 10), [queued])
        self.assertEqual(queued.item, ("A", KIND, "k1"))
        self.assertEqual((queued.state, queued.job_id, queued.queued_at), (STATE_PENDING, None, START + 1.0))

    def test_upsert_keeps_a_queued_time_it_is_given(self):
        self.assertTrue(self.store.upsert(row("A", "k1", queued_at=42.5)))
        self.assertEqual(self.due(MODE_BATCH, 10), [row("A", "k1", queued_at=42.5)])

    def test_upsert_always_queues_as_pending_whatever_the_item_says(self):
        self.assertTrue(self.store.upsert(row("A", "k1", state=STATE_SUBMITTED, job_id="job-9", queued_at=7.0)))
        self.assertEqual(self.every(), [row("A", "k1", queued_at=7.0)])
        self.assertEqual(self.store.by_job("job-9", "A"), [])

    def test_an_equal_or_older_version_changes_nothing_while_pending(self):
        queued = self.queue("A", "k1", 5, MODE_BATCH)
        self.clock.advance(60)
        for version in (5, 4, 0):
            self.assertFalse(self.store.upsert(row("A", "k1", version, MODE_SYNC)))
        self.assertEqual(self.every(), [queued])

    def test_an_equal_or_older_version_changes_nothing_while_submitted(self):
        queued = self.queue("A", "k1", 5)
        self.assertEqual(self.store.mark_submitted([queued], "job-1"), 1)
        self.clock.advance(60)
        for version in (5, 4):
            self.assertFalse(self.store.upsert(row("A", "k1", version, MODE_SYNC)))
        submitted = row("A", "k1", 5, state=STATE_SUBMITTED, queued_at=queued.queued_at, job_id="job-1")
        self.assertEqual(self.every(), [submitted])
        self.assertEqual(self.store.by_job("job-1", "A"), [submitted])

    def test_a_newer_version_replaces_a_pending_row(self):
        self.queue("A", "k1", 1, MODE_BATCH)
        newer = self.queue("A", "k1", 2, MODE_SYNC, later=30.0)
        self.assertEqual(self.every(), [newer])
        self.assertEqual(self.due(MODE_BATCH, 10), [])
        self.assertEqual(self.due(MODE_SYNC, 10), [newer])
        self.assertEqual(self.store.counts(), {(MODE_SYNC, STATE_PENDING): 1})

    def test_a_newer_version_replaces_a_submitted_row_and_leaves_its_job(self):
        first = self.queue("A", "k1", 1)
        other = self.queue("A", "k2", 1)
        self.store.mark_submitted([first, other], "job-1")
        newer = self.queue("A", "k1", 2, later=30.0)
        self.assertEqual(self.due(MODE_BATCH, 10), [newer])
        self.assertEqual([r.key for r in self.store.by_job("job-1", "A")], ["k2"])
        self.assertEqual(self.store.release("job-1", "A"), 1)
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_PENDING): 2})

    def test_versions_as_large_as_a_timestamp_in_microseconds_keep_their_order(self):
        big = 1_735_000_000_123_456
        self.queue("A", "k1", big)
        self.assertFalse(self.store.upsert(row("A", "k1", big - 1)))
        self.assertTrue(self.store.upsert(row("A", "k1", big + 1)))
        self.assertEqual([r.version for r in self.every()], [big + 1])
        (stored,) = self.every()
        self.assertFalse(self.store.settle(replace(stored, version=big)))
        self.assertFalse(self.store.close("A", KIND, "k1", big))
        self.assertTrue(self.store.close("A", KIND, "k1", big + 1))

    def test_keys_with_separators_and_other_scripts_are_kept_whole(self):
        keys = ["conv#1|msg:2", "a#b", "a", "path/to file.md", "ключ-π", "k%1?x=y&z"]
        queued = [self.queue("CU#1", key) for key in keys]
        self.assertEqual(self.due(MODE_BATCH, 10), queued)
        self.assertTrue(self.store.close("CU#1", KIND, "a#b", 1))
        self.assertEqual(sorted(r.key for r in self.every()), sorted(k for k in keys if k != "a#b"))

    def test_the_same_key_under_two_kinds_is_two_rows(self):
        instruction = self.queue("A", "k1", 1, kind="instruction")
        memory = self.queue("A", "k1", 9, kind="memory")
        self.assertEqual(self.every(), [instruction, memory])
        self.assertTrue(self.store.cancel("A", "instruction", "k1"))
        self.assertEqual(self.every(), [memory])

    # --- due and overdue -----------------------------------------------------
    def test_due_lists_pending_rows_of_the_mode_oldest_first(self):
        third = self.queue("A", "k3", later=30.0)
        self.clock.advance(-20.0)
        first = self.queue("B", "k1", later=-5.0)
        self.clock.advance(5.0)
        second = self.queue("A", "k2")
        sync = self.queue("A", "s1", mode=MODE_SYNC)
        self.assertEqual(self.due(MODE_BATCH, 10), [first, second, third])
        self.assertEqual(self.due(MODE_SYNC, 10), [sync])
        self.assertEqual(self.due(MODE_BATCH, 2), [first, second])
        self.assertEqual(self.due(MODE_BATCH, 0), [])
        self.assertEqual(self.due("later", 10), [])

    def test_due_leaves_submitted_rows_out(self):
        first = self.queue("A", "k1")
        second = self.queue("A", "k2")
        self.store.mark_submitted([first], "job-1")
        self.assertEqual(self.due(MODE_BATCH, 10), [second])

    def test_rows_queued_at_the_same_moment_come_in_item_order(self):
        for partition, key in (("B", "k1"), ("A", "k2"), ("A", "k1")):
            self.store.upsert(row(partition, key, queued_at=START))
        self.assertEqual([r.item for r in self.due(MODE_BATCH, 10)],
                         [("A", KIND, "k1"), ("A", KIND, "k2"), ("B", KIND, "k1")])

    def test_overdue_lists_rows_of_every_mode_and_state_queued_before_the_time(self):
        old_batch = self.queue("A", "k1")
        old_sync = self.queue("A", "k2", mode=MODE_SYNC)
        old_submitted = self.queue("B", "k3")
        self.store.mark_submitted([old_submitted], "job-1")
        edge = self.queue("A", "k4", later=100.0)
        self.queue("A", "k5")
        found = self.overdue(edge.queued_at, 10)
        self.assertEqual([r.key for r in found], ["k1", "k2", "k3"])
        self.assertEqual(found[0], old_batch)
        self.assertEqual(found[1], old_sync)
        self.assertEqual((found[2].state, found[2].job_id), (STATE_SUBMITTED, "job-1"))
        self.assertEqual([r.key for r in self.overdue(edge.queued_at, 2)], ["k1", "k2"])
        self.assertEqual(self.overdue(old_batch.queued_at, 10), [])
        self.assertEqual(self.overdue(edge.queued_at, 0), [])

    def test_a_partitions_rows_are_listed_without_any_other(self):
        rows = {}
        for n in range(3):
            for partition in ("A", "AA", "it's \"B\"", "A~", "A 1", "A\x1f0", "A\x1e1", "ключ"):
                rows.setdefault(partition, []).append(self.queue(partition, f"k{n}"))
        later = self.clock() + 1.0
        self.assertEqual(self.store.partitions_due(MODE_BATCH), sorted(rows))
        self.assertEqual(self.store.partitions_overdue(later), sorted(rows))
        for partition, mine in rows.items():
            self.assertEqual(self.store.due(MODE_BATCH, partition, 10), mine)
            self.assertEqual(self.store.due(MODE_BATCH, partition, 2), mine[:2])
            self.assertEqual(self.store.overdue(later, partition, 10), mine)
            self.assertEqual(self.store.overdue(mine[2].queued_at, partition, 10), mine[:2])
        self.assertEqual(self.store.due(MODE_BATCH, "B", 10), [])
        self.assertEqual(self.store.overdue(later, "", 10), [])

    def test_the_partitions_are_those_with_a_row_of_the_kind_asked_for(self):
        self.queue("A", "k1")
        self.queue("B", "k1", mode=MODE_SYNC)
        in_job = self.queue("C", "k1")
        parked = self.queue("D", "k1")
        self.store.mark_submitted([in_job], "job-1")
        self.store.put_back(parked, attempts=1, retry_at=0.0, state=STATE_FAILED)
        self.store.hold("E", Hold(START))
        late = self.queue("F", "k1", later=100.0)
        self.assertEqual(self.store.partitions_due(MODE_BATCH), ["A", "F"])
        self.assertEqual(self.store.partitions_due(MODE_SYNC), ["B"])
        self.assertEqual(self.store.partitions_overdue(late.queued_at), ["A", "B", "C"])
        self.assertEqual(self.store.partitions_overdue(late.queued_at + 1.0), ["A", "B", "C", "F"])
        self.assertEqual(self.store.partitions_overdue(START), [])

    def test_a_partition_whose_rows_wait_is_among_the_partitions_and_has_none_due(self):
        queued = self.queue("A", "k1")
        self.store.put_back(queued, attempts=1, retry_at=self.clock() + 10.0)
        self.assertEqual(self.store.partitions_due(MODE_BATCH), ["A"])
        self.assertEqual(self.store.due(MODE_BATCH, "A", 10), [])

    def test_more_partitions_and_rows_than_a_page_are_all_listed(self):
        names = [f"P{n:03}" for n in range(130)]
        for name in names:
            self.queue(name, "k1")
        for n in range(150):
            self.queue("P064", f"more{n:03}")
        self.assertEqual(self.store.partitions_due(MODE_BATCH), names)
        self.assertEqual(self.store.partitions_overdue(START + 65.5), names[:65])
        self.assertEqual(len(self.store.due(MODE_BATCH, "P064", 1000)), 151)

    def test_an_overdue_row_in_a_job_comes_behind_the_ones_in_none(self):
        rows = [self.queue("A", f"k{n}") for n in range(4)]
        self.store.mark_submitted(rows[:2], "job-1")
        self.assertEqual([r.key for r in self.store.overdue(self.clock() + 1.0, "A", 10)], ["k2", "k3", "k0", "k1"])
        self.assertEqual([r.key for r in self.store.overdue(self.clock() + 1.0, "A", 3)], ["k2", "k3", "k0"])

    # --- jobs ----------------------------------------------------------------
    def test_mark_submitted_moves_pending_rows_still_at_the_version(self):
        first = self.queue("A", "k1", 1)
        second = self.queue("A", "k2", 4)
        stale = row("A", "k2", 3)
        unknown = row("A", "nowhere", 1)
        self.assertEqual(self.store.mark_submitted([first, stale, unknown], "job-1"), 1)
        self.assertEqual(self.store.by_job("job-1", "A"),
                         [row("A", "k1", 1, state=STATE_SUBMITTED, queued_at=first.queued_at, job_id="job-1")])
        self.assertEqual(self.due(MODE_BATCH, 10), [second])
        self.assertEqual(self.store.mark_submitted([], "job-2"), 0)

    def test_mark_submitted_leaves_a_row_another_job_holds(self):
        first = self.queue("A", "k1")
        self.assertEqual(self.store.mark_submitted([first], "job-1"), 1)
        self.assertEqual(self.store.mark_submitted([first], "job-2"), 0)
        self.assertEqual([r.job_id for r in self.every()], ["job-1"])
        self.assertEqual(self.store.by_job("job-2", "A"), [])

    def test_by_job_lists_the_jobs_rows_in_item_order(self):
        rows = [self.queue("A", key) for key in ("k3", "k2", "k1", "k9")]
        self.store.mark_submitted(rows[:3], "job-1")
        self.store.mark_submitted(rows[3:], "job-2")
        self.assertEqual([r.key for r in self.store.by_job("job-1", "A")], ["k1", "k2", "k3"])
        self.assertEqual([r.key for r in self.store.by_job("job-2", "A")], ["k9"])
        self.assertEqual(self.store.by_job("job-3", "A"), [])

    def test_release_gives_a_jobs_rows_back_as_they_were_queued(self):
        first = self.queue("A", "k1")
        second = self.queue("A", "k2", mode=MODE_SYNC)
        third = self.queue("A", "k3")
        self.store.mark_submitted([first, second], "job-1")
        self.store.mark_submitted([third], "job-2")
        self.assertEqual(self.store.release("job-1", "A"), 2)
        self.assertEqual(self.store.by_job("job-1", "A"), [])
        self.assertEqual(self.due(MODE_BATCH, 10), [first])
        self.assertEqual(self.due(MODE_SYNC, 10), [second])
        self.assertEqual([r.key for r in self.store.by_job("job-2", "A")], ["k3"])
        self.assertEqual(self.store.release("job-1", "A"), 0)
        self.assertEqual(self.store.release("job-9", "A"), 0)
        self.assertEqual(self.store.mark_submitted([first], "job-3"), 1)

    def test_a_jobs_rows_are_read_and_released_for_their_own_partition_only(self):
        mine = self.queue("A", "k1")
        theirs = self.queue("B", "k2")
        self.store.mark_submitted([mine, theirs], "job-1")
        self.assertEqual([r.item for r in self.store.by_job("job-1", "A")], [("A", KIND, "k1")])
        self.assertEqual([r.item for r in self.store.by_job("job-1", "B")], [("B", KIND, "k2")])
        self.assertEqual(self.store.by_job("job-1", "C"), [])
        self.assertEqual(self.store.release("job-1", "C"), 0)
        self.assertEqual(self.store.release("job-1", "A"), 1)
        self.assertEqual(self.due(MODE_BATCH, 10), [mine])
        self.assertEqual([r.key for r in self.store.by_job("job-1", "B")], ["k2"])

    # --- attempts, waiting and parking ---------------------------------------
    def test_a_row_put_back_waits_until_its_time(self):
        first = self.queue("A", "k1")
        second = self.queue("A", "k2")
        until = self.clock() + 600.0
        self.assertIs(self.store.put_back(first, attempts=1, retry_at=until), True)
        waiting = row("A", "k1", queued_at=first.queued_at, attempts=1, retry_at=until)
        self.assertEqual(self.every(), [waiting, second])
        self.assertEqual(self.due(MODE_BATCH, 10), [second])
        self.assertEqual(self.due(MODE_BATCH, 1), [second])
        self.assertEqual(self.overdue(self.clock() + 1.0, 10), [second])
        self.assertEqual(self.due(MODE_BATCH, 10, now=until - 0.5), [second])
        self.assertEqual(self.due(MODE_BATCH, 10, now=until), [waiting, second])
        self.assertEqual(self.overdue(self.clock() + 1.0, 1, now=until), [waiting])
        self.clock.advance(600.0)
        self.assertEqual(self.due(MODE_BATCH, 10), [waiting, second])
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_PENDING): 2})

    def test_a_row_put_back_leaves_its_job_and_may_change_its_mode(self):
        queued = self.queue("A", "k1")
        self.store.mark_submitted([queued], "job-1")
        (submitted,) = self.store.by_job("job-1", "A")
        self.assertIs(self.store.put_back(submitted, attempts=1, retry_at=7.5, mode=MODE_SYNC), True)
        self.assertEqual(self.store.by_job("job-1", "A"), [])
        self.assertEqual(self.store.release("job-1", "A"), 0)
        self.assertEqual(self.due(MODE_BATCH, 10), [])
        self.assertEqual(self.due(MODE_SYNC, 10),
                         [row("A", "k1", mode=MODE_SYNC, queued_at=queued.queued_at, attempts=1, retry_at=7.5)])
        self.assertEqual(self.store.counts(), {(MODE_SYNC, STATE_PENDING): 1})

    def test_attempts_and_the_wait_stay_with_the_row_through_a_job(self):
        queued = self.queue("A", "k1")
        self.store.put_back(queued, attempts=3, retry_at=9.0)
        (waiting,) = self.due(MODE_BATCH, 10)
        self.store.mark_submitted([waiting], "job-1")
        (submitted,) = self.store.by_job("job-1", "A")
        self.assertEqual((submitted.attempts, submitted.retry_at, submitted.job_id), (3, 9.0, "job-1"))
        self.store.release("job-1", "A")
        self.assertEqual(self.due(MODE_BATCH, 10), [waiting])

    def test_a_row_is_put_back_only_while_it_is_as_it_was_read(self):
        queued = self.queue("A", "k1", 5)
        for stale in (row("A", "k1", 4), row("A", "k1", 6), row("A", "k1", 5, attempts=1),
                      row("A", "k1", 5, job_id="job-1"), row("B", "k1", 5), row("A", "k2", 5)):
            self.assertIs(self.store.put_back(stale, attempts=9, retry_at=9.0), False)
        self.assertEqual(self.every(), [queued])
        self.store.mark_submitted([queued], "job-1")
        self.assertIs(self.store.put_back(queued, attempts=9, retry_at=9.0), False)
        (submitted,) = self.store.by_job("job-1", "A")
        self.assertIs(self.store.put_back(submitted, attempts=1, retry_at=0.0), True)
        self.assertIs(self.store.put_back(submitted, attempts=1, retry_at=0.0), False)
        self.assertEqual([r.attempts for r in self.every()], [1])

    def park(self, key="k1", version=1, mode=MODE_BATCH) -> PendingItem:
        queued = self.queue("A", key, version, mode)
        self.assertIs(self.store.put_back(queued, attempts=8, retry_at=0.0, state=STATE_FAILED), True)
        return queued

    def test_a_failed_row_is_counted_and_never_listed(self):
        self.park("k1")
        self.park("k2", mode=MODE_SYNC)
        waiting = self.queue("A", "k3")
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_FAILED): 1, (MODE_SYNC, STATE_FAILED): 1,
                                               (MODE_BATCH, STATE_PENDING): 1})
        self.assertEqual(self.every(), [waiting])
        self.assertEqual(self.due(MODE_BATCH, 10), [waiting])
        self.assertEqual(self.due(MODE_SYNC, 10), [])

    def test_a_failed_row_is_not_submitted_nor_put_back(self):
        queued = self.park()
        failed = row("A", "k1", queued_at=queued.queued_at, attempts=8)
        self.assertEqual(self.store.mark_submitted([failed], "job-1"), 0)
        self.assertIs(self.store.put_back(failed, attempts=0, retry_at=0.0), False)
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_FAILED): 1})

    def test_a_save_of_the_same_or_a_newer_version_starts_a_failed_row_afresh(self):
        for version in (5, 6):
            self.park(version=5)
            self.assertFalse(self.store.upsert(row("A", "k1", 4)))
            self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_FAILED): 1})
            afresh = self.queue("A", "k1", version)
            self.assertEqual(self.every(), [afresh])
            self.assertEqual((afresh.attempts, afresh.retry_at), (0, 0.0))
            self.assertTrue(self.store.close("A", KIND, "k1", version))

    def test_a_newer_version_forgets_the_attempts_of_the_older(self):
        queued = self.queue("A", "k1", 1)
        self.store.put_back(queued, attempts=5, retry_at=self.clock() + 900.0)
        newer = self.queue("A", "k1", 2)
        self.assertEqual(self.due(MODE_BATCH, 10), [newer])

    def test_a_failed_row_is_closed_and_cancelled_like_any_other(self):
        self.park("k1", 3)
        self.assertFalse(self.store.close("A", KIND, "k1", 2))
        self.assertTrue(self.store.close("A", KIND, "k1", 3))
        self.park("k2")
        self.assertTrue(self.store.cancel("A", KIND, "k2"))
        self.park("k3")
        self.assertEqual(self.store.cancel_partition("A"), 1)
        self.assertEqual(self.store.counts(), {})

    # --- a kind's rows -------------------------------------------------------
    def test_of_kind_lists_every_row_of_that_partition_and_kind_only(self):
        self.park("k3")
        waiting, sent = self.queue("A", "k1"), self.queue("A", "k2", 4)
        self.store.mark_submitted([sent], "job-1")
        for partition, kind in (("B", KIND), ("AA", KIND), ("A", KIND + "s"), ("A", KIND[:-1])):
            self.queue(partition, "other", kind=kind)
        self.store.hold("A", Hold(START, 1))
        rows = {one.key: one for one in self.store.of_kind("A", KIND)}
        self.assertEqual({key: (one.version, one.state) for key, one in rows.items()},
                         {"k1": (1, STATE_PENDING), "k2": (4, STATE_SUBMITTED), "k3": (1, STATE_FAILED)})
        self.assertEqual(rows["k1"], waiting)
        self.assertEqual((rows["k2"], rows["k2"].job_id), (self.store.get("A", KIND, "k2"), "job-1"))
        self.assertEqual((self.store.of_kind("C", KIND), self.store.of_kind("A", "unheard")), ([], []))

    # --- holds ---------------------------------------------------------------
    def test_a_hold_is_kept_until_it_is_ended(self):
        self.assertIsNone(self.store.held("A"))
        self.store.hold("A", Hold(START + 600.5))
        self.assertEqual(self.store.held("A"), Hold(START + 600.5, 1))
        self.store.hold("A", Hold(START + 1800.0, 2, "key_rejected"))
        self.clock.advance(10_000.0)
        self.assertEqual(self.store.held("A"), Hold(START + 1800.0, 2, "key_rejected"))
        self.store.hold("A", None)
        self.store.hold("A", None)
        self.assertIsNone(self.store.held("A"))

    def test_a_hold_is_of_one_partition_and_no_row(self):
        self.store.hold("A", Hold(START + 600.0, 3))
        self.assertIsNone(self.store.held("AA"))
        self.assertEqual((self.store.counts(), self.every()), ({}, []))
        queued = self.queue("A", "k1")
        self.assertEqual(self.due(MODE_BATCH, 10), [queued])

    def test_cancel_partition_ends_its_hold_only(self):
        self.store.hold("A", Hold(START, 1))
        self.store.hold("B", Hold(START, 2))
        self.queue("A", "k1")
        self.assertEqual(self.store.cancel_partition("A"), 1)
        self.assertIsNone(self.store.held("A"))
        self.assertEqual(self.store.held("B"), Hold(START, 2))

    # --- close and cancel ----------------------------------------------------
    def test_close_removes_the_row_only_at_its_version(self):
        self.queue("A", "k1", 2)
        for version in (1, 3):
            self.assertFalse(self.store.close("A", KIND, "k1", version))
        self.assertEqual(len(self.every()), 1)
        self.assertTrue(self.store.close("A", KIND, "k1", 2))
        self.assertEqual(self.every(), [])

    def test_close_is_idempotent(self):
        self.queue("A", "k1", 2)
        self.assertTrue(self.store.close("A", KIND, "k1", 2))
        self.assertFalse(self.store.close("A", KIND, "k1", 2))
        self.assertFalse(self.store.close("A", KIND, "never", 1))
        self.assertEqual(self.store.counts(), {})

    def test_close_removes_a_submitted_row_too(self):
        first = self.queue("A", "k1")
        self.store.mark_submitted([first], "job-1")
        self.assertTrue(self.store.close("A", KIND, "k1", 1))
        self.assertEqual(self.store.by_job("job-1", "A"), [])
        self.assertEqual(self.store.release("job-1", "A"), 0)

    def test_settle_removes_the_row_that_was_queued_then_whatever_became_of_it(self):
        self.queue("B", "k1", 2)
        for n, change in enumerate((
                lambda row: None, lambda row: self.store.put_back(row, attempts=3, retry_at=START + 60, mode=MODE_SYNC),
                lambda row: self.store.mark_submitted([row], "job-1"),
                lambda row: self.store.put_back(row, attempts=8, retry_at=0.0, state=STATE_FAILED))):
            with self.subTest(n=n):
                waiting = self.queue("A", "k1", 2)
                change(waiting)
                for other in (replace(waiting, version=1), replace(waiting, version=3), replace(waiting, key="k2"),
                              replace(waiting, queued_at=waiting.queued_at + 0.001), replace(waiting, partition="C")):
                    self.assertFalse(self.store.settle(other))
                self.assertTrue(self.store.settle(waiting))
                self.assertFalse(self.store.settle(waiting))
                self.assertEqual([row.partition for row in self.every()], ["B"])

    def test_a_row_cancelled_and_queued_again_is_not_the_one_a_worker_settles(self):
        for clock in (START + 0.1, START + 1234567.891234, 1_797_760_805.2500007):
            with self.subTest(clock=clock):
                self.clock.at = clock
                waiting = self.queue("A", "k1", 2)
                self.store.cancel("A", KIND, "k1")
                again = self.queue("A", "k1", 2, later=0.001)
                self.assertFalse(self.store.settle(waiting))
                self.assertEqual(self.store.get("A", KIND, "k1"), again)
                self.assertTrue(self.store.settle(self.store.get("A", KIND, "k1")))

    def test_a_closed_item_can_be_queued_again_at_any_version(self):
        self.queue("A", "k1", 5)
        self.store.close("A", KIND, "k1", 5)
        again = self.queue("A", "k1", 1)
        self.assertEqual(self.every(), [again])

    def test_cancel_removes_the_row_whatever_its_version_or_state(self):
        first = self.queue("A", "k1", 7)
        self.queue("A", "k2", 1)
        self.store.mark_submitted([first], "job-1")
        self.assertTrue(self.store.cancel("A", KIND, "k1"))
        self.assertFalse(self.store.cancel("A", KIND, "k1"))
        self.assertFalse(self.store.cancel("A", KIND, "never"))
        self.assertEqual([r.key for r in self.every()], ["k2"])
        self.assertEqual(self.store.by_job("job-1", "A"), [])

    def test_cancel_partition_removes_every_row_of_it(self):
        rows = [self.queue("A", f"k{n}", mode=MODE_SYNC if n % 2 else MODE_BATCH) for n in range(30)]
        self.store.mark_submitted(rows[:5], "job-1")
        kept = self.queue("B", "k0")
        self.assertEqual(self.store.cancel_partition("A"), 30)
        self.assertEqual(self.store.cancel_partition("A"), 0)
        self.assertEqual(self.every(), [kept])
        self.assertEqual(self.store.by_job("job-1", "A"), [])

    def test_cancel_partition_of_one_kind_leaves_the_others_and_the_hold(self):
        self.store.hold("A", Hold(START, 2))
        for n in range(30):
            self.queue("A", f"k{n}")
        self.store.mark_submitted([row("A", "k1")], "job-1")
        kept = [self.queue("A", "k1", kind="memories"), self.queue("A", "memory#k1", kind="instruction"), self.queue("B", "k1")]
        self.assertEqual(self.store.cancel_partition("A", KIND), 30)
        self.assertEqual(self.store.cancel_partition("A", KIND), 0)
        self.assertEqual(self.every(), kept)
        self.assertEqual(self.store.by_job("job-1", "A"), [])
        self.assertEqual(self.store.held("A"), Hold(START, 2))

    def test_get_reads_one_row_in_any_state(self):
        self.assertIsNone(self.store.get("A", KIND, "k1"))
        queued = self.queue("A", "k1", 3)
        self.queue("B", "k1", 9)
        self.assertEqual(self.store.get("A", KIND, "k1"), queued)
        self.store.mark_submitted([queued], "job-1")
        submitted = self.store.get("A", KIND, "k1")
        self.assertEqual((submitted.state, submitted.job_id), (STATE_SUBMITTED, "job-1"))
        self.store.put_back(submitted, attempts=8, retry_at=0.0, state=STATE_FAILED)
        self.assertEqual((self.store.get("A", KIND, "k1").state, self.store.get("A", KIND, "k1").attempts), (STATE_FAILED, 8))
        self.assertIsNone(self.store.get("A", "instruction", "k1"))
        self.store.close("A", KIND, "k1", 3)
        self.assertIsNone(self.store.get("A", KIND, "k1"))

    # --- one partition never reaches another's rows -------------------------
    def test_the_same_item_name_in_two_partitions_is_two_rows(self):
        mine = self.queue("A", "shared", 9)
        theirs = self.queue("B", "shared", 1)
        self.assertEqual(self.every(), [mine, theirs])
        self.assertFalse(self.store.upsert(row("A", "shared", 2)))
        self.assertTrue(self.store.upsert(row("B", "shared", 2, queued_at=theirs.queued_at)))
        self.assertEqual([(r.partition, r.version) for r in self.every()], [("A", 9), ("B", 2)])

    def test_close_and_cancel_of_one_partition_leave_the_other(self):
        self.queue("A", "shared", 1)
        theirs = self.queue("B", "shared", 1)
        self.assertTrue(self.store.close("A", KIND, "shared", 1))
        self.assertEqual(self.every(), [theirs])
        self.assertFalse(self.store.cancel("A", KIND, "shared"))
        self.assertFalse(self.store.close("C", KIND, "shared", 1))
        self.assertEqual(self.every(), [theirs])

    def test_mark_submitted_of_one_partition_leaves_the_other(self):
        mine = self.queue("A", "shared", 1)
        theirs = self.queue("B", "shared", 1)
        self.assertEqual(self.store.mark_submitted([mine], "job-1"), 1)
        self.assertEqual(self.store.by_job("job-1", "A"), [row("A", "shared", state=STATE_SUBMITTED,
                                                               queued_at=mine.queued_at, job_id="job-1")])
        self.assertEqual(self.due(MODE_BATCH, 10), [theirs])

    def test_cancel_partition_leaves_other_partitions_and_prefixes_of_its_name(self):
        self.queue("A", "k1")
        kept = [self.queue(partition, "k1") for partition in ("AA", "A#item", "B")]
        self.assertEqual(self.store.cancel_partition("A"), 1)
        self.assertEqual(self.every(), kept)
        self.assertEqual(self.store.cancel_partition("nobody"), 0)

    # --- counts --------------------------------------------------------------
    def test_counts_are_rows_by_mode_and_state(self):
        self.assertEqual(self.store.counts(), {})
        batch = [self.queue("A", f"b{n}") for n in range(3)]
        sync = [self.queue("B", f"s{n}", mode=MODE_SYNC) for n in range(2)]
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_PENDING): 3, (MODE_SYNC, STATE_PENDING): 2})
        self.store.mark_submitted(batch[:2] + sync, "job-1")
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_PENDING): 1, (MODE_BATCH, STATE_SUBMITTED): 2,
                                               (MODE_SYNC, STATE_SUBMITTED): 2})
        self.store.close("A", KIND, "b0", 1)
        self.store.release("job-1", "A")
        self.store.release("job-1", "B")
        self.assertEqual(self.store.counts(), {(MODE_BATCH, STATE_PENDING): 2, (MODE_SYNC, STATE_PENDING): 2})

    def test_counts_end_at_the_most_asked_for(self):
        for n in range(5):
            self.queue("A", f"b{n}")
        self.queue("B", "s", mode=MODE_SYNC)
        self.assertEqual(self.store.counts(3), {(MODE_BATCH, STATE_PENDING): 3, (MODE_SYNC, STATE_PENDING): 1})
        self.assertEqual(self.store.counts(5), self.store.counts())


def job(job_id, submitted_at=START, *, vendor="hash", model="hash/small", inputs=3, extra=None) -> BatchJob:
    return BatchJob(vendor, job_id, model, submitted_at, inputs, dict(extra or {}))


class JobStoreConformance(OverAnAdapter):
    def make_jobs(self):
        """A new, empty JobStore."""
        raise NotImplementedError

    def made(self):
        return self.jobs

    def setUp(self):
        super().setUp()
        self.jobs = self.make_jobs()

    def of(self, *partitions) -> list[tuple[str, str]]:
        return [(row.partition, row.job.job_id) for partition in partitions for row in self.jobs.of_partition(partition)]

    def test_a_job_comes_back_whole(self):
        self.assertEqual((self.jobs.of_partition("CU#1"), self.jobs.partitions()), ([], []))
        self.assertIsNone(self.jobs.get("batch_01#x", "CU#1"))
        submitted = job("batch_01#x", START + 0.123456, vendor="voyage", model="voyage/voyage-4-large", inputs=1200,
                        extra={"batch_id": "b-1", "input_file_id": "file-1", "endpoint": "/v1/embeddings"})
        row = JobRow("CU#1", submitted, PHASE_ENDED, 3, START + 5.25, {"a1b2": START + 0.5, "none": START + 1800.25})
        self.jobs.put(row)
        self.assertEqual((self.jobs.of_partition("CU#1"), self.jobs.get("batch_01#x", "CU#1")), ([row], row))
        plain = JobRow("B", job("job-2", START + 5))
        self.jobs.put(plain)
        stored, = self.jobs.of_partition("B")
        self.assertEqual((stored, stored.phase, stored.tries, stored.retry_at), (plain, PHASE_SUBMITTING, 0, 0.0))
        self.assertEqual((dict(stored.job.extra), dict(stored.refused)), ({}, {}))
        self.assertIsNone(self.jobs.get("job-2", "CU#1"))

    def test_a_partitions_jobs_come_oldest_first(self):
        for job_id, at in (("c", 30.0), ("a", 10.0), ("b", 20.0), ("b1", 20.0), ("b0", 20.0)):
            self.jobs.put(JobRow("A", job(job_id, START + at)))
        self.assertEqual(self.of("A"), [("A", name) for name in ("a", "b", "b0", "b1", "c")])

    def test_every_partition_with_a_job_is_named_once_whatever_its_phase(self):
        for n, partition in enumerate(("B", "A", "AA", "A#job", "A", "A\x1fb", "\u4e2d")):
            phase = (PHASE_SUBMITTING, PHASE_SUBMITTED, PHASE_ENDED)[n % 3]
            self.jobs.put(JobRow(partition, job(f"j{n}", START + n), phase))
        self.assertEqual(sorted(self.jobs.partitions()), sorted(["A", "A\x1fb", "A#job", "AA", "B", "\u4e2d"]))
        self.assertEqual(self.of("A"), [("A", "j1"), ("A", "j4")])
        self.jobs.finish("j1", "A")
        self.assertIn("A", self.jobs.partitions())
        self.jobs.finish("j4", "A")
        self.assertNotIn("A", self.jobs.partitions())

    def test_putting_a_job_again_replaces_it(self):
        self.jobs.put(JobRow("A", job("j1", inputs=3)))
        again = JobRow("A", job("j1", inputs=7, extra={"batch_id": "b-9"}), PHASE_SUBMITTED, 2, 9.5)
        self.jobs.put(again)
        self.assertEqual(self.jobs.of_partition("A"), [again])

    def test_a_job_changes_as_it_was_read_and_only_then(self):
        row = JobRow("A", job("j1", inputs=3))
        other = JobRow("B", job("j1", inputs=3))
        self.jobs.put(row)
        self.jobs.put(other)
        sent = replace(row, job=replace(row.job, extra={"batch_id": "b-1"}), phase=PHASE_SUBMITTED)
        self.assertIs(self.jobs.change(row, sent), True)
        self.assertIs(self.jobs.change(row, replace(row, phase=PHASE_ENDED)), False)
        self.assertEqual(self.jobs.get("j1", "A"), sent)
        read = replace(sent, tries=1, retry_at=START + 600.0, refused={"a1b2": START + 60.5})
        self.assertIs(self.jobs.change(sent, read), True)
        self.assertIs(self.jobs.change(sent, read), False)
        self.assertEqual(self.jobs.of_partition("A") + self.jobs.of_partition("B"), [read, other])

    def test_a_job_that_was_forgotten_is_not_brought_back_by_a_change(self):
        row = JobRow("A", job("j1"))
        self.assertIs(self.jobs.change(row, replace(row, phase=PHASE_ENDED)), False)
        self.jobs.put(row)
        self.jobs.finish("j1", "A")
        self.assertIs(self.jobs.change(row, replace(row, phase=PHASE_ENDED)), False)
        self.assertEqual((self.jobs.partitions(), self.of("A")), ([], []))

    def test_finish_forgets_the_job_whatever_its_phase(self):
        for n, phase in enumerate((PHASE_SUBMITTING, PHASE_SUBMITTED, PHASE_ENDED)):
            self.jobs.put(JobRow("A", job(f"j{n}", START + n), phase))
            self.assertIs(self.jobs.finish(f"j{n}", "A"), True)
        self.assertEqual((self.jobs.partitions(), self.of("A")), ([], []))

    def test_finish_is_true_once_and_leaves_the_others(self):
        self.jobs.put(JobRow("A", job("j1", START, inputs=1)))
        self.jobs.put(JobRow("B", job("j1", START, inputs=2)))
        self.jobs.put(JobRow("B", job("j2", START + 1)))
        self.assertIs(self.jobs.finish("j1", "C"), False)
        self.assertIs(self.jobs.finish("j1", "A"), True)
        self.assertIs(self.jobs.finish("j1", "A"), False)
        self.assertIs(self.jobs.finish("never", "A"), False)
        self.assertEqual((self.jobs.get("j1", "B").job.input_count, self.of("A", "B")), (2, [("B", "j1"), ("B", "j2")]))


def at_once(calls) -> list:
    """What each call returned, all started together on threads of their own."""
    barrier = threading.Barrier(len(calls))
    results: list = [None] * len(calls)

    def run(n, call):
        barrier.wait()
        try:
            results[n] = call()
        except Exception as e:
            results[n] = e

    threads = [threading.Thread(target=run, args=(n, call)) for n, call in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    return results


class ConcurrentPendingConformance:
    """For a store several processes share: of calls that race, one wins."""

    WORKERS = 4

    def test_racing_sweeps_move_each_row_under_one_job(self):
        rows = [self.queue("A", f"k{n}") for n in range(20)]
        moved = at_once([lambda n=n: self.store.mark_submitted(rows, f"job-{n}") for n in range(self.WORKERS)])
        self.assertEqual(sum(moved), len(rows))
        for n, count in enumerate(moved):
            self.assertEqual(len(self.store.by_job(f"job-{n}", "A")), count)
        self.assertEqual(self.due(MODE_BATCH, 100), [])

    def test_racing_saves_leave_the_newest_version(self):
        for key in ("k1", "k2", "k3"):
            at_once([lambda v=v: self.store.upsert(row("A", key, v)) for v in (3, 1, 4, 2)])
        self.assertEqual([r.version for r in self.every()], [4, 4, 4])

    def test_racing_closes_remove_the_row_once(self):
        self.queue("A", "k1", 2)
        closed = at_once([lambda: self.store.close("A", KIND, "k1", 2)] * self.WORKERS)
        self.assertEqual(sorted(closed), [False] * (self.WORKERS - 1) + [True])

    def test_racing_polls_count_one_failure_once(self):
        queued = self.queue("A", "k1")
        self.store.mark_submitted([queued], "job-1")
        (submitted,) = self.store.by_job("job-1", "A")
        moved = at_once([lambda: self.store.put_back(submitted, attempts=1, retry_at=5.0)] * self.WORKERS)
        self.assertEqual(sorted(moved), [False] * (self.WORKERS - 1) + [True])
        self.assertEqual([(r.attempts, r.job_id) for r in self.every()], [(1, None)])


class ConcurrentJobConformance:
    WORKERS = 4

    def test_racing_polls_finish_a_job_once(self):
        for n in range(5):
            self.jobs.put(JobRow("A", job(f"j{n}", START + n)))
            finished = at_once([lambda: self.jobs.finish(f"j{n}", "A")] * self.WORKERS)
            self.assertEqual(sorted(finished), [False] * (self.WORKERS - 1) + [True])
        self.assertEqual(self.jobs.partitions(), [])

    def test_of_racing_changes_one_wins(self):
        for n in range(5):
            row = JobRow("A", job(f"j{n}", START + n), PHASE_SUBMITTED)
            self.jobs.put(row)
            changed = at_once([lambda w=w: self.jobs.change(row, replace(row, tries=1, retry_at=float(w)))
                               for w in range(self.WORKERS)])
            self.assertEqual(sorted(changed), [False] * (self.WORKERS - 1) + [True])
            self.assertEqual(self.jobs.get(f"j{n}", "A").retry_at, float(changed.index(True)))
