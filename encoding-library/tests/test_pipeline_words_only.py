"""An item marked WORDS_ONLY is found by its words, and no step of the write
path sends it to a vendor or stores a vector of it."""
import unittest

from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.types import WORDS_ONLY
from pipeline_case import KIND, PipelineCase

MARK = {WORDS_ONLY: True}


class WordsOnlyTest(PipelineCase):
    def found(self, words):
        return [item.key for item in self.rag.search(["A"], words).items]

    def assert_not_embedded(self):
        self.assertEqual((self.usage, self.vectors.written), ([], []))
        self.assertEqual(self.rag.pending.counts(), {})

    def test_a_save_is_found_and_embedded_in_neither_mode(self):
        for mode in (MODE_SYNC, MODE_BATCH):
            with self.subTest(mode=mode):
                report = self.ingest(mode, f"thanks {mode}", mode=mode, meta=MARK)
                self.assertEqual((report.chunks, report.embedded, report.queued), (1, False, False))
                self.assertEqual(self.found(mode), [mode])
        self.assertEqual(self.sweep().submitted, 0)
        self.assert_not_embedded()

    def test_queueing_what_has_no_vectors_leaves_it_out(self):
        self.ingest("short", "thanks", meta=MARK)
        report = self.rag.queue_missing("A", KIND, self.targets["A"], now=self.clock())
        self.assertEqual((report.looked, report.present, report.queued), (1, 1, 0))
        self.assert_not_embedded()

    def test_a_row_that_waits_for_it_all_the_same_is_closed(self):
        self.ingest("short", "thanks", meta=MARK)
        for mode in (MODE_SYNC, MODE_BATCH):
            with self.subTest(mode=mode):
                self.rag.pending.upsert(PendingItem("A", KIND, "short", 1, mode, queued_at=self.clock()))
                self.rag.embed_pending(targets=self.target_of, mode=mode, now=self.clock())
                self.assert_not_embedded()
                self.assertEqual(self.found("thanks"), ["short"])

    def test_an_edit_to_and_from_it(self):
        self.ingest("a", "a long enough text", mode=MODE_SYNC)
        self.assertEqual(self.vectors.count("A", self.specs[0], KIND), 1)
        self.ingest("a", "ok", version=2, meta=MARK)
        self.assertEqual(self.vectors.count("A", self.specs[0], KIND), 0)
        self.ingest("b", "waits for the sweep", mode=MODE_BATCH)
        self.ingest("b", "ok", version=2, meta=MARK)
        self.assertEqual(self.rag.pending.counts(), {})
        self.assertTrue(self.ingest("a", "a long enough text again", version=3, mode=MODE_SYNC).embedded)


if __name__ == "__main__":
    unittest.main()
