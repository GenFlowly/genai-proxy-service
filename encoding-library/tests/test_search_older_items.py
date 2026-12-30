"""Items from before the text index: their vectors are all there is of them.

The rows are the ones the Lambdas' processors build, the records are rows as
the proxy's repositories write them, and the text index starts EMPTY. Over
the fake Milvus, and over the server RAG_TEST_MILVUS_URI names.
"""
import importlib.util
import os
import sys
import unittest
import uuid
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import records_fixtures as fx  # noqa: E402
from conformance.fake_milvus import FakeMilvus  # noqa: E402
from encoding_library.adapters.memory import (  # noqa: E402
    HashVendor, MemoryPending, MemoryRecords, MemoryText, MemoryVectors, hash_vector,
)
from encoding_library.adapters.zilliz import ZillizVectors  # noqa: E402
from encoding_library.core import (  # noqa: E402
    Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow, embed_everything,
)
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.config import MODE_SYNC  # noqa: E402
from encoding_library.core.search.policy import recall_policy, search_policy, tool_policy  # noqa: E402
from encoding_library.core.types import (  # noqa: E402
    MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC, MODE_HYBRID, Chunk, ChunkRef,
)

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None
MILVUS_URI = os.environ.get("RAG_TEST_MILVUS_URI")
ME, OTHER = "CU-OLDER-ME", "CU-OLDER-OTHER"
QUERY = "blood pressure plan"
DIMS = 64
CREATED = "2026-06-01T08:00:00Z"


class Counting:
    """A store that keeps the names, and the sizes, of the calls it answers."""

    def __init__(self, inner, calls, name):
        self._inner, self._calls, self._name = inner, calls, name

    def __getattr__(self, method):
        real = getattr(self._inner, method)
        if not callable(real):
            return real

        def call(*args, **kwargs):
            sized = args[1] if method in ("hydrate", "texts") else args[0] if args else ()
            self._calls.append((f"{self._name}.{method}", len(sized) if hasattr(sized, "__len__") else 1))
            return real(*args, **kwargs)

        return call


class _Older:
    def connect(self):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.client = self.connect()
        name = f"older-{uuid.uuid4().hex[:10]}"
        self.spec = ModelSpec(id=f"hash/{name}", vendor="hash", name=name, dims=DIMS, max_tokens=512, floor=0.1)
        self.addCleanup(self._drop)
        self.rows = fx.SqliteSandbox()
        self.addCleanup(self.rows.close)
        self.text = MemoryText()
        self.vectors = ZillizVectors(lambda partition: self.client, consistency_level="Strong", own_cluster=True)
        self.calls = []
        self.vendor = HashVendor()
        self.rag = self.make(self.rows.records())

    def make(self, records, vectors=None):
        rag = Rag(RagConfig(), text=Counting(self.text, self.calls, "text"),
                  vectors=Counting(vectors or self.vectors, self.calls, "vectors"),
                  records=Counting(records, self.calls, "records") if records is not None else None,
                  vendors={"hash": self.vendor}, registry=StaticRegistry([self.spec]), pending=MemoryPending(),
                  may_embed=embed_everything)
        for kind in ("conversation", "memory", "instruction", "part"):
            rag.register_kind(kind)
        return rag

    def _drop(self):
        for name in self.client.list_collections():
            if name.endswith(self.spec.name.replace("-", "_")):
                self.client.drop_collection(name)

    # --- writing as the Lambdas do -------------------------------------------------
    def store(self, data_type, *items, customer=ME):
        """`items`: (raw_data, [chunk, ...]). One insert, as create_and_store_lambda's of each."""
        from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
        from encoding_library.processors.processor_factory import ProcessorFactory
        from encoding_library.utils.model_registry import build_collection_description
        from encoding_library.utils.vector_db import ensure_collection

        rows = []
        for raw, chunks in items:
            state = MemoryRequestInternalState(data_type=data_type, customer_id=customer, client="react-app", raw_data=raw,
                                               model_type="hash", model_name=self.spec.name)
            processor = ProcessorFactory.get_processor(state)
            rows += processor.prepare_for_vector_db(state, [{"text": c, "vector": hash_vector(c, DIMS)} for c in chunks])
        name = processor.get_collection_name(state)
        ensure_collection(self.client, name, *processor.get_collection_schema(
            dim=DIMS, description=build_collection_description("hash", self.spec.name, DIMS)))
        self.client.insert(collection_name=name, data=rows)

    def exchanges(self, *items, customer=ME, rows=True):
        """`items`: (message id, conversation id, space, [chunk, ...])."""
        for key, conversation, space, _ in items:
            if rows:
                self.rows.put("conversation", fx.conversation_row(customer, conversation, title=f"About {conversation}",
                                                                  space=space))
                self.rows.put("message", fx.message_row(customer, conversation, key, "assistant", "a long enough answer"))
        self.store("CONVERSATION", *[
            ({"message_key": key, "conversation_key": conversation, "text": "", "title": "", "created_at": CREATED}, chunks)
            for key, conversation, _, chunks in items], customer=customer)

    def instruction(self, key, *chunks, customer=ME, title="A title", deleted=False):
        self.rows.put("instruction", {**fx.instruction_row(customer, key, 1, title, "body"), "is_delete": deleted})
        self.store("INSTRUCTION", ({"instruction_id": key, "version": 1, "name": title, "instructions": "",
                                    "created_at": CREATED}, chunks), customer=customer)

    def search(self, rag=None, query=QUERY, **options):
        self.calls.clear()
        result = (rag or self.rag).search([ME], query, targets={ME: EmbedTarget(self.spec.id)}, **options)
        self.assertEqual(result.mode, MODE_HYBRID)
        return result

    def keys(self, *args, **options):
        return [item.key for item in self.search(*args, **options).items]

    def count(self, call):
        return sum(1 for name, _ in self.calls if name == call)


