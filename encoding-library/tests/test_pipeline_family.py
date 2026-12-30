"""Models of one family share a vector space: a change within it embeds
nothing again, and a change to another one embeds everything."""
import dataclasses
import unittest

from encoding_library.core.config import MODE_SYNC
from encoding_library.core.registry import StaticRegistry
from encoding_library.core.types import EmbedTarget, VectorRow
from pipeline_case import KIND, LARGE, SMALL, PipelineCase

OLDER = dataclasses.replace(SMALL, id="hash/older", name="older", family="one")
NEWER = dataclasses.replace(SMALL, id="hash/newer", name="newer", family="one")
STRANGE = dataclasses.replace(SMALL, id="hash/strange", name="strange", family="two")


class FamilyTest(PipelineCase):
    def setUp(self):
        super().setUp()
        self.rag.registry = StaticRegistry([OLDER, NEWER, STRANGE, SMALL, LARGE])
        self.targets["A"] = EmbedTarget(OLDER.id, "key-a")
        for n in (1, 2):
            self.ingest(f"n{n}", f"alpha beta {n}", mode=MODE_SYNC)

    def missing(self, spec):
        return self.rag.queue_missing("A", KIND, EmbedTarget(spec.id, "key-a"), now=self.clock())

    def test_what_a_model_of_the_family_embedded_is_not_missing(self):
        report = self.missing(NEWER)
        self.assertEqual((report.looked, report.present, report.queued), (2, 2, 0))
        self.assertEqual(self.rag.pending.counts(), {})

    def test_another_familys_model_and_one_without_a_family_miss_everything(self):
        for spec in (STRANGE, SMALL):
            self.assertEqual(self.missing(spec).queued, 2)

    def test_vectors_of_an_earlier_version_do_not_count(self):
        self.vectors.delete("A", KIND, keys=["n1"])
        self.vectors.upsert("A", KIND, OLDER, [VectorRow("n1", 0, [1.0] * OLDER.dims, version=0)])
        self.assertEqual(self.missing(NEWER).queued, 1)
        self.vectors.upsert("A", KIND, NEWER, [VectorRow("n1", 0, [1.0] * NEWER.dims, version=1)])
        self.assertEqual(self.missing(OLDER).queued, 0)

    def test_a_model_the_registry_lost_does_not_count(self):
        self.rag.registry = StaticRegistry([NEWER])
        self.assertEqual(self.missing(NEWER).queued, 2)


if __name__ == "__main__":
    unittest.main()
