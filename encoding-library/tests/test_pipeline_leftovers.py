"""What a deletion can leave when a process dies beside it, and the second
pass that finds it: what is gone goes, what was saved again stays."""
import itertools
import unittest
from unittest import mock

from pipeline_case import HOUR, KIND, LARGE, SMALL, Killed, PipelineCase, kill, once, once_a_job_becomes

from encoding_library.adapters.memory import MemoryRecords
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.pipeline import ingest as pipeline_ingest
from encoding_library.core.pipeline.batch import SUBMIT_SECONDS
from encoding_library.core.pipeline.ingest import DeleteReport, PermissionUnknown
from encoding_library.core.pipeline.leftovers import LeftoverReport
from encoding_library.core.pipeline.stores import PHASE_SUBMITTED, STATE_FAILED, STATE_PENDING, STATE_SUBMITTED
from encoding_library.core.rag import UnknownKind
from encoding_library.core.records import ParentUnknown
from encoding_library.core.types import Doc, EmbedTarget, VectorRow

CHAT = "conversation"


class RecordsUnderParents(MemoryRecords):
    """Finds a record under its parent only, as DynamoRecords finds an exchange."""

    def exists(self, partition, kind, key, version=None, parent=None):
        return self.load(partition, kind, key, parent) is not None


NOTHING = LeftoverReport()


class LeftoversCase(PipelineCase):
    with_records = True

    def setUp(self):
        super().setUp()
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.rag.register_kind(CHAT)

    # --- the host --------------------------------------------------------------
    def drop(self, key, *, partition="A", kind=KIND):
        if self.records is not None:
            self.records.remove(partition, kind, key)
        return self.rag.delete(partition, kind, key)

    def save(self, key, text="alpha words", version=1, **fields):
        return self.ingest(key, text, version, **{"mode": MODE_SYNC, **fields})

    def leave_vectors(self, key, delete=None, **fields):
        """The process saving the item ends right after it wrote the vectors of one that was deleted meanwhile."""
        upsert = self.rag.vectors.upsert

        def written(*args):
            self.rag.vectors.upsert = upsert
            (delete or (lambda: self.drop(key, **{k: v for k, v in fields.items() if k in ("partition", "kind")})))()
            upsert(*args)
            raise Killed()

        self.rag.vectors.upsert = written
        with self.assertRaises(Killed):
            self.save(key, **fields)

    def leave_text(self, key, **fields):
        put = self.rag.text.put

        def written(*args):
            self.rag.text.put = put
            self.drop(key, **{k: v for k, v in fields.items() if k in ("partition", "kind")})
            put(*args)
            raise Killed()

        self.rag.text.put = written
        with self.assertRaises(Killed):
            self.save(key, **fields)

    def leave_row(self, key, **fields):
        """The customer is deleted right after a worker closed the item's row, and the text index is away when it is
        asked once more: the worker puts the row back."""
        self.save(key, mode=MODE_BATCH, **fields)
        (row,) = [one for one in self.every_row() if one.partition == "A"]
        settle, chunks = self.rag.pending.settle, self.rag.text.chunks

        def away(*args):
            self.rag.text.chunks = chunks
            raise ConnectionError("down")

        def settled(row):
            self.rag.pending.settle = settle
            closed = settle(row)
            if self.records is not None:
                self.records.remove(*row.item)
            self.rag.delete_partition(row.partition)
            self.rag.text.chunks = away
            return closed

        self.rag.pending.settle = settled
        self.embed_pending(mode=MODE_BATCH)
        self.assertEqual((self.texts(row.kind), self.embedded(row.kind)), ({}, set()))
        return row

    def waiting(self):
        return {row.item for row in self.every_row()}

    def clean(self, kind=KIND, *, partition="A", limit=500, **options):
        """A whole pass; its reports added up."""
        reports, after = [], None
        while True:
            reports.append(self.rag.remove_leftovers(partition, kind, after=after, limit=limit, now=self.clock(),
                                                     target=self.targets.get(partition), **options))
            after = reports[-1].next
            if after is None:
                return LeftoverReport(*(sum(getattr(r, name) for r in reports)
                                        for name in ("looked", "removed", "text", "vectors", "again", "unknown")))

    # --- what is there ---------------------------------------------------------
    def texts(self, kind=KIND, partition="A"):
        return dict(self.rag.text.items(partition, kind))

    def embedded(self, kind=KIND, partition="A"):
        return set(self.rag.vectors.keys(partition, kind))

    def work(self, hours=2.0):
        """The workers, until nothing waits."""
        for _ in range(int(hours * 6)):
            self.sweep()
            for job_id in self.job_ids():
                self.batch.complete(job_id)
            self.poll()
            self.embed_pending()
            self.clock.advance(HOUR / 6)
        self.assertEqual((self.queue(), self.every_job()), ({}, []))


