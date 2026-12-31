"""Once an item's vectors are stored, those it has in other models of an
earlier text go: its own alone, and never on a guess of what the partition
embeds with."""
import unittest
from unittest import mock

from encoding_library.adapters.memory import MemoryRecords
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.index.vectors import CurrentText
from encoding_library.core.types import Doc, EmbedTarget, VectorRow
from pipeline_case import KIND, LARGE, SMALL, PipelineCase

OLD, NEW = EmbedTarget(SMALL.id, "key-a"), EmbedTarget(LARGE.id, "key-a")
ALL = {("A", KIND, "n1"), ("A", KIND, "n2"), ("A", "message", "n1"), ("B", KIND, "n1")}
OTHERS = ALL - {("A", KIND, "n1")}
TEXT = "the first text\n\nof two parts"


class EarlierTextsTest(PipelineCase):
    def setUp(self):
        super().setUp()
        for partition, kind, key in ALL:
            self.put(SMALL, key, partition=partition, kind=kind)
        self.targets["A"] = NEW

    def put(self, spec, key="n1", version=1, texts=("the first text", "of two parts"), partition="A", kind=KIND):
        self.vectors.upsert(partition, kind, spec, [VectorRow(key, n, [1.0] * spec.dims, version=version, text=text)
                                                    for n, text in enumerate(texts)])

    def left(self, spec=SMALL) -> set:
        return {(partition, kind, key) for partition, kind, key in ALL if self.vectors.versions(partition, spec, kind, [key])}

    def test_another_text_deletes_the_items_own_and_nothing_else(self):
        self.assertTrue(self.ingest("n1", "another text", 2, mode=MODE_SYNC).embedded)
        self.assertEqual((self.left(), self.left(LARGE)), (OTHERS, {("A", KIND, "n1")}))

    def test_the_same_text_keeps_them_however_it_is_cut_and_whatever_its_version(self):
        self.put(SMALL, texts=("the first", "first text of", "two  parts"))
        for text, version in ((TEXT, 1), (TEXT, 2), (TEXT + "\n\nand a third", 3)):
            with self.subTest(text=text, version=version):
                self.assertTrue(self.ingest("n1", text, version, mode=MODE_SYNC).embedded)
                self.assertEqual(self.left(), ALL)

    def test_a_part_that_is_gone_deletes_them(self):
        self.ingest("n1", "the first text", 2, mode=MODE_SYNC)
        self.assertEqual(self.left(), OTHERS)

    def test_the_worker_and_a_batch_job_do_the_same(self):
        self.vendor.online = False
        self.ingest("n1", "another text", 2, mode=MODE_SYNC)
        self.assertEqual(self.left(), ALL)
        self.vendor.online = True
        self.clock.advance(24 * 3600)
        self.assertEqual(self.embed_pending().items, 1)
        self.assertEqual(self.left(), OTHERS)
        self.ingest("n2", "another text", 2, mode=MODE_BATCH)
        self.assertEqual(self.sweep().submitted, 1)
        self.assertEqual(self.left(), OTHERS)
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.left(), OTHERS - {("A", KIND, "n2")})

    def test_a_save_whose_vectors_are_not_stored_deletes_nothing(self):
        self.vectors.fail_next = 1
        self.assertFalse(self.ingest("n1", "another text", 2, mode=MODE_SYNC).embedded)
        self.assertEqual(self.left(), ALL)

    def test_a_late_write_of_the_former_model_deletes_none_of_the_newer_ones(self):
        """Embedded with SMALL while the partition has moved to LARGE, whose rows are of a later text."""
        unread = mock.Mock(side_effect=RuntimeError("no answer"))
        for targets in (None, lambda partition: NEW, lambda partition: None, unread):
            self.put(LARGE, texts=("a later text",))
            self.rag.ingest(Doc("A", KIND, "n1", "text", 1), target=OLD, targets=targets, mode=MODE_SYNC, now=self.clock())
            self.assertEqual(self.left(LARGE), {("A", KIND, "n1")})

    def test_a_deletion_that_fails_costs_nothing_that_was_stored(self):
        with mock.patch.object(self.vectors, "delete_outdated", side_effect=RuntimeError("down")):
            self.assertTrue(self.ingest("n1", "another text", 2, mode=MODE_SYNC).embedded)
        self.assertEqual((self.left(), self.left(LARGE), self.queue()), (ALL, {("A", KIND, "n1")}, {}))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, operation="drop_outdated"), 1)
        self.ingest("n1", "a third text", 3, mode=MODE_SYNC)
        self.assertEqual(self.left(), OTHERS)

    def test_the_model_is_asked_for_only_when_something_would_go(self):
        asked = mock.Mock(return_value=NEW)
        self.rag.ingest(Doc("A", KIND, "n1", TEXT, 1), target=NEW, targets=asked, mode=MODE_SYNC, now=self.clock())
        self.assertEqual(asked.call_count, 1)
        self.rag.ingest(Doc("A", KIND, "n1", "another", 2), target=NEW, targets=asked, mode=MODE_SYNC, now=self.clock())
        self.assertEqual(asked.call_count, 3)


class PutBackTest(PipelineCase):
    """The second pass of a deletion, and an item saved again beside it."""
    with_records = True

    def test_what_is_put_back_after_a_change_of_model_deletes_nothing_newer_and_is_queued(self):
        self.ingest("n1", "an old text", mode=MODE_SYNC)
        doc = Doc("A", KIND, "n1", "a new text", 2)
        real = MemoryRecords.exists
        answers = iter([False])

        def exists(records, *args, **kwargs):
            return next(answers, None) is None and real(records, *args, **kwargs)

        def delete(*args, **kwargs):
            """The item is saved again, and the customer has moved to LARGE, while the pass removes it."""
            removed = type(self.vectors).delete(self.vectors, *args, **kwargs)
            self.vectors.delete = None
            del self.vectors.delete
            self.records.put(doc)
            self.targets["A"] = NEW
            self.vectors.upsert("A", KIND, LARGE, [VectorRow("n1", 0, [1.0] * LARGE.dims, version=2, text="a later text")])
            return removed

        self.vectors.delete = delete
        with mock.patch.object(MemoryRecords, "exists", exists):
            report = self.rag.remove_leftovers("A", KIND, key="n1", target=OLD, targets=self.target_of, now=self.clock())
        self.assertEqual(report.again, 1)
        self.assertEqual(self.vectors.versions("A", LARGE, KIND, ["n1"]), {"n1": 2})
        self.assertEqual(sum(self.queue().values()), 1)


class CurrentTextTest(unittest.TestCase):
    def test_a_row_is_held_against_the_text_the_chunks_were_cut_from(self):
        now = CurrentText(5, ["alpha beta gamma", "beta gamma delta delta", "delta delta end"])
        for text, expected in (("alpha beta gamma delta delta end", True), ("gamma\ndelta", True), ("ALPHA", False),
                               ("end alpha", False), ("omega", False)):
            with self.subTest(text=text):
                self.assertEqual(now.has(4, text), expected)

    def test_without_a_text_the_version_says_it_and_without_both_nothing_does(self):
        now = CurrentText(5, ["alpha"])
        self.assertEqual([now.has(version, None) for version in (4, 5, 6, None)], [False, True, True, False])
        self.assertTrue(now.has(6, "of a later save"))

    def test_a_long_repetitive_text_takes_no_time(self):
        part = "ab" * 15_000
        self.assertTrue(CurrentText(1, [part, part, part + "c"]).has(1, part + "c"))


if __name__ == "__main__":
    unittest.main()