class _OlderItems(_Older):
    def test_an_edit_after_a_change_of_model_leaves_nothing_of_the_old_text(self):
        newer = replace(self.spec, id=f"{self.spec.id}-b", name=f"{self.spec.name}-b")
        self.addCleanup(lambda: [self.client.drop_collection(name) for name in self.client.list_collections()
                                 if name.endswith(newer.name.replace("-", "_"))])
        self.rag.registry = StaticRegistry([self.spec, newer])
        self.instruction("mine", QUERY, "blood pressure")
        self.instruction("mine-too", f"{QUERY} tram")
        self.instruction("mine", QUERY, customer=OTHER)
        self.rows.put("instruction", fx.instruction_row(ME, "mine", 2, "A title", "marble lantern"))
        target = EmbedTarget(newer.id)
        self.assertTrue(self.rag.ingest(self.rag.records.load(ME, "instruction", "mine"), target=target, mode=MODE_SYNC,
                                        targets=lambda partition: target).embedded)
        found = self.rag.search([ME], QUERY, targets={ME: target}, earlier=lambda partition, spec: EmbedTarget(spec.id))
        self.assertEqual([item.key for item in found.items], ["mine-too"])
        self.assertEqual((self.vectors.count(ME, self.spec, "instruction"), self.vectors.count(ME, newer, "instruction"),
                          self.vectors.count(OTHER, self.spec, "instruction")), (1, 1, 1))

    def test_every_kind_is_found_by_its_meaning_under_every_policy(self):
        chunk = "the pressure plan for next week, in full"
        self.exchanges(("m1", "c1", None, [chunk]))
        self.rows.put("memory", fx.memory_row(ME, "MEM#1", "Takes pressure pills", category="health"))
        self.store("MEMORY", ({"memory_key": "MEM#1", "memory_value": "", "created_at": CREATED}, [chunk]))
        self.rows.put("instruction", fx.instruction_row(ME, "i1", 4, "Coach", "Be kind"))
        self.store("INSTRUCTION", ({"instruction_id": "i1", "version": 4, "name": "Coach", "instructions": "x",
                                    "created_at": CREATED}, [chunk]))
        self.rows.put("part", fx.part_row(ME, "p1", 2, "Tone", "Warm"))
        self.store("PART", ({"part_id": "p1", "version": 2, "name": "Tone", "text": "x", "created_at": CREATED}, [chunk]))
        titles = {"m1": "About c1", "MEM#1": "Takes pressure pills", "i1": "Coach", "p1": "Tone"}
        for policy in (search_policy, tool_policy, recall_policy):
            with self.subTest(policy=policy.__name__):
                result = self.search(policy=policy(self.rag.config))
                self.assertEqual({item.key: item.title for item in result.items}, titles)
                for item, hit in zip(result.items, result.hits):
                    self.assertEqual((item.match, item.created_at, hit.text, hit.matched_terms, hit.keyword_rank),
                                     (MATCH_SEMANTIC, CREATED, chunk, 0, None))
                    self.assertGreater(item.score, 0.1)
                    self.assertEqual(item.snippet, "health" if item.key == "MEM#1" else chunk)
                self.assertEqual({i.key: i.scope for i in result.items if i.scope}, {"m1": "chat"})
        meta = {item.key: dict(item.meta) for item in result.items}
        self.assertEqual(meta["m1"], {"conversationId": "c1", "messageId": "m1"})
        self.assertEqual(meta["i1"], {"instructionId": "i1", "version": 4})

    def test_the_knowledge_tool_gets_each_chunk_and_a_search_the_best_one(self):
        chunks = ["introduction, nothing here", "the blood pressure plan", "a pressure cooker"]
        self.instruction("n1", *chunks)
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual([(h.ref.n, h.text) for h in result.hits], [(1, chunks[1]), (2, chunks[2])])
        result = self.search()
        self.assertEqual([(i.key, i.snippet) for i in result.items], [("n1", chunks[1])])
        self.assertEqual([name for name, _ in self.calls if name == "vectors.texts"], ["vectors.texts"])

    def test_an_item_is_worth_what_its_record_says(self):
        chunk = "the pressure plan"
        self.instruction("live", chunk)
        self.instruction("deleted", chunk, deleted=True)
        self.instruction("gone", chunk)
        self.rows.delete("instruction", {"instructionId": "gone", "version": 1}, account=ME)
        self.instruction("theirs", chunk, customer=OTHER)
        self.exchanges(("archived", "c-archived", None, [chunk]), ("m-gone", "c-gone", None, [chunk]))
        self.rows.put("conversation", fx.conversation_row(ME, "c-archived", archived_at="2026-12-21T00:00:00Z"))
        self.rows.delete("conversation", {"customerId": ME, "conversationId": "c-gone"}, account=ME)
        for policy in (search_policy, tool_policy, recall_policy):
            self.assertEqual(self.keys(policy=policy(self.rag.config)), ["live"])

    def test_without_a_record_store_nothing_vouches_for_it(self):
        self.instruction("n1", "the pressure plan")
        rag = self.make(None)
        self.assertEqual(self.keys(rag), [])
        self.text.put(Doc(ME, "instruction", "n1", "the pressure plan"), [Chunk(0, "the pressure plan")])
        self.assertEqual(self.keys(rag), ["n1"])

    def test_a_granted_item_without_words_is_not_found_and_with_them_it_is(self):
        """Its owner's vectors are never searched, so there is nothing to find it by before the text index has it."""
        chunk = "the pressure plan"
        for key in ("shared", "private", "shared-deleted"):
            self.instruction(key, chunk, customer=OTHER, deleted=key == "shared-deleted")
        self.instruction("mine", chunk)
        grants = {OTHER: [("instruction", "shared"), ("instruction", "shared-deleted")]}
        self.assertEqual({(i.partition, i.key) for i in self.search(grants=grants).items}, {(ME, "mine")})
        for key in ("shared", "private", "shared-deleted"):
            self.text.put(Doc(OTHER, "instruction", key, chunk), [Chunk(0, chunk)])
        for policy in (search_policy, tool_policy, recall_policy):
            result = self.search(query="pressure plan", grants=grants, policy=policy(self.rag.config))
            self.assertEqual({(i.partition, i.key) for i in result.items}, {(ME, "mine"), (OTHER, "shared")})
            self.assertEqual({h.text for h in result.hits}, {chunk})

    def test_a_scope_is_the_records_and_sixty_nearer_builds_do_not_hide_a_chat(self):
        self.exchanges(("chat", "c-chat", None, ["pressure cooker"]),
                       *[(f"b{n:02d}", f"c-build-{n % 7}", "build", [f"blood pressure plan {n}"]) for n in range(60)])
        self.instruction("n1", "the pressure plan")
        for policy in (search_policy, tool_policy, recall_policy):
            with self.subTest(policy=policy.__name__):
                policy = policy(self.rag.config)
                result = self.search(scopes=["chat"], policy=policy)
                self.assertEqual([(i.key, i.scope, i.snippet) for i in result.items], [("chat", "chat", "pressure cooker")])
                result = self.search(scopes=["build"], policy=policy, top_n=100)
                self.assertEqual((len(result.items), {i.scope for i in result.items}), (50, {"build"}))
        self.assertEqual(self.keys(scopes=["chat"], kinds=["instruction"]), [])
        self.assertEqual(self.keys(scopes=[]), [])

    def test_a_search_in_one_conversation_finds_its_exchanges_only(self):
        chunk = "the pressure plan"
        self.exchanges(("m1", "c1", None, [chunk]), ("m2", "c1", "build", [chunk]), ("m3", "c3", None, [chunk]))
        self.instruction("n1", chunk)
        self.assertEqual(set(self.keys(parents=["c3"])), {"m3"})
        self.assertEqual(set(self.keys(parents=["c1", "c9"])), {"m1", "m2"})
        self.assertEqual(self.keys(parents=["c9"]), [])

    def test_old_and_new_items_answer_together(self):
        self.instruction("old", "the pressure plan")
        self.instruction("old-far", "a plan")
        for key, body in (("new", "my blood pressure plan"), ("new-words", "blood pressure plan and much more to say of it")):
            self.rows.put("instruction", fx.instruction_row(ME, key, 1, key, body))
            self.text.put(Doc(ME, "instruction", key, body), [Chunk(0, body)])
        body = "my blood pressure plan"
        self.vectors.upsert(ME, "instruction", self.spec, [VectorRow("new", 0, hash_vector(body, DIMS), text=body)])
        result = self.search()
        self.assertEqual({i.key: i.match for i in result.items},
                         {"new": MATCH_BOTH, "old": MATCH_SEMANTIC, "new-words": MATCH_KEYWORD, "old-far": MATCH_SEMANTIC})
        self.assertEqual(result.items[0].key, "new")
        self.assertEqual({h.ref.key: h.text for h in result.hits}["old"], "the pressure plan")
        self.assertEqual((self.count("records.hydrate"), self.count("vectors.texts")), (1, 1))

    def test_an_old_item_saved_again_becomes_a_new_one_with_no_second_result(self):
        self.instruction("n1", "the blood pressure plan", "blood pressure plan, page two", "blood pressure plan, page three")
        for policy, results in ((search_policy, 1), (tool_policy, 3)):
            self.assertEqual(len(self.search(policy=policy(self.rag.config)).items), results)
        self.rows.put("instruction", fx.instruction_row(ME, "n1", 2, "Rewritten", "The blood pressure plan was rewritten."))
        doc = self.rows.records().load(ME, "instruction", "n1")
        self.vendor.online = False
        self.assertTrue(self.rag.ingest(doc, target=EmbedTarget(self.spec.id), mode="sync").queued)
        self.vendor.online = True
        # Its words are in the index, its old vectors still stand: the chunk that is there answers, the leftovers do not.
        for policy in (search_policy, tool_policy, recall_policy):
            result = self.search(policy=policy(self.rag.config))
            self.assertEqual([(i.key, i.title, i.match, h.ref.n, h.text) for i, h in zip(result.items, result.hits)],
                             [("n1", "Rewritten", MATCH_BOTH, 0, doc.text)])
        self.rag.embed_pending(targets={ME: EmbedTarget(self.spec.id)}.get, mode="sync")
        self.assertEqual(self.vectors.count(ME, self.spec, "instruction"), 1)
        for policy in (search_policy, tool_policy, recall_policy):
            result = self.search(policy=policy(self.rag.config))
            self.assertEqual([(i.key, i.match, h.text) for i, h in zip(result.items, result.hits)],
                             [("n1", MATCH_BOTH, doc.text)])
        self.assertEqual(self.count("vectors.texts"), 0)


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class OlderItemsFakeTest(_OlderItems, unittest.TestCase):
    def connect(self):
        return FakeMilvus()

    def test_a_chat_behind_a_thousand_nearer_builds_is_found_by_the_one_wider_search(self):
        self.exchanges(("chat", "c-chat", None, ["pressure cooker"]),
                       *[(f"b{n:04d}", f"c-build-{n % 40}", "build", [f"blood pressure plan {n}"]) for n in range(1000)])
        self.assertEqual(self.keys(scopes=["chat"]), ["chat"])
        self.assertEqual(self.count("vectors.search"), 2)

    def test_memories_are_not_searched_wider_for_a_scope_they_never_have(self):
        self.store("MEMORY", *[({"memory_key": f"MEM#{n}", "memory_value": "", "created_at": CREATED},
                                [f"blood pressure plan {n}"]) for n in range(210)])
        for n in range(210):
            self.rows.put("memory", fx.memory_row(ME, f"MEM#{n}", "body"))
        self.assertEqual(self.keys(scopes=["chat"]), [])
        self.assertEqual(self.count("vectors.search"), 1)
        self.assertEqual(self.keys(parents=["c1"]), [])
        self.assertEqual((self.count("vectors.search"), self.count("records.hydrate")), (1, 1))

    def test_a_text_that_cannot_be_read_leaves_the_result_without_a_snippet(self):
        self.instruction("n1", "the pressure plan", title="Heart")

        def failing(partition, refs, spec):
            raise RuntimeError("private words")

        self.vectors.texts = failing
        with self.assertLogs("encoding_library.core.search.hybrid", level="WARNING") as logs:
            result = self.search()
        self.assertEqual([(i.key, i.title, i.snippet) for i in result.items], [("n1", "Heart", "")])
        self.assertTrue(result.part_failed)
        self.assertNotIn("private", "".join(logs.output))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="search", operation="vector_texts"), 1)