class SecondPass:
    """With a record store and without one."""

    def test_vectors_a_dead_process_left_are_removed_whichever_way_the_item_was_deleted(self):
        for asked in ({"key": "n1"}, {"key": "n1", "parent": "c1"}, {"parent": "c1"}, {}):
            with self.subTest(asked=asked):
                self.setUp()
                self.save("kept", parent="c1")
                self.save("n1", partition="B", parent="c1")
                self.save("n1", kind=CHAT, parent="c1")
                self.leave_vectors("n1", parent="c1")
                self.assertEqual((set(self.texts()), self.embedded()), ({"kept"}, {"kept", "n1"}))
                report = self.clean(**asked)
                self.assertEqual((report.removed, report.text, report.vectors, report.again), (1, 0, 1, 0))
                self.assertEqual((set(self.texts()), self.embedded()), ({"kept"}, {"kept"}))
                self.assertEqual(self.clean(**asked).removed, 0)
                self.assertEqual((self.embedded(partition="B"), self.embedded(CHAT)), ({"n1"}, {"n1"}))
                self.assertEqual((self.rag.text.count("B"), self.rag.text.count("A", CHAT)), (1, 1))

    def test_what_was_saved_again_since_the_deletion_stays_as_it_is(self):
        self.targets["C"] = EmbedTarget(SMALL.id, "key-c")
        deletions = {"item": lambda p: self.drop("n1", partition=p), "parent": lambda p: self.rag.delete_parent(p, KIND, "c1"),
                     "partition": lambda p: self.rag.delete_partition(p, target=self.targets[p], now=self.clock())}
        passes = {"item": {"key": "n1"}, "parent": {"parent": "c1"}, "partition": {}}
        for way, mode, limit in itertools.product(deletions, (MODE_SYNC, MODE_BATCH), (1, 500)):
            with self.subTest(way=way, mode=mode, limit=limit):
                self.setUp()
                self.save("n1", parent="c1", mode=mode)
                if self.records is not None:
                    self.records.remove("A", KIND, "n1")
                deletions[way]("A")
                self.clock.advance(60)
                self.save("n1", "alpha again", 2, parent="c1", mode=mode)
                self.save("n2", "alpha too", 1, parent="c1", mode=mode)
                before = (self.texts(), self.embedded(), self.rows())
                self.clock.advance(900)
                self.assertEqual(self.clean(limit=limit, **passes[way]).removed, 0)
                self.assertEqual((self.texts(), self.embedded(), self.rows()), before)
                self.work()
                self.assertEqual((self.texts(), self.embedded()), ({"n1": 2, "n2": 1}, {"n1", "n2"}))

    def test_a_pass_goes_through_a_kind_in_pages_of_any_size(self):
        for limit in (1, 2, 3, 100):
            with self.subTest(limit=limit):
                self.setUp()
                for n in range(7):
                    self.save(f"kept-{n}")
                    self.leave_vectors(f"left-{n}")
                self.save("theirs", partition="B")
                report = self.clean(limit=limit)
                self.assertEqual((report.removed, report.vectors), (7, 7))
                self.assertEqual(self.embedded(), {f"kept-{n}" for n in range(7)})
                self.assertEqual(self.embedded(partition="B"), {"theirs"})

    def test_the_vectors_of_every_model_go(self):
        self.leave_vectors("n1")
        self.rag.vectors.upsert("A", KIND, LARGE, [VectorRow("n1", 0, [1.0] * LARGE.dims)])
        self.assertEqual(self.clean().vectors, 2)

    def test_an_item_saved_again_while_the_pass_removes_it_is_put_back(self):
        """Wherever the save falls between the pass's calls, the item has its text and its vectors in the end."""
        moments = [(store, name, before) for store, names in (
            ("records", ("exists", "load")), ("text", ("get", "version", "remove")), ("pending", ("cancel",)),
            ("vectors", ("delete", "keys"))) for name in names for before in (True, False)]
        reached = 0
        for (store, name, before), mode, asked, sibling in itertools.product(
                moments, (MODE_SYNC, MODE_BATCH), ({"key": "n1"}, {}), (True, False)):
            target = getattr(self.rag, store)
            if target is None:
                continue
            with self.subTest(during=f"{store}.{name}", before=before, mode=mode, asked=asked, sibling=sibling):
                self.setUp()
                if sibling:
                    self.save("other")
                self.leave_vectors("n1")
                target, saved = getattr(self.rag, store), []
                once(target, name, lambda: saved.append(self.save("n1", "alpha again", 2, mode=mode)), before=before)
                self.clean(**asked)
                vars(target).pop(name, None)
                if not saved:
                    continue
                reached += 1
                self.work()
                self.assertEqual(self.texts()["n1"], 2)
                self.assertEqual(self.vectors.versions("A", SMALL, KIND, ["n1"]), {"n1": 2})
        self.assertGreater(reached, 20)

    def test_a_store_that_is_away_raises_and_the_same_call_completes_the_pass(self):
        for name in ("keys", "delete"):
            with self.subTest(fails=name):
                self.setUp()
                self.leave_vectors("n1")

                def away():
                    raise ConnectionError("down")

                once(self.rag.vectors, name, away)
                with self.assertRaises(ConnectionError):
                    self.clean()
                self.clean()
                self.assertEqual(self.embedded(), set())

    def test_what_is_asked_wrongly_is_refused(self):
        self.save("n1")
        with self.assertRaises(UnknownKind):
            self.rag.remove_leftovers("A", "unheard")
        with self.assertRaises(ValueError):
            self.rag.remove_leftovers("A", KIND, limit=0)
        with self.assertRaises(ValueError):
            self.rag.remove_leftovers("A", KIND, after="n1")
        self.assertEqual(self.embedded(), {"n1"})

    def test_without_a_vector_store_or_a_queue(self):
        self.rag = self.make_rag(vectors=None, pending=None, jobs=None)
        self.save("n1")
        self.assertEqual(self.clean().removed, 0)
        self.assertEqual(self.clean(key="gone").removed, 0)
        self.assertEqual(self.texts(), {"n1": 1})

    def test_a_row_put_back_after_the_customers_deletion_is_closed(self):
        for state in (STATE_PENDING, STATE_SUBMITTED, STATE_FAILED):
            for limit in (1, 500):
                with self.subTest(state=state, limit=limit):
                    self.setUp()
                    self.save("n1", partition="B", mode=MODE_BATCH)
                    del self.targets["B"]
                    row = self.leave_row("n1", kind=CHAT, parent="c1")
                    if state == STATE_SUBMITTED:
                        self.rag.pending.mark_submitted([row], "job-1")
                    if state == STATE_FAILED:
                        self.rag.pending.put_back(row, attempts=8, retry_at=0.0, state=STATE_FAILED)
                    # Saved since.
                    self.save("n2", kind=CHAT, parent="c2", mode=MODE_BATCH)
                    self.save("n3", mode=MODE_BATCH)
                    del self.targets["A"]
                    self.embed_pending(mode=MODE_BATCH)
                    self.assertIsNotNone(self.rag.pending.get("A", CHAT, "n1"))
                    self.assertEqual(self.clean(parent="c1", kind=CHAT).removed, 0)
                    if self.records is not None:
                        # An exchange's record is found under its conversation only, and nothing names n1's any more.
                        self.records.exists = lambda *item, parent=None: self.assertEqual(parent, "c2") or True
                    report = self.clean(CHAT, limit=limit)
                    self.assertEqual((report.removed, report.text, report.vectors, report.unknown), (1, 0, 0, 0))
                    self.assertEqual(self.waiting(), {("A", CHAT, "n2"), ("A", KIND, "n3"), ("B", KIND, "n1")})
                    self.assertIsNone(self.rag.pending.get("A", CHAT, "n1"))
                    self.assertEqual(self.clean(CHAT, limit=limit).removed, 0)

    def test_a_row_whose_item_is_saved_while_it_is_closed_is_queued_again(self):
        self.leave_row("n1")
        once(self.rag.pending, "close", lambda: self.save("n1", mode=MODE_BATCH))
        self.assertEqual((self.clean().removed, self.waiting()), (0, {("A", KIND, "n1")}))
        self.assertEqual(self.texts(), {"n1": 1})
        self.work()
        self.assertEqual(self.embedded(), {"n1"})


