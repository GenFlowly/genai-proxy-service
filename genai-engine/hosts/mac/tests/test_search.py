"""Search on the Mac in-process (UA-620): the index, the indexer fed by the
storage port, hybrid ranking, the routes' shapes and the engine's search port.
A fake embedder stands in for granite (test_search_live runs the real one)."""
import asyncio
import hashlib
import json
import os
import pathlib
import shutil
import tempfile
import unittest

import numpy as np

import ports
from hosts.mac import db, search
from hosts.mac.routes import search as routes
from hosts.mac.storage import SqliteStorage
from hosts.mac.vectors import SqliteVectors

DIMS = 32


class FakeEmbedder:
    """Bag of words hashed into 32 dims: texts that share words are near."""

    model_id = "fake-embedder"
    revision = "r1"
    dims = DIMS
    loaded = True

    def __init__(self):
        self.calls = 0

    def _vector(self, text: str) -> list[float]:
        v = np.zeros(DIMS, dtype=np.float32)
        for word in text.lower().split():
            word = "".join(ch for ch in word if ch.isalnum())
            if word:
                v[int(hashlib.sha256(word.encode()).hexdigest(), 16) % DIMS] += 1.0
        n = np.linalg.norm(v)
        return (v / n if n else v).tolist()

    def embed(self, texts):
        self.calls += 1
        return [self._vector(t) for t in texts]

    def embed_query(self, text):
        return self._vector(text)


class _Index(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="srch")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.vectors = SqliteVectors(self.database)
        self.store = SqliteStorage(self.database, vectors=self.vectors)
        self.index = search.install(self.database, self.vectors, self.store)
        self.indexer = search.indexer()
        self.addCleanup(search.reset)
        ports.install("storage", self.store)
        self.addCleanup(ports.uninstall, "storage")
        self.embedder = FakeEmbedder()
        self.index.embedder = self.embedder

    def settle(self):
        self.indexer._apply_queued()
        self.indexer._embed_some(10_000)

    def conversation(self, account, cid, space="chat", title=None):
        self.store.put_item(account, "Conversation", {"conversationId": cid, "title": title or cid,
                                                       **({"space": space} if space == "build" else {})})

    def message(self, account, cid, mid, text, at="2026-12-20T10:00:00Z", prev=""):
        self.store.put_item(account, "Message", {"messageId": mid, "conversationId": cid, "text": text,
                                                  "role": "user", "createdAt": at, "previousMessageId": prev})


