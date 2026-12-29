"""The Mac's stack and the cloud's stack, whole: the same items, saved as each
host saves them, indexed by the same pipeline and searched, answer alike.

Every adapter passes its port's suite alone; here they run together. The two
stacks (conformance/stacks.py) share the embedder, so a difference comes from
the stores, and conformance/agreement.py says which differences are none.
"""
import importlib.util
import json
import os
import sys
import unittest
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from conformance import agreement, library, stacks  # noqa: E402
from conformance.library import ANN, BEN, CAM  # noqa: E402
from encoding_library.adapters.memory import HashBatch, HashVendor  # noqa: E402
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.config import (  # noqa: E402
    MODE_BATCH, MODE_SYNC, POLICY_RECALL, POLICY_SEARCH, POLICY_TOOL, RagConfig,
)
from encoding_library.core.embed.protocol import EmbedResult  # noqa: E402
from encoding_library.core.registry import ModelSpec, spec_from_manifest  # noqa: E402
from encoding_library.core.search.policy import policy  # noqa: E402
from encoding_library.core.types import (  # noqa: E402
    MATCH_KEYWORD, MODE_HYBRID, MODE_KEYWORD_ONLY, ChunkRef, EmbedTarget, Hit, Item, SearchResult,
)

MODELS_DIR = Path(os.environ.get("RAG_TEST_MODELS_DIR")
                  or Path(__file__).resolve().parents[2] / "desktop-app" / "resources" / "models")
GRANITE_DIR = MODELS_DIR / "granite-embedding-small-english-r2"
HAS_GRANITE = (GRANITE_DIR / "onnx" / "model_quantized.onnx_data").is_file()
HAS_RUNTIME = all(importlib.util.find_spec(m) for m in ("onnxruntime", "tokenizers"))

CONFIG = RagConfig()
# The tool policy comes first: its answer says whether the vector leg was full.
POLICIES = (POLICY_TOOL, POLICY_SEARCH, POLICY_RECALL)
AT_ONCE = 8
AT = 1_798_000_000.0
ARCHIVED = "2026-12-22T00:00:00Z"

# How each kind is saved while the library is built: between them, every way a vector comes to be.
INLINE, OFFLINE_THEN_WORKER, BATCH = "inline", "offline, then the worker", "batch"
SAVED = {"conversation": BATCH, "memory": OFFLINE_THEN_WORKER, "instruction": INLINE, "part": INLINE}


class Clock:
    def __init__(self):
        self.at = AT

    def __call__(self) -> float:
        self.at += 1.0
        return self.at


def shown(result) -> list:
    return [(hit.ref, hit.keyword_rank, hit.vector_rank, item) for hit, item in zip(result.hits, result.items)]


def keys_of(result) -> set:
    return {(item.partition, item.kind, item.key) for item in result.items}


def everywhere(jobs, run, workers: int = AT_ONCE) -> list:
    with ThreadPoolExecutor(workers) as pool:
        return list(pool.map(run, jobs))