class SecondPassWithRecordsTest(SecondPass, LeftoversCase):
    def test_a_text_a_dead_process_left_is_removed(self):
        for asked in ({"key": "n1"}, {"parent": "c1"}, {}):
            with self.subTest(asked=asked):
                self.setUp()
                self.save("kept", parent="c1")
                self.leave_text("n1", parent="c1")
                self.assertEqual(self.keyword("alpha"), ["kept", "n1"])
                report = self.clean(**asked)
                self.assertEqual((report.removed, report.text, report.vectors), (1, 1, 0))
                self.assertEqual(self.keyword("alpha"), ["kept"])

    def test_a_pass_under_a_parent_looks_at_nothing_else(self):
        for parent in ("c1", "c2"):
            self.save(f"there-{parent}", parent=parent)
            self.leave_text(f"text-{parent}", parent=parent)
            self.leave_vectors(f"vectors-{parent}", parent=parent)
        self.assertEqual(self.clean(parent="c1"), LeftoverReport(looked=3, removed=2, text=1, vectors=1))
        self.assertEqual((set(self.texts()), self.embedded()), ({"text-c2", "there-c1", "there-c2"},
                                                                {"there-c1", "there-c2", "vectors-c2"}))

    def test_vectors_from_before_the_text_index_stay_while_their_record_is_there(self):
        """Not every item with vectors has a text: the earlier pipeline wrote none."""
        for key in ("old", "deleted"):
            self.vectors.upsert("A", KIND, SMALL, [VectorRow(key, 0, [1.0] * SMALL.dims)])
        self.records.put(Doc("A", KIND, "old", "words the text index never had", 1))
        self.assertEqual(self.clean().removed, 1)
        self.assertEqual((self.embedded(), self.texts()), ({"old"}, {}))
        self.assertEqual(self.clean(key="old").removed, 0)
        self.assertEqual(self.embedded(), {"old"})

    def test_the_record_is_looked_for_under_the_parent_the_item_was_stored_with(self):
        asked = []

        def exists(partition, kind, key, version=None, parent=None):
            asked.append((key, parent))
            if not parent:
                raise ParentUnknown("no parent")
            return False

        self.save("with-text", parent="c1")
        self.leave_vectors("vectors-only", parent="c2")
        self.vectors.upsert("A", KIND, SMALL, [VectorRow("nobody-knows", 0, [1.0] * SMALL.dims)])
        self.records.remove("A", KIND, "with-text")
        self.records.exists = exists
        report = self.clean()
        self.assertEqual((report.removed, report.unknown), (2, 1))
        self.assertEqual(asked, [("with-text", "c1"), ("nobody-knows", None), ("vectors-only", "c2")])
        self.assertEqual(self.embedded(), {"nobody-knows"})
        with self.assertRaises(ParentUnknown):
            self.clean(key="nobody-knows")
        self.assertEqual(self.clean(key="nobody-knows", parent="c3").vectors, 1)

    def test_a_call_that_names_a_wrong_parent_takes_nothing_of_the_item(self):
        """Alone, and with the item's first save anywhere beside it. The record store takes the parent as it is told."""
        calls = {"delete": lambda: self.clean(CHAT, key="m1", parent="c9"),
                 "save": lambda: self.rag.ingest(Doc("A", CHAT, "m1", "alpha words", 1, parent="c9"), target=self.targets["A"],
                                                 now=self.clock())}
        moments = [None, *((store, name, before) for store, names in (
            ("records", ("exists", "load")), ("text", ("get", "version", "remove")), ("pending", ("cancel",)),
            ("vectors", ("delete",))) for name in names for before in (True, False))]
        reached = 0
        for named, moment, mode in itertools.product(calls, moments, (MODE_SYNC, MODE_BATCH)):
            with self.subTest(call=named, during=moment, mode=mode):
                self.setUp()
                self.rag.records = self.records = RecordsUnderParents()
                saved = []

                def first():
                    saved.append(self.save("m1", kind=CHAT, parent="c1", mode=mode))

                if moment is None:
                    first()
                else:
                    store, name, before = moment
                    once(getattr(self.rag, store), name, first, before=before)
                calls[named]()
                if not saved:
                    continue
                reached += 1
                self.work()
                self.assertEqual((self.texts(CHAT), self.embedded(CHAT)), ({"m1": 1}, {"m1"}))
                self.assertEqual(self.rag.vectors.keys("A", CHAT), {"m1": "c1"})
        self.assertGreater(reached, 15)

    def test_an_item_that_is_gone_goes_whichever_parent_is_named(self):
        for parent in ("c1", "c9"):
            for leave in (self.leave_text, self.leave_vectors):
                with self.subTest(parent=parent, left=leave.__name__):
                    self.setUp()
                    self.rag.records = self.records = RecordsUnderParents()
                    leave("m1", kind=CHAT, parent="c1")
                    self.assertEqual(self.clean(CHAT, key="m1", parent=parent).removed, 1)
                    self.assertEqual((self.texts(CHAT), self.embedded(CHAT)), ({}, set()))
                    self.work()

    def test_a_kind_the_record_store_does_not_serve_loses_nothing(self):
        with mock.patch.object(self.records, "exists", return_value=True):
            self.save("n1")
            self.vectors.upsert("A", KIND, SMALL, [VectorRow("alone", 0, [1.0] * SMALL.dims)])
            self.assertEqual(self.clean().removed, 0)
        self.assertEqual((self.embedded(), self.texts()), ({"n1", "alone"}, {"n1": 1}))