@unittest.skipUnless(HAS_PYMILVUS and MILVUS_URI, "RAG_TEST_MILVUS_URI names no Milvus server")
class OlderItemsMilvusServerTest(_OlderItems, unittest.TestCase):
    def connect(self):
        from pymilvus import MilvusClient

        client = MilvusClient(uri=MILVUS_URI, token=os.environ.get("RAG_TEST_MILVUS_TOKEN", ""))
        self.addCleanup(client.close)
        return client


class CostTest(unittest.TestCase):
    """What a search asks of the stores, call by call."""
    SPEC = ModelSpec(id="hash/small", vendor="hash", name="small", dims=DIMS, max_tokens=512, floor=0.1)

    def setUp(self):
        self.text, self.vectors, self.records, self.calls = MemoryText(), MemoryVectors(), MemoryRecords(), []
        self.rag = Rag(RagConfig(), text=Counting(self.text, self.calls, "text"),
                       vectors=Counting(self.vectors, self.calls, "vectors"),
                       records=Counting(self.records, self.calls, "records"), vendors={"hash": HashVendor()},
                       registry=StaticRegistry([self.SPEC]), may_embed=embed_everything)

    def write(self, key, *chunks, text=True, record=True, vectors=None):
        doc = Doc(ME, "memory", key, " ".join(chunks))
        if record:
            self.records.put(doc, key.title())
        if text:
            self.text.put(doc, [Chunk(n, c) for n, c in enumerate(chunks)])
        self.vectors.upsert(ME, "memory", self.SPEC, [VectorRow(key, n, hash_vector(c, DIMS), text=c)
                                                    for n, c in enumerate(vectors or chunks)])

    def search(self, **options):
        self.calls.clear()
        # No chunk holds every word, so the words leg finds nothing and every chunk is read for the vector leg.
        result = self.rag.search([ME], QUERY + " zebra", targets={ME: EmbedTarget(self.SPEC.id)}, top_n=100, **options)
        return sorted(item.key for item in result.items)

    def reads(self):
        return [call for call in self.calls if call[0] in ("text.get", "records.hydrate", "vectors.texts")]

    def test_a_partition_whose_every_chunk_is_indexed_pays_nothing(self):
        for n in range(40):
            self.write(f"n{n:02d}", f"blood pressure plan {n}")
        self.assertEqual(len(self.search()), 40)
        self.assertEqual(self.reads(), [("text.get", 40), ("records.hydrate", 40)])
        self.assertEqual(sum(1 for name, _ in self.calls if name == "vectors.search"), 1)

    def test_leftovers_of_edits_cost_one_small_read(self):
        for n in range(20):
            self.write(f"n{n:02d}", f"blood pressure plan {n}")
        for n in range(3):
            self.write(f"edited{n}", "about something else now", vectors=["marble lantern", "blood pressure", "pressure plan"])
        self.assertEqual(len(self.search()), 20)
        self.assertEqual(self.reads(), [("text.get", 26), ("text.get", 3), ("records.hydrate", 20)])

    def test_a_deleted_items_vector_costs_no_read_of_its_own(self):
        for n in range(20):
            self.write(f"n{n:02d}", f"blood pressure plan {n}")
        self.write("deleted", "blood pressure plan", text=False, record=False)
        self.assertEqual(len(self.search()), 20)
        self.assertEqual(self.reads(), [("text.get", 21), ("records.hydrate", 21)])

    def test_a_full_answer_with_a_few_deleted_items_in_it_costs_no_read_of_its_own_either(self):
        for n in range(80):
            self.write(f"n{n:02d}", f"blood pressure plan {n}")
        for n in range(5):
            self.write(f"deleted{n}", "blood pressure plan", text=False, record=False)
        self.calls.clear()
        result = self.rag.search([ME], QUERY + " zebra", targets={ME: EmbedTarget(self.SPEC.id)}, top_n=20)
        self.assertEqual(len(result.items), 20)
        self.assertEqual(self.reads(), [("text.get", 50), ("records.hydrate", 50)])

    def test_an_absent_chunk_whose_item_was_read_anyway_is_not_asked_about(self):
        self.write("edited", "blood pressure", vectors=["blood pressure", "pressure plan"])
        self.assertEqual(self.search(), ["edited"])
        self.assertEqual(self.reads(), [("text.get", 2), ("records.hydrate", 1)])

    def test_old_items_cost_the_read_of_their_texts(self):
        for n in range(20):
            self.write(f"n{n:02d}", f"blood pressure plan {n}")
        self.write("old", "introduction", "blood pressure plan", text=False)
        self.write("old-short", "pressure plan", text=False)
        self.assertEqual(len(self.search()), 22)
        self.assertEqual(self.reads(), [("text.get", 22), ("text.get", 1), ("records.hydrate", 22), ("vectors.texts", 2)])

    def test_the_texts_are_those_of_the_results_shown_only(self):
        for n in range(45):
            self.write(f"old{n:02d}", f"blood pressure plan {n}", text=False)
        self.calls.clear()
        result = self.rag.search([ME], QUERY, targets={ME: EmbedTarget(self.SPEC.id)}, top_n=3)
        self.assertEqual(len(result.items), 3)
        self.assertEqual(self.reads(), [("text.get", 45), ("records.hydrate", 45), ("vectors.texts", 3)])

    def test_records_asked_before_the_cut_are_not_asked_again(self):
        for n in range(50):
            self.write(f"mine{n:02d}", f"blood pressure plan {n}", text=False)
        theirs = Doc(OTHER, "memory", "theirs", "blood pressure zebra")
        self.records.put(theirs, "Theirs")
        self.text.put(theirs, [Chunk(0, theirs.text)])
        self.calls.clear()
        result = self.rag.search([ME], QUERY + " zebra", grants={OTHER: [("memory", "theirs")]},
                                 targets={ME: EmbedTarget(self.SPEC.id)}, top_n=100, policy=tool_policy(self.rag.config))
        self.assertEqual(len(result.items), 51)
        self.assertEqual(self.reads(), [("text.get", 50), ("records.hydrate", 50), ("records.hydrate", 1), ("vectors.texts", 50)])
        self.assertEqual({h.ref: h.text for h in result.hits}[ChunkRef(OTHER, "memory", "theirs", 0)], theirs.text)

    def searches(self):
        return sum(1 for name, _ in self.calls if name == "vectors.search")

    def test_refused_items_in_front_do_not_hide_the_live_ones_behind_them(self):
        for n in range(120):
            self.write(f"archived{n:03d}", "blood pressure plan", text=False)
            self.records.hidden.add((ME, "memory", f"archived{n:03d}"))
        for n in range(12):
            self.write(f"live{n:02d}", f"pressure {n}", text=n % 2 == 0)
        self.assertEqual(self.search(), [f"live{n:02d}" for n in range(12)])
        self.assertEqual(self.searches(), 2)

    def test_a_few_refused_items_cost_no_second_search(self):
        for n in range(60):
            self.write(f"n{n:02d}", f"blood pressure plan {n}", text=n % 2 == 0)
        for n in range(5):
            self.write(f"deleted{n}", "blood pressure plan", text=False, record=False)
        self.calls.clear()
        result = self.rag.search([ME], QUERY + " zebra", targets={ME: EmbedTarget(self.SPEC.id)}, top_n=20)
        self.assertEqual((len(result.items), self.searches()), (20, 1))

    def test_an_answer_that_was_not_full_has_nothing_behind_it(self):
        for n in range(49):
            self.write(f"deleted{n}", "blood pressure plan", text=False, record=False)
        self.assertEqual((self.search(), self.searches()), ([], 1))


if __name__ == "__main__":
    unittest.main()