@unittest.skipIf(stacks.MISSING, f"both stacks need {', '.join(stacks.MISSING)}")
class _BothStacks(unittest.TestCase):
    """The library in both stacks, built once a class. Whoever changes an item
    uses a customer of its own, so the tests of the library find it whole."""
    specs: tuple = ()
    targets: dict = {}

    @classmethod
    def vendors(cls, clock) -> dict:
        raise NotImplementedError

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.sink = metrics.MemorySink()
        metrics.set_sink(cls.sink, strict=True)
        cls.addClassCleanup(metrics.set_sink, metrics.NullSink())
        cls.entries = library.entries()
        cls.both = []
        for make in (stacks.MacStack, stacks.CloudStack):
            clock = Clock()
            stack = make(cls.specs, cls.vendors(clock), cls.targets, CONFIG, clock)
            cls.addClassCleanup(stack.close)
            cls.both.append(stack)
        cls.mac, cls.cloud = cls.both
        cls.build()

    @classmethod
    def build(cls):
        raise NotImplementedError

    # --- every query, policy and filter ------------------------------------------
    def compared(self, filters: dict, policies=POLICIES) -> Counter:
        """Every query under every policy in both stacks. Fails on a difference
        that is no near-tie; answers how alike the first ten were."""
        granted = {(who, *item) for who, items in filters.get("grants", {}).items() for item in items}
        floor = min(spec.floor if spec.floor is not None else CONFIG.floor for spec in self.specs)
        tally: Counter = Counter()

        def run(query):
            out, full = [], None
            for name in policies:
                asked = policy(name, CONFIG)
                mine, theirs = (stack.search([ANN], query, asked, **filters) for stack in self.both)
                if name == POLICY_TOOL:
                    full = tuple(agreement.leg_is_full(found, CONFIG.candidates) for found in (mine, theirs))
                out.append((name, mine, theirs, agreement.compare(mine, theirs, asked, floor, full)))
            return out

        for query, answers in zip(library.queries(), everywhere(library.queries(), run)):
            for name, mine, theirs, found in answers:
                with self.subTest(query=query, policy=name):
                    self.assertEqual(found.reasons, ())
                    self.assertEqual((mine.mode, theirs.mode), (MODE_HYBRID, MODE_HYBRID))
                others = {found for found in keys_of(mine) | keys_of(theirs) if found[0] != ANN}
                self.assertEqual(others - granted, set())
                tally["searches"] += 1
                tally["with a granted item"] += bool(others)
                tally["found something"] += found.of > 0
                tally["same first five"] += found.first
                tally["same ten"] += found.ten
                tally[f"{found.of - found.shared} of ten differ"] += 1
        return tally

    def assert_alike(self, tally: Counter, *, granted: bool = False) -> None:
        print(f"\n{type(self).__name__}.{self._testMethodName}: {dict(sorted(tally.items()))}")
        self.assertGreaterEqual(tally["searches"], 120)
        self.assertGreater(tally["found something"], tally["searches"] // 2)
        if granted:
            self.assertGreater(tally["with a granted item"], tally["searches"] // 5)
        self.assertGreaterEqual(tally["same first five"] / tally["searches"], 0.95)
        near = tally["0 of ten differ"] + tally["1 of ten differ"]
        self.assertGreaterEqual(near / tally["searches"], 0.95)

    def grants(self) -> dict:
        """Items of the two others: every third conversation document, and one of each seven of everything."""
        out = {}
        for who in (BEN, CAM):
            theirs = [(e.kind, e.key) for e in self.entries if e.partition == who]
            out[who] = sorted({*theirs[::7], *[item for item in theirs if item[0] == "conversation"][::3]})
        return out


class ComparisonTest(unittest.TestCase):
    """conformance/agreement.py finds what is no near-tie, or the tests above prove nothing."""
    FLOOR = 0.2

    @staticmethod
    def result(*hits, mode=MODE_HYBRID) -> SearchResult:
        """`hits`: (key, keyword rank, cosine, text), the vector leg in the order given."""
        out, rank = [], 0
        for key, words, cosine, text in hits:
            rank += cosine is not None
            out.append(Hit(ChunkRef(ANN, "memory", key, 0), text=text, cosine=cosine, matched_terms=2, keyword_rank=words,
                           vector_rank=rank if cosine is not None else None))
        items = [Item(ANN, "memory", hit.ref.key, "Title", hit.text, hit.cosine, hit.match) for hit in out]
        return SearchResult(items, out, mode)

    def reasons(self, a, b, full=(False, False)) -> tuple:
        return agreement.compare(a, b, policy(POLICY_RECALL, CONFIG), self.FLOOR, full).reasons

    BASE = (("a", 1, 0.9, "x"), ("b", 2, 0.5, "x"), ("c", None, 0.4, "x"))

    def test_the_same_answer_and_near_ties_need_no_reason(self):
        base = self.result(*self.BASE)
        self.assertEqual(self.reasons(base, base), ())
        swapped = self.result(("a", 1, 0.9, "x"), ("c", None, 0.4995, "x"), ("b", 2, 0.4994, "x"))
        near = self.result(("a", 1, 0.9, "x"), ("b", 2, 0.5, "x"), ("c", None, 0.4990, "x"))
        self.assertEqual(self.reasons(near, swapped), ())
        at_the_floor = self.result(*self.BASE, ("d", None, 0.2004, "x"))
        self.assertEqual(self.reasons(base, at_the_floor), ())
        at_the_cut = self.result(*self.BASE, ("d", None, 0.4001, "x"))
        self.assertEqual(self.reasons(base, at_the_cut, full=(True, True)), ())

    def test_anything_else_is_a_reason(self):
        base = self.result(*self.BASE)
        a, b, c = self.BASE
        for name, other in (
                ("a hit is missing", self.result(a, b)),
                ("a hit is missing from a leg that was not cut", self.result(a, b, c, ("d", None, 0.4001, "x"))),
                ("two hits change places", self.result(b, a, c)),
                ("a cosine moved", self.result(a, ("b", 2, 0.45, "x"), c)),
                ("the words rank otherwise", self.result(("a", 2, 0.9, "x"), ("b", 1, 0.5, "x"), c)),
                ("a word hit is missing", self.result(a, ("b", None, 0.5, "x"), c)),
                ("another text is shown", self.result(("a", 1, 0.9, "stale"), b, c)),
                ("another mode", self.result(a, b, c, mode=MODE_KEYWORD_ONLY))):
            with self.subTest(name):
                self.assertNotEqual(self.reasons(base, other), ())
                self.assertNotEqual(self.reasons(other, base), ())


_RUN = uuid.uuid4().hex[:8]


def _hash_spec(name: str, dims: int) -> ModelSpec:
    return ModelSpec(id=f"hash/{name}-{_RUN}", vendor="hash", name=f"{name}-{_RUN}", dims=dims, max_tokens=8000,
                     chunk_size_tokens=60, chunk_overlap_tokens=10, revision="r1", floor=0.2, batch_capable=True)


class HashedStacksTest(_BothStacks):
    """With an embedder that needs no model: the vectors are the same numbers in both."""
    MAIN, OTHER = _hash_spec("main", 256), _hash_spec("other", 128)
    specs = (MAIN, OTHER)
    DAN, EVE = "CU-stack-dan", "CU-stack-eve"
    # Cam's items are embedded with another model than Ann's: she finds those she is granted by their words.
    targets = {ANN: EmbedTarget(MAIN.id, "key-ann"), BEN: EmbedTarget(MAIN.id, "key-ben"),
               CAM: EmbedTarget(OTHER.id, "key-cam"), DAN: EmbedTarget(MAIN.id, "key-dan"),
               EVE: EmbedTarget(MAIN.id, "key-eve")}

    @classmethod
    def vendors(cls, clock):
        return {"hash": HashVendor(batch=HashBatch(clock=clock))}

    @classmethod
    def vendor(cls, stack) -> HashVendor:
        return stack.rag.vendors["hash"]

    @classmethod
    def build(cls):
        """Each kind by its own way (SAVED). What was found by words alone, before
        any vector was there, and what each step reported are kept for the tests."""
        ways = {way: [e for e in cls.entries if SAVED[e.kind] == way] for way in (BATCH, OFFLINE_THEN_WORKER, INLINE)}
        at = {entry.item: AT + n for n, entry in enumerate(cls.entries)}
        cls.reports, cls.before_vectors = [], []
        for stack in cls.both:
            vendor, reports = cls.vendor(stack), {}
            everywhere(cls.entries, stack.write)

            def index(way, mode):
                reports[way] = everywhere(ways[way], lambda e: stack.index(e, mode=mode, now=at[e.item]))

            index(BATCH, MODE_BATCH)
            vendor.online = False
            index(OFFLINE_THEN_WORKER, MODE_SYNC)
            vendor.online = True
            queued = {entry.kind for way in (BATCH, OFFLINE_THEN_WORKER) for entry in ways[way]}
            cls.before_vectors.append((queued, everywhere(library.queries(), lambda query: stack.search(
                [ANN], query, policy(POLICY_SEARCH, CONFIG), kinds=sorted(queued)))))
            index(INLINE, MODE_SYNC)
            reports["worker"] = stack.embed_pending(limit=100_000)
            reports["sweep"] = stack.sweep()
            for job in vendor.batch.submitted:
                vendor.batch.complete(job.job_id)
            reports["poll"] = stack.poll()
            cls.reports.append(reports)

    # --- the pipeline ------------------------------------------------------------
    def test_every_step_reports_the_same(self):
        mac, cloud = self.reports
        self.assertGreaterEqual(len(self.entries), 300)
        for step in mac:
            with self.subTest(step):
                self.assertEqual(mac[step], cloud[step])
        self.assertTrue(all(report.embedded for report in mac[INLINE]))
        self.assertTrue(all(report.queued and not report.embedded for report in mac[BATCH] + mac[OFFLINE_THEN_WORKER]))
        self.assertEqual(mac["worker"].items, len(mac[OFFLINE_THEN_WORKER]))
        self.assertEqual((mac["sweep"].submitted, mac["poll"].stored), (len(mac[BATCH]), len(mac[BATCH])))

    def test_every_chunk_has_its_vector_and_the_queue_is_empty(self):
        for stack in self.both:
            for partition, spec in ((ANN, self.MAIN), (BEN, self.MAIN), (CAM, self.OTHER)):
                for kind in stacks.KINDS:
                    with self.subTest(stack=stack.name, partition=partition, kind=kind):
                        chunks = stack.rag.text.count(partition, kind)
                        self.assertGreater(chunks, 0)
                        self.assertEqual(stack.rag.vectors.count(partition, spec, kind), chunks)
            self.assertEqual({ANN, BEN, CAM} & set(stack.rag.pending.partitions_overdue(AT * 2)), set())

    def test_the_two_hold_the_same_chunks(self):
        for entry in self.entries[::5]:
            mine, theirs = (stack.rag.text.chunks(*entry.item) for stack in self.both)
            self.assertEqual(mine, theirs)
            self.assertEqual(self.mac.load(entry), self.cloud.load(entry))

    def test_an_item_is_found_by_its_words_before_it_has_a_vector(self):
        (kinds, mac), (_, cloud) = self.before_vectors
        found = 0
        for query, mine, theirs in zip(library.queries(), mac, cloud):
            with self.subTest(query=query):
                self.assertEqual(shown(mine), shown(theirs))
                self.assertEqual({item.match for item in mine.items} - {MATCH_KEYWORD}, set())
                self.assertEqual({item.kind for item in mine.items} - kinds, set())
                found += bool(mine.items)
        self.assertGreater(found, 40)

    # --- agreement -----------------------------------------------------------------
    def test_a_search_of_everything(self):
        self.assert_alike(self.compared({}))

    def test_a_search_within_a_space(self):
        for scope in ("chat", "build"):
            self.assert_alike(self.compared({"scopes": [scope]}))

    def test_a_search_within_conversations(self):
        parents = sorted({e.parent for e in self.entries if e.partition == ANN and e.parent})
        self.assert_alike(self.compared({"parents": parents[::2]}))

    def test_a_search_of_some_kinds(self):
        self.assert_alike(self.compared({"kinds": ["memory", "part"]}))

    def test_a_search_with_grants(self):
        self.assert_alike(self.compared({"grants": self.grants()}), granted=True)

    def test_a_search_within_a_space_with_grants(self):
        self.assert_alike(self.compared({"scopes": ["chat"], "grants": self.grants()}), granted=True)

    def test_no_call_failed_unseen(self):
        """The search answers by words when its vector leg fails: here none did."""
        self.compared({"scopes": ["chat"], "grants": self.grants()}, policies=(POLICY_TOOL,))
        failed = {labels["code"] for (name, pairs), _ in self.sink.counts.items() if name == metrics.ADAPTER_ERRORS
                  for labels in [dict(pairs)]}
        # The items saved while the embedder was offline, and nothing else.
        self.assertEqual(failed - {"unavailable", "EmbedderUnavailable"}, set())
        self.assertEqual(self.sink.total(metrics.COLLECTION_PARAM_MISMATCH), 0)

    # --- offline ---------------------------------------------------------------------
    def test_a_stack_without_its_embedder_answers_by_words_as_the_other_does(self):
        for offline, other in ((self.mac, self.cloud), (self.cloud, self.mac)):
            self.vendor(offline).online = False
            try:
                for name in POLICIES:
                    asked = policy(name, CONFIG)
                    pairs = everywhere(library.queries(), lambda query: (
                        offline.search([ANN], query, asked, grants=self.grants()),
                        other.search([ANN], query, asked, targets={}, grants=self.grants())))
                    for query, (mine, theirs) in zip(library.queries(), pairs):
                        with self.subTest(offline=offline.name, policy=name, query=query):
                            self.assertEqual((mine.mode, theirs.mode), (MODE_KEYWORD_ONLY, MODE_KEYWORD_ONLY))
                            self.assertEqual(shown(mine), shown(theirs))
            finally:
                self.vendor(offline).online = True

    # --- whose it is -------------------------------------------------------------------
    def test_a_customer_never_sees_anothers_item(self):
        theirs = [e for e in self.entries if e.partition != ANN]
        asked = ({}, {"parents": sorted({e.parent for e in theirs if e.parent})}, {"scopes": ["chat"]})
        for stack in self.both:
            for filters in asked:
                results = everywhere(library.queries(), lambda query: stack.search([ANN], query, policy(POLICY_TOOL, CONFIG),
                                                                                   **filters))
                with self.subTest(stack=stack.name, filters=list(filters)):
                    self.assertEqual({hit.ref.partition for result in results for hit in result.hits} - {ANN}, set())
                    if "parents" in filters:
                        self.assertEqual([result.items for result in results if result.items], [])
            for entry in theirs[::10]:
                self.assertIsNone(stack.records.load(ANN, entry.kind, entry.key, parent=entry.parent))
                self.assertFalse(stack.records.exists(ANN, entry.kind, entry.key, parent=entry.parent))

    def test_a_granted_item_is_found_and_nothing_beside_it(self):
        entry = next(e for e in self.entries if e.partition == CAM and e.kind == "conversation")
        for stack in self.both:
            words = stack.rag.text.chunks(*entry.item)[0].text.split()
            query = " ".join(words[1:7])
            with self.subTest(stack=stack.name):
                for name in POLICIES:
                    asked = policy(name, CONFIG)
                    found = keys_of(stack.search([ANN], query, asked, grants={CAM: [(entry.kind, entry.key)]}))
                    self.assertEqual({item for item in found if item[0] != ANN}, {entry.item})
                    found = keys_of(stack.search([], query, asked, grants={CAM: [(entry.kind, entry.key)]}))
                    self.assertEqual(found, {entry.item})
                    # The right key under another kind, or another customer, is no grant of this item.
                    wrong = {CAM: [("memory", entry.key)], BEN: [(entry.kind, entry.key)]}
                    self.assertEqual(keys_of(stack.search([], query, asked, grants=wrong)), set())

    def test_the_same_key_of_two_customers_is_two_items(self):
        for stack in self.both:
            stack.save(library.memory(self.DAN, "MEM#shared", "the quokka hides a ladder"), mode=MODE_SYNC)
            stack.save(library.memory(self.EVE, "MEM#shared", "the quokka paints a fence"), mode=MODE_SYNC)
        for who, title in ((self.DAN, "the quokka hides a ladder"), (self.EVE, "the quokka paints a fence")):
            for name in POLICIES:
                mine, theirs = (stack.search([who], "the quokka", policy(name, CONFIG)) for stack in self.both)
                self.assertEqual([(i.partition, i.title) for i in mine.items], [(who, title)])
                self.assertEqual([(i.partition, i.title) for i in theirs.items], [(who, title)])

    # --- what changes ----------------------------------------------------------------------
    def person(self) -> str:
        who = f"CU-stack-{uuid.uuid4().hex[:8]}"
        for stack in self.both:
            stack.targets[who] = EmbedTarget(self.MAIN.id, f"key-{who}")
        return who

    def agree(self, who, query, **filters) -> dict:
        """What both stacks answer, by policy: the items' keys, in order."""
        out = {}
        for name in POLICIES:
            mine, theirs = (stack.search([who], query, policy(name, CONFIG), **filters) for stack in self.both)
            with self.subTest(query=query, policy=name):
                self.assertEqual([(h.ref, h.match) for h in mine.hits], [(h.ref, h.match) for h in theirs.hits])
                self.assertEqual([(i.title, i.snippet) for i in mine.items], [(i.title, i.snippet) for i in theirs.items])
                self.assertEqual(mine.mode, theirs.mode)
            out[name] = mine
        return out

    def found(self, who, query, **filters) -> set:
        """The keys found under any policy, by words or by meaning."""
        return {item.key for result in self.agree(who, query, **filters).values() for item in result.items}

    def each(self, act) -> list:
        """What act(stack) answers, the same in both."""
        mine, theirs = (act(stack) for stack in self.both)
        self.assertEqual(mine, theirs)
        return mine

    def finish_jobs(self):
        def finish(stack):
            batch = self.vendor(stack).batch
            for partition in stack.rag.jobs.partitions():
                for row in stack.rag.jobs.of_partition(partition):
                    batch.complete(row.job.job_id)
            return stack.poll()

        return self.each(finish)

    def test_an_edit_shows_the_new_text_at_once_and_nothing_of_the_old_one(self):
        who = self.person()
        # Each sentence its own: chunks of the same words are equally near, and the stores may order those either way.
        old = "walrus tuba " + "".join(f"the plain words of a long first draft go on and on, line {n}. " for n in range(30))
        self.each(lambda s: s.save(library.memory(who, "MEM#1", old), mode=MODE_SYNC))
        self.each(lambda s: s.save(library.memory(who, "MEM#2", "another memory entirely"), mode=MODE_SYNC))
        self.assertEqual(self.found(who, "walrus tuba"), {"MEM#1"})
        edited = library.memory(who, "MEM#1", "zeppelin harp", version=2)
        report = self.each(lambda s: s.save(edited, mode=MODE_BATCH))
        self.assertTrue(report.queued)
        for name, result in self.agree(who, "zeppelin harp").items():
            self.assertEqual([(i.key, i.title, i.match) for i in result.items], [("MEM#1", "zeppelin harp", MATCH_KEYWORD)], name)
        # Until its new vector is made the item is still where its old one was; what it shows is the new text.
        for query in ("walrus tuba", "first draft plain words"):
            for result in self.agree(who, query).values():
                for hit, item in zip(result.hits, result.items):
                    self.assertNotIn("walrus", hit.text + item.snippet)
                    self.assertNotIn("draft go on", hit.text + item.snippet)
        self.each(lambda s: s.sweep())
        self.finish_jobs()
        self.assertEqual(self.found(who, "walrus tuba"), set())
        self.assertEqual(self.found(who, "zeppelin harp"), {"MEM#1"})
        for stack in self.both:
            self.assertEqual(stack.rag.vectors.count(who, self.MAIN, "memory"), stack.rag.text.count(who, "memory"))

    def test_an_older_save_that_comes_late_changes_nothing(self):
        who = self.person()
        new = library.memory(who, "MEM#1", "zeppelin harp", version=2)
        self.each(lambda s: s.save(new, mode=MODE_SYNC))
        late = self.each(lambda s: s.rag.ingest(replace(s.load(new), text="walrus tuba", version=s.load(new).version - 1),
                                                target=s.targets[who], mode=MODE_SYNC, now=s.clock()))
        self.assertTrue(late.superseded)
        self.assertEqual((self.found(who, "walrus tuba"), self.found(who, "zeppelin harp")), (set(), {"MEM#1"}))

    def test_a_deleted_item_is_gone_from_both_wherever_it_was(self):
        """Embedded, waiting to be, and in a job whose results come after it went."""
        who = self.person()
        for key, mode in (("embedded", MODE_SYNC), ("in-a-job", MODE_BATCH)):
            self.each(lambda s: s.save(library.memory(who, f"MEM#{key}", f"walrus tuba {key}"), mode=mode))
        self.each(lambda s: s.sweep())
        self.each(lambda s: s.save(library.memory(who, "MEM#waiting", "walrus tuba waiting"), mode=MODE_BATCH))
        self.each(lambda s: s.save(library.memory(who, "MEM#kept", "walrus tuba kept"), mode=MODE_SYNC))
        self.assertEqual(self.found(who, "walrus tuba"), {"MEM#embedded", "MEM#in-a-job", "MEM#waiting", "MEM#kept"})
        for key in ("embedded", "in-a-job", "waiting"):
            entry = library.memory(who, f"MEM#{key}", "")
            for stack in self.both:
                stack.erase(entry)
            # The row is gone before the index hears of it: already nothing shows it.
            self.assertNotIn(entry.key, self.found(who, "walrus tuba"))
            report = self.each(lambda s: s.drop(entry))
            self.assertEqual((report.text, report.vectors, report.pending),
                             {"embedded": (1, 1, 0), "in-a-job": (1, 0, 1), "waiting": (1, 0, 1)}[key])
        self.finish_jobs()
        self.each(lambda s: s.sweep())
        self.finish_jobs()
        self.assertEqual(self.found(who, "walrus tuba"), {"MEM#kept"})
        for stack in self.both:
            self.assertEqual((stack.rag.text.count(who), stack.rag.vectors.count(who, self.MAIN)), (1, 1))

    def test_an_item_of_every_kind_is_deleted(self):
        who = self.person()
        texts = {"text": "walrus tuba and nothing else"}
        entries = [library.exchange(who, "C-1", f"M-{who}", "Where is the walrus?", "Near the tuba, asleep."),
                   library.memory(who, "MEM#1", **texts),
                   library.versioned(who, "instruction", f"i-{who}", "Walrus", **texts, versions=3),
                   library.versioned(who, "part", f"p-{who}", "Walrus", **texts, versions=2)]
        for entry in entries:
            self.each(lambda s: s.save(entry, mode=MODE_SYNC))
        left = {entry.key for entry in entries}
        self.assertEqual(self.found(who, "walrus tuba"), left)
        for entry in entries:
            for stack in self.both:
                stack.erase(entry)
            left.remove(entry.key)
            self.assertIsNone(self.each(lambda s: s.load(entry)))
            report = self.each(lambda s: s.drop(entry))
            self.assertEqual((report.text, report.vectors), (1, 1))
            self.assertEqual(self.found(who, "walrus tuba"), left)

    def test_an_item_deleted_before_its_vectors_were_made_leaves_the_index_with_them(self):
        """The host never told the index: the worker finds the row gone."""
        who = self.person()
        entry = library.memory(who, "MEM#1", "walrus tuba")
        self.each(lambda s: s.save(entry, mode=MODE_BATCH))
        for stack in self.both:
            stack.erase(entry)
        self.assertEqual(self.each(lambda s: s.sweep()).dropped, 1)
        for stack in self.both:
            self.assertEqual((stack.rag.text.count(who), stack.rag.vectors.count(who, self.MAIN)), (0, 0))

    def test_an_archived_conversation_is_not_shown_and_comes_back(self):
        who = self.person()
        fields = {"question": "Where does the walrus keep its tuba?", "answer": "Under the pier, in a dry box."}
        entry = library.exchange(who, "C-1", "M-1", title="Walrus", **fields)
        other = library.exchange(who, "C-2", "M-2", "And the walrus's harp?", "At home, on the wall.", title="Kept")
        for one in (entry, other):
            self.each(lambda s: s.save(one, mode=MODE_SYNC))
        self.assertEqual(self.found(who, "walrus"), {"M-1", "M-2"})
        archived = library.exchange(who, "C-1", "M-1", title="Walrus", archived_at=ARCHIVED, **fields)
        for stack in self.both:
            stack.write(archived)
        self.assertEqual(self.found(who, "walrus"), {"M-2"})
        self.assertIsNone(self.each(lambda s: s.load(entry)))
        self.each(lambda s: s.drop(entry))
        self.assertEqual(self.found(who, "walrus"), {"M-2"})
        self.each(lambda s: s.save(entry, mode=MODE_SYNC))
        self.assertEqual(self.found(who, "walrus"), {"M-1", "M-2"})

    def test_a_renamed_item_shows_its_name_of_today(self):
        who = self.person()
        fields = {"question": "Where does the walrus keep its tuba?", "answer": "Under the pier, in a dry box."}
        self.each(lambda s: s.save(library.exchange(who, "C-1", "M-1", title="Before", **fields), mode=MODE_SYNC))
        for stack in self.both:
            stack.write(library.exchange(who, "C-1", "M-1", title="After", **fields))
        for result in self.agree(who, "walrus tuba").values():
            self.assertEqual([item.title for item in result.items], ["After"])

    def held(self, who) -> tuple:
        """The items of the person with a text, and those with vectors, the same in both."""
        return self.each(lambda s: (
            sorted((kind, key) for kind in s.rag.kinds() for key, _ in s.rag.text.items(who, kind)),
            sorted((kind, key) for kind in s.rag.kinds() for key in s.rag.vectors.keys(who, kind))))

    def second_pass(self, who, kind, **asked) -> list:
        def run(stack):
            reports, after = [], None
            while not reports or after:
                reports.append(stack.rag.remove_leftovers(who, kind, target=stack.targets[who], after=after, limit=2,
                                                          now=stack.clock(), **asked))
                after = reports[-1].next
            return reports

        return self.each(run)

    def test_a_conversation_is_deleted_by_its_id_when_its_rows_are_gone_already(self):
        gone, stays = self.person(), self.person()
        said = {who: [library.exchange(who, chat, f"{chat}-{n}-{who}", "Where is the walrus?", f"Near the tuba, {n} asleep.")
                      for chat in ("C-1", "C-2") for n in range(3)] for who in (gone, stays)}
        for entries in said.values():
            for n, entry in enumerate(entries):
                self.each(lambda s: s.save(entry, mode=MODE_BATCH if n % 3 == 2 else MODE_SYNC))
        before = self.held(stays)
        for entry in said[gone][:3]:
            for stack in self.both:
                stack.erase(entry)
        report = self.each(lambda s: s.rag.delete_parent(gone, "conversation", "C-1"))
        self.assertEqual((report.text, report.vectors, report.pending), (3, 2, 1))
        left = [("conversation", entry.key) for entry in said[gone][3:]]
        self.assertEqual(self.held(gone), (left, left[:2]))
        self.assertEqual(self.held(stays), before)
        again = said[gone][0]
        self.each(lambda s: s.save(again, mode=MODE_SYNC))
        self.assertEqual(sum(page.removed for page in self.second_pass(gone, "conversation", parent="C-1")), 0)
        self.assertEqual(self.held(gone)[0], sorted([("conversation", again.key), *left]))
        self.assertIn(again.key, self.found(gone, "walrus tuba"))

    def test_the_second_pass_finds_what_a_dead_process_left_and_nothing_else(self):
        """Of every kind: an item with its text only, one with its vectors only, and one that is there."""
        who, other = self.person(), self.person()
        for person in (who, other):
            for name in ("text-only", "vectors-only", "there"):
                texts = {"text": f"walrus tuba {name}"}
                for entry in (library.exchange(person, f"C-{name}", f"M-{name}-{person}", "Where is the walrus?", "Asleep."),
                              library.memory(person, f"MEM#{name}", **texts),
                              library.versioned(person, "instruction", f"i-{name}-{person}", "Walrus", **texts),
                              library.versioned(person, "part", f"p-{name}-{person}", "Walrus", **texts)):
                    self.each(lambda s: s.save(entry, mode=MODE_SYNC))
                    if name == "there" or person == other:
                        continue
                    for stack in self.both:
                        stack.erase(entry)
                        if name == "text-only":
                            stack.rag.vectors.delete(person, entry.kind, keys=[entry.key])
                        else:
                            stack.rag.text.remove(person, entry.kind, entry.key)
        before = self.held(other)
        for kind in self.both[0].rag.kinds():
            with self.subTest(kind=kind):
                pages = self.second_pass(who, kind)
                self.assertEqual((sum(p.removed for p in pages), sum(p.text for p in pages), sum(p.vectors for p in pages),
                                  sum(p.unknown for p in pages)), (2, 1, 1, 0))
                self.assertEqual(sum(p.removed for p in self.second_pass(who, kind)), 0)
        text, vectors = self.held(who)
        self.assertEqual((len(text), text), (4, vectors))
        self.assertTrue(all("there" in key for _, key in text))
        self.assertEqual(self.held(other), before)

    def test_a_removed_customer_leaves_nothing_and_takes_nothing_of_the_others(self):
        gone, stays = self.person(), self.person()
        for who in (gone, stays):
            self.each(lambda s: s.save(library.memory(who, "MEM#1", "walrus tuba"), mode=MODE_SYNC))
            exchange = library.exchange(who, "C-1", f"M-{who}", "Where is the walrus?", "Near the tuba, asleep.")
            self.each(lambda s: s.save(exchange, mode=MODE_BATCH))
        self.each(lambda s: s.sweep())
        for who in (gone, stays):
            self.each(lambda s: s.save(library.memory(who, "MEM#2", "walrus tuba"), mode=MODE_BATCH))
        report = self.each(lambda s: s.rag.delete_partition(gone, target=s.targets[gone]))
        self.assertEqual((report.text, report.vectors, report.pending, report.jobs, report.undiscarded), (3, 1, 2, 1, 0))
        self.finish_jobs()
        self.each(lambda s: s.sweep())
        self.finish_jobs()
        self.assertEqual(self.found(gone, "walrus tuba"), set())
        self.assertEqual(self.found(stays, "walrus tuba"), {"MEM#1", f"M-{stays}", "MEM#2"})
        for stack in self.both:
            self.assertEqual((stack.rag.text.count(gone), stack.rag.vectors.count(gone, self.MAIN)), (0, 0))
            self.assertEqual((stack.rag.text.count(stays), stack.rag.vectors.count(stays, self.MAIN)), (3, 3))
            self.assertEqual({gone, stays} & set(stack.rag.pending.partitions_overdue(AT * 2)), set())


class _Remembered:
    """A vendor that embeds a text once: both stacks are given the same vectors, for the price of one."""

    def __init__(self, vendor):
        self.name, self.batch = vendor.name, vendor.batch
        self._vendor = vendor
        self._made: dict = {}

    def embed(self, texts, *, spec, key, input_type="document", groups=None):
        absent = [text for text in dict.fromkeys(texts) if (input_type, text) not in self._made]
        if absent:
            made = self._vendor.embed(absent, spec=spec, key=key, input_type=input_type).vectors
            self._made.update(((input_type, text), vector) for text, vector in zip(absent, made))
        return EmbedResult([self._made[(input_type, text)] for text in texts], None, 1)

    def limits(self, spec):
        return self._vendor.limits(spec)

    def available(self, spec, key):
        return self._vendor.available(spec, key)


@unittest.skipUnless(HAS_RUNTIME, "onnxruntime and tokenizers are needed")
@unittest.skipUnless(HAS_GRANITE, f"the granite files are not in {MODELS_DIR} (RAG_TEST_MODELS_DIR names another folder)")
class GraniteStacksTest(_BothStacks):
    """With the model the Mac app bundles, through its own vendor: real cosines, real floor."""

    @classmethod
    def setUpClass(cls):
        from encoding_library.adapters.onnx_vendor import OnnxVendor

        name = f"granite-{_RUN}"
        manifest = json.loads((GRANITE_DIR / "manifest.json").read_text(encoding="utf-8"))
        spec = replace(spec_from_manifest(manifest, str(GRANITE_DIR)), id=name, name=name)
        cls.specs = (spec,)
        cls.targets = {who: EmbedTarget(name) for who in (ANN, BEN, CAM)}
        cls._vendor = _Remembered(OnnxVendor())
        super().setUpClass()

    @classmethod
    def vendors(cls, clock):
        return {"onnx": cls._vendor}

    @classmethod
    def build(cls):
        for stack in cls.both:
            everywhere(cls.entries, lambda entry: stack.save(entry, mode=MODE_SYNC))

    def test_every_chunk_has_its_vector(self):
        for stack in self.both:
            for partition in (ANN, BEN, CAM):
                self.assertEqual(stack.rag.vectors.count(partition, self.specs[0]), stack.rag.text.count(partition))

    def test_a_search_of_everything(self):
        self.assert_alike(self.compared({}))

    def test_a_search_within_a_space(self):
        self.assert_alike(self.compared({"scopes": ["chat"]}))

    def test_a_search_within_conversations(self):
        parents = sorted({e.parent for e in self.entries if e.partition == ANN and e.parent})
        self.assert_alike(self.compared({"parents": parents[::2]}))

    def test_a_search_with_grants(self):
        self.assert_alike(self.compared({"grants": self.grants()}), granted=True)


if __name__ == "__main__":
    unittest.main()