class SecondPassWithoutRecordsTest(SecondPass, LeftoversCase):
    with_records = False

    def test_the_text_index_is_what_says_an_item_is_there(self):
        self.save("n1")
        self.leave_text("n2")
        self.assertEqual(self.clean().removed, 0)
        self.assertEqual(set(self.texts()), {"n1", "n2"})


class DeleteByParentTest(LeftoversCase):
    def seed(self):
        for partition in ("A", "B"):
            for key, parent in (("m1", "c1"), ("m2", "c1"), ("m3", "c1"), ("m4", "c2"), ("m5", None)):
                self.save(key, kind=CHAT, parent=parent, partition=partition)
            self.save("waiting", kind=CHAT, parent="c1", partition=partition, mode=MODE_BATCH)
        self.save("memory", parent="c1")

    def assert_the_others_are_there(self):
        self.assertEqual((set(self.texts(CHAT)), self.embedded(CHAT)), ({"m4", "m5"}, {"m4", "m5"}))
        self.assertEqual((set(self.texts()), self.embedded()), ({"memory"}, {"memory"}))
        self.assertEqual(set(self.texts(CHAT, "B")), {"m1", "m2", "m3", "m4", "m5", "waiting"})
        self.assertEqual(self.embedded(CHAT, "B"), {"m1", "m2", "m3", "m4", "m5"})
        self.assertEqual([(row.partition, row.key) for row in self.every_row()], [("B", "waiting")])

    def test_every_item_of_the_parent_goes_and_nothing_else(self):
        for page in (1, 2, 4, 500):
            with self.subTest(page=page), mock.patch.object(pipeline_ingest, "DELETE_PAGE", page):
                self.setUp()
                self.seed()
                self.assertEqual(self.rag.delete_parent("A", CHAT, "c1"), DeleteReport(text=4, vectors=3, pending=1))
                self.assert_the_others_are_there()
                self.assertEqual(self.rag.delete_parent("A", CHAT, "c1"), DeleteReport())

    def test_vectors_without_a_text_go_too_of_every_model(self):
        self.seed()
        self.vectors.upsert("A", CHAT, LARGE, [VectorRow("old", n, [1.0] * LARGE.dims, parent="c1") for n in range(2)])
        self.vectors.upsert("A", CHAT, LARGE, [VectorRow("m4", 0, [1.0] * LARGE.dims, parent="c1")])
        self.assertEqual(self.rag.delete_parent("A", CHAT, "c1").vectors, 5)
        # An item that has a text under another parent is not this parent's, whatever an old row of it says.
        self.assertEqual(self.vectors.versions("A", LARGE, CHAT, ["m4", "old"]), {"m4": 0})
        self.vectors.delete("A", CHAT, keys=["m4"], model=LARGE.id)
        self.assert_the_others_are_there()

    def test_a_deletion_that_ends_half_way_is_completed_by_the_same_call(self):
        steps = [(self.rag.text, "items"), (self.rag.text, "remove"), (self.rag.pending, "cancel"), (self.vectors, "delete"),
                 (self.vectors, "keys"), (self.rag.text, "version")]
        for (store, name), before in itertools.product(((type(s), n) for s, n in steps), (True, False)):
            with self.subTest(ends_at=name, before=before):
                self.setUp()
                self.seed()
                target = next(s for s in (self.rag.text, self.rag.pending, self.vectors) if type(s) is store)
                once(target, name, kill, before=before)
                try:
                    self.rag.delete_parent("A", CHAT, "c1")
                except Killed:
                    pass
                vars(target).pop(name, None)
                self.rag.delete_parent("A", CHAT, "c1")
                self.work()
                self.assertEqual((set(self.texts(CHAT)), self.embedded(CHAT)), ({"m4", "m5"}, {"m4", "m5"}))
                self.assertEqual(self.embedded(CHAT, "B"), {"m1", "m2", "m3", "m4", "m5", "waiting"})

    def test_a_parent_and_a_kind_are_required(self):
        self.seed()
        for parent in ("", None):
            with self.assertRaises(ValueError):
                self.rag.delete_parent("A", CHAT, parent)
        with self.assertRaises(UnknownKind):
            self.rag.delete_parent("A", "unheard", "c1")
        self.assertEqual(self.rag.delete_parent("A", CHAT, "c9"), DeleteReport())
        self.assertEqual(len(self.texts(CHAT)), 6)

    def test_without_a_vector_store_or_a_queue(self):
        self.rag = self.make_rag(vectors=None, pending=None, jobs=None)
        self.rag.register_kind(CHAT)
        self.save("m1", kind=CHAT, parent="c1")
        self.save("m2", kind=CHAT, parent="c2")
        self.assertEqual(self.rag.delete_parent("A", CHAT, "c1"), DeleteReport(text=1))
        self.assertEqual(set(self.texts(CHAT)), {"m2"})