class IndexTest(_Index):
    def test_a_write_through_the_port_is_indexed_and_a_delete_removes_it(self):
        self.conversation("local", "C1")
        self.message("local", "C1", "M1", "the quarterly budget review moved to Thursday")
        self.settle()
        hits, mode = self.index.hybrid("budget review", ["local"], kinds=["message"])
        self.assertEqual(mode, "semantic")
        self.assertEqual([h.doc_id for h in hits], ["message:M1"])
        self.store.delete_item("local", "Message", {"messageId": "M1"})
        self.settle()
        self.assertEqual(self.index.hybrid("budget review", ["local"], kinds=["message"])[0], [])

    def test_unchanged_text_is_skipped_and_changed_text_replaces_its_chunks(self):
        doc = search.Doc("note:a.md", "note", "alpha beta", note=True)
        self.assertEqual(self.index.put("agent-data", doc), 1)
        self.assertIsNone(self.index.put("agent-data", doc))
        self.index.put("agent-data", search.Doc("note:a.md", "note", "gamma delta", note=True))
        self.assertEqual(self.index.keyword("alpha", ["agent-data"]), [])
        self.assertEqual(len(self.index.keyword("gamma", ["agent-data"])), 1)

    def test_keyword_finds_a_part_of_an_identifier_through_the_trigram_index(self):
        self.index.put("local", search.Doc("message:M1", "message", "call useVersionedDraft from the editor"))
        hits = self.index.keyword("VersionedDr", ["local"])
        self.assertEqual([h.doc_id for h in hits], ["message:M1"])
        self.assertEqual(self.index.keyword("useVersioned", ["local"])[0].doc_id, "message:M1")

    def test_a_long_text_is_cut_by_the_engine_chunker_with_item_ids(self):
        text = "\n\n".join(f"paragraph {i} " + "word " * 300 for i in range(4))
        self.index.put("local", search.Doc("message:M9", "message", text))
        ids = [r[0] for r in self.database.conn().execute(
            "SELECT id FROM search_chunks WHERE doc_id = 'message:M9' ORDER BY chunk")]
        self.assertGreater(len(ids), 1)
        self.assertEqual(ids[0], "message:M9#0")

    def test_accounts_stay_apart(self):
        self.message("local", "C1", "M1", "secret plan alpha")
        self.message("cust-2", "C2", "M2", "secret plan beta")
        self.settle()
        self.assertEqual([h.doc_id for h in self.index.hybrid("secret plan", ["local"])[0]], ["message:M1"])

    def test_without_an_embedder_search_is_by_words(self):
        self.index.embedder = None
        self.message("local", "C1", "M1", "garden tomatoes in august")
        self.settle()
        hits, mode = self.index.hybrid("tomatoes", ["local"])
        self.assertEqual(mode, "keyword")
        self.assertEqual(len(hits), 1)

    def test_a_pause_holds_the_vectors_and_keyword_search_still_works(self):
        self.indexer.pause(["battery"])
        self.message("local", "C1", "M1", "lunch with the design team")
        self.settle()
        self.assertEqual(self.index.pending_count(), 1)
        self.assertEqual(len(self.index.keyword("design", ["local"])), 1)
        self.indexer.pause([])
        self.settle()
        self.assertEqual(self.index.pending_count(), 0)

    def test_vectors_are_made_one_chunk_per_call(self):
        for i in range(5):
            self.message("local", "C1", f"M{i}", f"note number {i}")
        self.settle()
        self.assertEqual(self.embedder.calls, 5)

    def test_reconcile_finds_rows_written_around_the_port_and_drops_gone_ones(self):
        self.database.conn().execute(
            "INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'Message', 'M7', ?)",
            ('{"messageId": "M7", "conversationId": "C1", "text": "written around the port"}',))
        self.index.put("local", search.Doc("message:GONE", "message", "left behind"))
        out = self.indexer.reconcile()
        self.assertEqual(out["changed"], 1)
        self.assertEqual(out["removed"], 1)
        self.assertEqual([h.doc_id for h in self.index.keyword("written", ["local"])], ["message:M7"])

    def test_only_the_latest_version_of_an_instruction_is_indexed(self):
        self.store.put_item("local", "Instructions", {"instructionKey": "I1#1", "instructionId": "I1", "version": 1,
                                                       "name": "Old", "instructions": "speak like a pirate"})
        self.store.put_item("local", "Instructions", {"instructionKey": "I1#2", "instructionId": "I1", "version": 2,
                                                       "name": "New", "instructions": "answer in haiku"})
        self.settle()
        self.assertEqual(self.index.keyword("pirate", ["local"]), [])
        self.assertEqual([h.doc_id for h in self.index.keyword("haiku", ["local"])], ["instruction:I1"])

    def test_an_items_text_is_the_one_the_proxy_knows(self):
        """The proxy tells by it which passage a search found (CurrentTextTest reads the same file)."""
        path = pathlib.Path(__file__).resolve().parents[4] / "encoding-library/tests/fixtures/indexed_item_texts.json"
        for case in json.loads(path.read_text(encoding="utf-8"))["cases"]:
            if case["kind"] == "INSTRUCTION":
                doc = search._instruction_doc({"instructionId": "I1", "name": case["name"], "instructions": case["text"],
                                               "category": case["category"], "tags": case["tags"]})
            else:
                doc = search._part_doc({"partId": "P1", "name": case["name"], "text": case["text"]})
            with self.subTest(case["name"]):
                self.assertEqual(doc.text, case["mac"])

    def test_a_deleted_conversation_takes_its_messages_out(self):
        self.conversation("local", "C1")
        self.message("local", "C1", "M1", "holiday plans for the coast")
        self.settle()
        self.store.update_item("local", "Conversation", {"conversationId": "C1"}, {"is_delete": True})
        self.settle()
        self.assertEqual(self.index.keyword("holiday", ["local"]), [])

    def test_partition_attach_moves_the_index_and_removal_empties_it(self):
        self.message("local", "C1", "M1", "moving day checklist")
        self.settle()
        self.store.attach_partition("local", "cust-9")
        self.assertEqual(self.index.keyword("checklist", ["local"]), [])
        self.assertEqual(len(self.index.hybrid("checklist", ["cust-9"])[0]), 1)
        self.store.remove_partition("cust-9", delete_workflows=lambda ids: None)
        self.assertEqual(self.database.conn().execute("SELECT COUNT(*) FROM search_chunks").fetchone()[0], 0)
        self.assertEqual(self.database.conn().execute("SELECT COUNT(*) FROM search_fts").fetchone()[0], 0)


    def test_what_was_read_before_a_removal_isnt_indexed_after_it(self):
        def removed(*_args):
            self.store.remove_partition("cust-9", delete_workflows=lambda ids: None)

        def left():
            conn = self.database.conn()
            tables = ["search_docs", "search_chunks", *[r[0] for r in conn.execute("SELECT table_name FROM vector_collections")]]
            return {t: n for t in tables if (n := conn.execute(f"SELECT COUNT(*) FROM {t} WHERE account_id = 'cust-9'").fetchone()[0])}

        # While a changed row is being indexed, and while everything is.
        for index_it in (lambda: self.indexer.apply("cust-9", "Message", "M1"), self.indexer.reconcile):
            self.message("cust-9", "C1", "M1", "moving day checklist")
            with_scope = self.indexer._with_scope

            def then_removed(account, doc, with_scope=with_scope):
                scoped = with_scope(account, doc)
                removed()
                return scoped

            self.indexer._with_scope = then_removed
            index_it()
            self.indexer._with_scope = with_scope
            self.assertEqual(left(), {})
        # While its words are turned into vectors.
        self.message("cust-9", "C1", "M1", "moving day checklist")
        self.indexer._apply_queued()
        self.assertTrue(left())
        upsert = self.index.vectors.upsert

        def once_removed(*args, **kwargs):
            removed()
            return upsert(*args, **kwargs)

        self.index.vectors.upsert = once_removed
        self.indexer._embed_some(10)
        self.index.vectors.upsert = upsert
        self.assertEqual(left(), {})


