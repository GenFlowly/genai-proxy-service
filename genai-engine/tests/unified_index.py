"""A unified index in memory (encoding_library's own test adapters), for the
tests of what the engine asks it. Every item is an invented one."""
import unittest
from dataclasses import replace
from unittest.mock import patch

from encoding_library.adapters.memory import HashVendor, MemoryRecords, MemoryText, MemoryVectors
from encoding_library.core import Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow
from encoding_library.core.types import Chunk
from ports.cloud import rag as unified_search

LARGE = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=2, max_tokens=512, family="voyage-4")
SMALL = ModelSpec(id="openai/text-embedding-3-small", vendor="openai", name="text-embedding-3-small", dims=2, max_tokens=512)


def at(cosine: float) -> list[float]:
    """A vector with this cosine to every question's."""
    return [cosine, (1 - cosine * cosine) ** 0.5]


class Vendor(HashVendor):
    def __init__(self):
        super().__init__()
        self.asked = []

    def embed(self, texts, *, spec, key, **kw):
        self.asked.append((spec.id, key))
        result = super().embed(texts, spec=spec, key=key, **kw)
        return type(result)([at(1.0) for _ in texts], result.tokens, result.calls)


class FailingText(MemoryText):
    def search(self, *args, **kwargs):
        raise ConnectionError("the text index is away")


class Index:
    """`targets`: {customer: EmbedTarget}; a customer without one has no key."""

    def __init__(self, config=None, text=None, dims=LARGE.dims):
        self.vendor, self.targets = Vendor(), {}
        self.text, self.vectors, self.records = text or MemoryText(), MemoryVectors(), MemoryRecords()
        self.rag = Rag(config or RagConfig(), text=self.text, vectors=self.vectors, records=self.records,
                       vendors={"voyage": self.vendor, "openai": self.vendor}, registry=StaticRegistry([replace(LARGE, dims=dims), SMALL]),
                       may_embed=lambda partition, kind: False)
        for kind in unified_search.KINDS:
            self.rag.register_kind(kind)

    def add(self, customer, kind, key, text, *, cosine=None, parent=None, title=None, spec=LARGE, **meta):
        doc = Doc(customer, kind, key, text, parent=parent, created_at="2026-12-01T00:00:00Z", meta=meta)
        self.text.put(doc, [Chunk(0, text)])
        self.records.put(doc, title)
        if cosine is not None:
            self.vectors.upsert(customer, kind, spec, [VectorRow(key, 0, at(cosine), text=text, parent=parent)])

    def key_for(self, customer, model="voyage/voyage-4-large"):
        self.targets[customer] = EmbedTarget(model, f"{customer}-key")

    def installed(self, test, answers="", compares=""):
        """Puts this index behind the switches for the rest of the test."""
        unified_search.reset()
        test.addCleanup(unified_search.reset)
        for patched in (
                patch.dict("os.environ", {unified_search.ANSWERS: answers, unified_search.COMPARES: compares, unified_search.FED: "on"}),
                patch.object(unified_search, "_build", lambda compare: self.rag),
                patch.object(unified_search, "_require_own_stage"),
                patch.object(unified_search, "_target", self.targets.get),
                patch.object(unified_search, "_earlier", lambda customer, spec: self._earlier(customer, spec))):
            patched.start()
            test.addCleanup(patched.stop)
        unified_search.check()
        return self

    def _earlier(self, customer, spec):
        target = self.targets.get(customer)
        return EmbedTarget(spec.id, target.key) if target is not None else None


class Counted(unittest.IsolatedAsyncioTestCase):
    """What the unified index counts, kept in `counted`."""

    def setUp(self):
        self.counted = []
        patched = patch.object(unified_search, "count", lambda name, value=1, **labels: self.counted.append((name, value, labels)))
        patched.start()
        self.addCleanup(patched.stop)

    def compared(self) -> dict[str, int]:
        unified_search._comparing.pool.shutdown(wait=True)
        self.assertEqual([labels["result"] for name, _, labels in self.counted if name == "rag_compare_total"], ["ok"])
        return {labels["result"]: value for name, value, labels in self.counted if name == "rag_compare_hits_total"}