class PartitionWithADeadStoreTest(LeftoversCase):
    def setUp(self):
        super().setUp()
        self.save("n1")
        self.save("n2", mode=MODE_BATCH)
        self.sweep()
        self.save("n3", mode=MODE_BATCH)
        self.save("n1", partition="B")

    def delete(self):
        return self.rag.delete_partition("A", target=self.targets["A"], now=self.clock())

    def test_the_others_are_cleared_and_the_jobs_ended_and_its_error_is_raised(self):
        for store, name in (("text", "remove_partition"), ("pending", "cancel_partition"), ("vectors", "delete"),
                            ("jobs", "of_partition")):
            with self.subTest(away=store):
                self.setUp()
                target = getattr(self.rag, store)
                with mock.patch.object(target, name, side_effect=ConnectionError("cluster of A not found")), \
                        self.assertLogs("encoding_library", "WARNING") as logged, self.assertRaises(ConnectionError):
                    self.delete()
                self.assertNotIn("cluster of A", " ".join(logged.output))
                self.assertEqual(self.rag.text.count("A"), 3 if store == "text" else 0)
                self.assertEqual(self.vector_count(), 1 if store == "vectors" else 0)
                self.assertEqual(len(self.rows()), 2 if store == "pending" else 0)
                self.assertEqual(self.batch.discarded, [] if store == "jobs" else ["job-1"])
                self.assertEqual((self.rag.text.count("B"), self.vector_count("B")), (1, 1))
                self.assertEqual(self.delete().undiscarded, 0)
                self.assertEqual((self.rag.text.count("A"), self.vector_count()), (0, 0))
                self.assertEqual((self.queue(), self.every_job()), ({}, []))

    def test_a_vector_store_that_is_gone_for_good_leaves_nothing_at_the_vendor(self):
        with mock.patch.object(self.vectors, "delete", side_effect=ConnectionError("no such cluster")):
            with self.assertRaises(ConnectionError):
                self.delete()
            self.assertEqual(self.rag.end_jobs("A", target=self.targets["A"], now=self.clock()), DeleteReport())
        self.assertEqual(self.batch.discarded, ["job-1"])