class AccountModelTest(_Index):
    """The model follows the account (I-9 rule 30): a partition embeds on its
    account's vendor model once set, the rest stay on granite, a switch is a
    background re-embed, and search embeds the query once per model."""

    def vendor(self, model_id="voyage/voyage-4-large"):
        embedder = FakeEmbedder()
        embedder.model_id = model_id
        return embedder

    def rows(self, model, account):
        info = self.vectors.collection(model)
        if info is None:
            return 0
        return self.database.conn().execute(f"SELECT COUNT(*) FROM {info['table']} WHERE account_id = ?", (account,)).fetchone()[0]

    def test_a_partition_embeds_on_its_accounts_model_and_the_others_stay_on_granite(self):
        self.message("cust-1", "C1", "M1", "quarterly budget review")
        self.message("local", "C2", "M2", "this Mac's budget note")
        self.index.put("agent-data", search.Doc("note:a.md", "note", "imported budget history", note=True))
        vendor = self.vendor()
        self.assertTrue(self.index.set_account_embedder("cust-1", vendor))
        self.settle()
        self.assertEqual(self.rows(vendor.model_id, "cust-1"), 1)
        self.assertEqual(self.rows(self.embedder.model_id, "cust-1"), 0)
        self.assertEqual(self.rows(self.embedder.model_id, "local"), 1)
        self.assertEqual(self.rows(self.embedder.model_id, "agent-data"), 1)
        self.assertEqual(self.rows(vendor.model_id, "agent-data"), 0)
        self.assertEqual(self.vectors.collection(vendor.model_id)["chunk_params"]["chunker"], "paragraph-pack/v1")
        hits, mode = self.index.hybrid("budget", ["cust-1", "local", "agent-data"])
        self.assertEqual(mode, "semantic")
        self.assertEqual({h.doc_id for h in hits}, {"message:M1", "message:M2", "note:a.md"})
        self.assertEqual(vendor.calls, 1, "one gateway call for the batch")
        self.assertEqual(self.indexer.status()["accountModels"], {"cust-1": vendor.model_id})
        self.assertEqual(self.indexer.status()["chunks"]["indexed"], 3)

    def test_a_model_switch_drops_the_old_rows_and_re_embeds_the_partition_in_the_background(self):
        self.message("cust-1", "C1", "M1", "quarterly budget review")
        self.settle()
        self.assertEqual(self.rows(self.embedder.model_id, "cust-1"), 1)
        vendor = self.vendor()
        self.index.set_account_embedder("cust-1", vendor)
        self.assertEqual(self.rows(self.embedder.model_id, "cust-1"), 0)
        self.assertEqual(self.index.pending_count(), 1)
        self.assertEqual(self.index.hybrid("budget", ["cust-1"])[1], "keyword")
        self.settle()
        self.assertEqual(self.rows(vendor.model_id, "cust-1"), 1)
        self.assertFalse(self.index.set_account_embedder("cust-1", vendor), "the same model changes nothing")
        self.assertTrue(self.index.set_account_embedder("cust-1", None))
        self.assertEqual(self.rows(vendor.model_id, "cust-1"), 0)
        self.settle()
        self.assertEqual(self.rows(self.embedder.model_id, "cust-1"), 1)

    def test_a_vendor_model_that_fails_leaves_its_chunks_pending_and_granite_goes_on(self):
        class Failing(FakeEmbedder):
            model_id = "voyage/voyage-4-large"

            def embed(self, texts):
                raise RuntimeError("no network")

        self.message("cust-1", "C1", "M1", "quarterly budget review")
        self.message("local", "C2", "M2", "this Mac's note")
        self.index.set_account_embedder("cust-1", Failing())
        self.settle()
        self.assertEqual(self.index.pending_count("cust-1"), 1)
        self.assertEqual(self.rows(self.embedder.model_id, "local"), 1)

    def test_removed_documents_reach_the_listeners(self):
        gone = []
        self.index.removed_listeners.append(lambda account, ids: gone.append((account, ids)))
        self.message("cust-1", "C1", "M1", "to be deleted")
        self.settle()
        self.store.delete_item("cust-1", "Message", {"messageId": "M1"})
        self.settle()
        self.assertEqual(gone, [("cust-1", ["message:M1"])])


class RoutesTest(_Index):
    def test_unified_search_groups_by_conversation_and_keeps_its_space(self):
        self.conversation("local", "C1", "chat", "Trip")
        self.conversation("local", "C2", "build", "Refactor")
        self.message("local", "C1", "M1", "book the train to Lisbon")
        self.message("local", "C1", "M2", "the train leaves at nine")
        self.message("local", "C2", "M3", "the train of thought in the parser")
        self.settle()
        chat = routes.unified("local", "train", ["conversation"], "chat", 10)
        self.assertEqual([(r["type"], r["key"], r["title"], r["matchedChunks"]) for r in chat],
                         [("conversation", "C1", "Trip", 2)])
        self.assertEqual(chat[0]["match"], "semantic")
        build = routes.unified("local", "train", ["conversation"], "build", 10)
        self.assertEqual([r["key"] for r in build], ["C2"])

    def test_unified_search_covers_memories_and_never_a_folders_notes(self):
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "Prefers window seats",
                                                         "kind": "CORE", "category": "travel"})
        self.index.put("agent-data", search.Doc("note:global/memory/seats.md", "note", "window seats on trains",
                                                note=True, meta={"title": "Seats"}))
        self.settle()
        for types in (["memory"], ["memory", "notes"], list(routes.SEARCH_TYPES)):
            results = routes.unified("local", "window seats", types, "chat", 10)
            self.assertEqual([(r["type"], r["title"], r["snippet"]) for r in results],
                             [("memory", "Prefers window seats", "travel")])
        self.assertEqual(routes.unified("local", "window seats", ["notes"], "chat", 10), [])
        hits, _ = self.index.hybrid("window seats", ["agent-data"], kinds=["note"])
        self.assertEqual([h.doc_id for h in hits], ["note:global/memory/seats.md"])

    def test_instruction_search_answers_list_rows_best_first_and_blank_lists_all(self):
        for iid, name, text in (("I1", "Pirate", "speak like a pirate"), ("I2", "Haiku", "answer in haiku form")):
            self.store.put_item("local", "Instructions", {"instructionKey": f"{iid}#1", "instructionId": iid,
                                                           "version": 1, "name": name, "instructions": text})
        self.settle()
        found = routes._ranked("instruction", "local", "haiku", 10)
        self.assertEqual(found[0]["instructionId"], "I2")
        self.assertEqual(len(routes._ranked("instruction", "local", "", 10)), 2)

    def test_a_registered_lister_shapes_the_answer(self):
        self.store.put_item("local", "Instructions", {"instructionKey": "I1#1", "instructionId": "I1", "version": 1,
                                                       "name": "Pirate", "instructions": "speak like a pirate"})
        self.settle()
        routes.register_lister("instruction", lambda account: [{"id": "I1", "name": "Pirate", "shaped": True}])
        self.addCleanup(routes._listers.pop, "instruction", None)
        self.assertEqual(routes._ranked("instruction", "local", "pirate", 10), [{"id": "I1", "name": "Pirate", "shaped": True}])

    def test_part_search_by_meaning_and_words(self):
        from items.parts import row_key

        self.store.put_item("local", "Parts", {"partKey": row_key("P1", 1), "partId": "P1", "version": 1, "name": "Tone",
                                               "text": "Be warm and brief"})
        self.settle()
        self.assertEqual([p["partId"] for p in routes._ranked("part", "local", "warm", 10)], ["P1"])