class EndJobsTest(LeftoversCase):
    def end(self, target="A"):
        return self.rag.end_jobs("A", target=self.targets.get(target), now=self.clock())

    def test_a_job_that_was_kept_is_deleted_and_the_items_saved_since_stay(self):
        self.save("n1", mode=MODE_BATCH)
        self.sweep()
        self.assertEqual(self.rag.delete_partition("A", now=self.clock()).undiscarded, 1)
        self.clock.advance(300)
        self.save("n2", mode=MODE_BATCH)
        self.sweep()
        self.assertEqual(self.job_ids(), ["job-2"])
        self.assertEqual(self.end(target=None), DeleteReport(jobs=1, undiscarded=1, no_key=1))
        self.assertEqual(self.end(), DeleteReport(jobs=1))
        self.assertEqual((self.batch.discarded, self.batch.cancelled, self.job_ids()), (["job-1"], ["job-1"], ["job-2"]))
        self.work()
        self.assertEqual((self.embedded(), self.end()), ({"n2"}, DeleteReport()))

    def test_a_job_nobody_waits_for_is_stopped(self):
        self.save("n1", mode=MODE_BATCH)
        self.save("n1", mode=MODE_BATCH, partition="B")
        self.sweep()
        self.drop("n1")
        self.assertEqual(self.end(), DeleteReport(jobs=1))
        self.assertEqual(len(self.batch.discarded), 1)
        self.assertEqual([row.partition for row in self.every_job()], ["B"])

    def test_a_job_on_its_way_is_only_counted_until_its_process_must_have_ended(self):
        for sent in (False, True):
            with self.subTest(sent=sent):
                self.setUp()
                self.save("n1", mode=MODE_BATCH)
                if sent:
                    once_a_job_becomes(PHASE_SUBMITTED, self.rag.jobs, kill)
                else:
                    once(self.rag.pending, "mark_submitted", kill)
                with self.assertRaises(Killed):
                    self.sweep()
                self.drop("n1")
                # What was not sent cannot be at the vendor.
                self.assertEqual(self.end(), DeleteReport(jobs=1, undiscarded=int(sent)))
                self.assertEqual(self.job_ids(), ["job-1"])
                self.clock.advance(SUBMIT_SECONDS + 1)
                self.assertEqual(self.end(), DeleteReport(jobs=1))
                self.assertEqual((self.every_job(), self.batch.discarded), ([], ["job-1"] * sent))

    def test_without_a_job_store(self):
        self.rag = self.make_rag(jobs=None)
        self.assertEqual(self.end(), DeleteReport())