class PortTest(_Index):
    def setUp(self):
        super().setUp()
        self.port = search.LocalSearchPort(self.index, self.store)

    def test_knowledge_leaves_out_the_exchanges_in_the_prompt(self):
        self.conversation("local", "C1", title="Garden")
        self.message("local", "C1", "U1", "when to plant garlic")
        self.message("local", "C1", "R1", "plant garlic in october", prev="U1")
        self.message("local", "C1", "U2", "garlic spacing")
        self.settle()
        found = self.port.knowledge("local", "plant garlic", top_n=5, min_score=0.0, exclude_message_ids={"R1"})
        self.assertEqual([r["entity"]["message_key"] for r in found], ["U2"])
        self.assertEqual(found[0]["conversation_title"], "Garden")
        self.assertEqual(found[0]["entity"]["conversation_key"], "C1")

    def test_memories_by_cosine_among_the_recallable(self):
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "allergic to peanuts"})
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#2", "text": "likes jazz"})
        self.settle()
        found = self.port.memories("local", "peanuts allergy", top_k=4, min_score=0.1, among={"MEM#1", "MEM#2"})
        self.assertEqual([k for k, _ in found], ["MEM#1"])
        self.assertEqual(self.port.memories("local", "peanuts", top_k=4, min_score=0.1, among={"MEM#2"}), [])

    def test_the_memory_node_recalls_through_the_port(self):
        from graph.nodes import memory as node

        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "allergic to peanuts",
                                                         "kind": "EPISODIC", "updatedAt": "2026-12-20T00:00:00Z"})
        self.settle()
        ports.install("search", self.port)
        self.addCleanup(ports.uninstall, "search")
        node._memory_cache.clear()
        out = asyncio.run(node.memory()({"memory_enabled": True, "customer_id": "local",
                                         "original_query": "allergic to peanuts?"}))
        self.assertIn("allergic to peanuts", out["recalled_memories_block"])


class HelpersTest(unittest.TestCase):
    def test_fusion_ranks_what_both_lists_hold_first(self):
        fused = search.reciprocal_rank_fusion([[1, 2, 3], [3, 4]])
        self.assertEqual(fused[0][0], 3)
        self.assertEqual(fused[0][2], [3, 1])

    def test_identifiers_and_queries(self):
        self.assertEqual(search.identifiers("use useVersionedDraft in src/a.ts with v2 and plain words"),
                         ["useVersionedDraft", "src/a.ts"])
        self.assertEqual(search.words_query('a "b" c*'), '"a" "b" "c"*')
        self.assertEqual(search.trigram_query("ab abc"), '"abc"')


if __name__ == "__main__":
    unittest.main()