class LeftoverVectorsTest(LeftoversCase):
    """After delete_vectors: the items stay, their vectors may not be there."""

    def setUp(self):
        super().setUp()
        self.allowed = {"A": True, "B": True}
        self.rag.may_embed = lambda partition, kind: kind != CHAT or self.allowed[partition]

    def clean_vectors(self, target="A"):
        return self.rag.remove_leftover_vectors("A", CHAT, target=self.targets.get(target), now=self.clock())

    def leave(self, key="c1"):
        def withdrawn():
            self.allowed["A"] = False
            self.rag.delete_vectors("A", CHAT)

        self.leave_vectors(key, withdrawn, kind=CHAT)

    def test_vectors_written_after_the_deletion_are_removed_while_it_is_still_not_allowed(self):
        self.save("n1")
        self.save("c1", kind=CHAT, partition="B")
        self.leave()
        self.assertEqual(self.embedded(CHAT), {"c1"})
        self.assertEqual(self.clean_vectors(), DeleteReport(vectors=1))
        self.assertEqual((self.embedded(CHAT), set(self.texts(CHAT))), (set(), {"c1"}))
        self.assertEqual((self.embedded(), self.embedded(CHAT, "B")), ({"n1"}, {"c1"}))
        self.work()
        self.assertEqual((self.embedded(CHAT), self.clean_vectors()), (set(), DeleteReport()))

    def test_a_permission_given_since_keeps_them(self):
        self.leave()
        self.allowed["A"] = True
        self.save("c2", kind=CHAT, mode=MODE_BATCH)
        self.assertEqual(self.clean_vectors(), DeleteReport())
        self.assertEqual((self.embedded(CHAT), [row[0] for row in self.rows()]), ({"c1"}, ["c2"]))

    def test_a_permission_that_cannot_be_read_is_raised_and_removes_nothing(self):
        self.leave()
        self.rag.may_embed = mock.Mock(side_effect=ConnectionError("down"))
        with self.assertRaises(PermissionUnknown):
            self.clean_vectors()
        self.assertEqual(self.embedded(CHAT), {"c1"})
        with self.assertRaises(UnknownKind):
            self.rag.remove_leftover_vectors("A", "unheard")

    def test_a_permission_given_while_they_are_removed_embeds_every_item_again(self):
        def given():
            self.allowed["A"] = True
            self.rag.queue_missing("A", CHAT, self.targets["A"], now=self.clock())

        moments = (("pending", "cancel_partition"), ("vectors", "delete"))
        for (store, name), before in itertools.product(moments, (True, False)):
            with self.subTest(during=name, before=before):
                self.setUp()
                for n in range(3):
                    self.save(f"c{n}", kind=CHAT)
                self.allowed["A"] = False
                target = getattr(self.rag, store)
                once(target, name, given, before=before)
                self.clean_vectors()
                self.work()
                self.assertEqual(self.embedded(CHAT), {"c0", "c1", "c2"})


if __name__ == "__main__":
    unittest.main()
