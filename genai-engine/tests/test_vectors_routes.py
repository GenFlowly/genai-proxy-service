"""The account's vectors in its own Zilliz, written by the engine (UA-637):
the upsert and delete routes, a collection's metadata, the refusals, and the
background re-embed, all against a fake Milvus client. No vendor or cluster
is reached. Run with `python -m unittest tests.test_vectors_routes`."""
import functools
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from encoding_library.utils.model_registry import EMBEDDING_MODEL_DIMENSIONS
from graph import chunker
from ports.cloud import reembed
from ports.cloud import vectors as cloud_vectors
from routes import vectors as route
from tests import row_filter
from tests.service_auth_support import guarded_app, signed_client

CUSTOMER = "cust-1"
MODEL = "voyage/voyage-4-large"
REVISION = None


class VectorDBNotConfigured(Exception):
    """Named as the library names it; the route tells it by name."""


class FakeField:
    def __init__(self, **kw):
        self.name = kw["field_name"]
        self.is_partition_key = kw.get("is_partition_key", False)


class FakeSchema:
    def __init__(self, description):
        self.description = description
        self.fields = []

    def add_field(self, **kw):
        self.fields.append(FakeField(**kw))


class FakeIndexParams:
    def add_index(self, **kw):
        pass


class FakeMilvus:
    """Collections as dicts of rows by id: rows that share an id are one, as Milvus deletes them."""

    def __init__(self):
        self.collections: dict[str, dict] = {}
        self.calls: list[tuple] = []

    def create_schema(self, auto_id, enable_dynamic_field, description):
        return FakeSchema(description)

    def prepare_index_params(self):
        return FakeIndexParams()

    # --- metadata -----------------------------------------------------------------
    def list_collections(self):
        return sorted(self.collections)

    def has_collection(self, name):
        return name in self.collections

    def describe_collection(self, name):
        return {"description": self.collections[name]["description"]}

    def create_collection(self, collection_name, schema=None, index_params=None):
        self.collections[collection_name] = {"description": schema.description, "rows": {},
                                             "fields": [f.name for f in schema.fields]}

    # --- rows ---------------------------------------------------------------------------
    def insert(self, collection_name, data):
        for row in data:
            self.collections[collection_name]["rows"][row["id"]] = dict(row)
        self.calls.append(("insert", collection_name, len(data)))
        return {"insert_count": len(data)}

    def delete(self, collection_name, filter=None):
        rows = self.collections[collection_name]["rows"]
        gone = [rid for rid, row in rows.items() if row_filter.matches(row, filter)]
        for rid in gone:
            del rows[rid]
        self.calls.append(("delete", collection_name, filter))
        return {"delete_count": len(gone)}

    def query(self, collection_name, filter=None, output_fields=None, limit=1000, offset=0):
        rows = [r for r in self.collections[collection_name]["rows"].values() if row_filter.matches(r, filter)]
        rows.sort(key=lambda r: r["id"])
        return [dict(r) for r in rows[offset:offset + limit]]

    def search(self, collection_name, data, filter=None, limit=10, output_fields=None):
        """The nearest by dot product."""
        rows = self.query(collection_name, filter, limit=len(self.collections[collection_name]["rows"]))
        hits = [{"id": r["id"], "distance": sum(a * b for a, b in zip(data[0], r["vector"])), "entity": r} for r in rows]
        return [sorted(hits, key=lambda h: -h["distance"])[:limit]]


def fake_vectors(client: FakeMilvus) -> cloud_vectors.ZillizVectors:
    return cloud_vectors.ZillizVectors(client_for=lambda customer_id: client)


def row(chunk_id, item, data_type, text, vector=(0.1, 0.2), **meta):
    number = chunk_id.rsplit("#", 1)[1] if "#" in chunk_id else chunk_id.rsplit("_", 1)[1]
    return {"id": chunk_id, "itemId": item, "chunk": int(number), "dataType": data_type, "text": text,
            "metadata": meta, "vector": list(vector)}


class _Routes(unittest.TestCase):
    def setUp(self):
        types = patch.object(cloud_vectors, "_data_type", lambda: SimpleNamespace(VARCHAR="VARCHAR", FLOAT_VECTOR="FLOAT_VECTOR",
                                                                                 INT64="INT64"))
        types.start()
        self.addCleanup(types.stop)
        self.milvus = FakeMilvus()
        self.vectors = fake_vectors(self.milvus)
        patcher = patch.object(route, "_vectors", self.vectors)
        patcher.start()
        self.addCleanup(patcher.stop)
        # The size of the vectors these tests write.
        sizes = patch.dict(EMBEDDING_MODEL_DIMENSIONS, {("voyage", "voyage-4-large"): 2})
        sizes.start()
        self.addCleanup(sizes.stop)
        reembed._runs.clear()
        self.client = signed_client(guarded_app(route.router))

    def post(self, path, body, customer=CUSTOMER):
        headers = {"X-Customer-Id": customer} if customer else {}
        return self.client.post(path, json=body, headers=headers)

    def upsert(self, rows, customer=CUSTOMER, **extra):
        return self.post("/vectors/upsert", {"model": MODEL, "modelRevision": REVISION, "chunkParams": chunker.PARAMS,
                                             "rows": rows, **extra}, customer=customer)


class UpsertTest(_Routes):
    def test_rows_land_in_their_types_collections_which_carry_the_model_revision_and_chunk_params(self):
        response = self.upsert([
            row("message:M1#0", "M1", "conversation", "the train to Lisbon", parent="C1", createdAt="2026-12-20T10:00:00Z"),
            row("message:M1#1", "M1", "conversation", "leaves at nine", parent="C1"),
            row("instruction:I1#0", "I1", "instructions", "answer in haiku", version=2, title="Haiku"),
        ])
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"upserted": 3})
        self.assertEqual(sorted(self.milvus.collections), ["conversation_voyage_4_large", "instructions_voyage_4_large"])
        meta = json.loads(self.milvus.collections["conversation_voyage_4_large"]["description"])
        self.assertEqual((meta["model_type"], meta["model_name"], meta["dim"]), ("voyage", "voyage-4-large", 2))
        self.assertIsNone(meta["model_revision"])
        self.assertEqual(meta["chunk_params"], chunker.PARAMS)
        stored = self.milvus.collections["conversation_voyage_4_large"]["rows"]["message:M1#0"]
        self.assertEqual((stored["customer_id"], stored["conversation_key"], stored["message_key"], stored["note_value"],
                          stored["client"], stored["created_at"]),
                         (CUSTOMER, "C1", "M1", "the train to Lisbon", "MAC_APP", "2026-12-20T10:00:00Z"))
        instruction = self.milvus.collections["instructions_voyage_4_large"]["rows"]["instruction:I1#0"]
        self.assertEqual((instruction["instruction_key"], instruction["version"], instruction["title"]), ("I1", 2, "Haiku"))
        self.assertIn("category", self.milvus.collections["instructions_voyage_4_large"]["fields"])
        self.assertIn("customer_id", self.milvus.collections["conversation_voyage_4_large"]["fields"])

    def test_an_item_pushed_again_replaces_its_chunks_so_both_hosts_embedding_it_store_it_once(self):
        self.upsert([row("M1_0", "M1", "conversation", "old chunking, cloud made", parent="C1"),
                     row("M1_1", "M1", "conversation", "second old chunk", parent="C1")])
        self.upsert([row("message:M1#0", "M1", "conversation", "the whole message, one chunk", parent="C1")])
        rows = self.milvus.collections["conversation_voyage_4_large"]["rows"]
        self.assertEqual(sorted(rows), ["message:M1#0"])

    def test_a_collection_of_another_revision_or_size_refuses_the_rows_and_starts_no_re_embed(self):
        self.upsert([row("memory:MEM#1#0", "MEM#1", "memory", "likes jazz")])
        for case in ({"rows": [row("memory:MEM#2#0", "MEM#2", "memory", "peanuts")], "modelRevision": "r2"},
                     {"rows": [row("memory:MEM#2#0", "MEM#2", "memory", "peanuts", vector=(0.1, 0.2, 0.3))]}):
            with self.subTest(case=case), patch.object(reembed, "start") as start:
                response = self.upsert(**case)
                self.assertEqual(response.status_code, 409)
                self.assertEqual(response.json()["code"], "VECTORS_COLLECTION_STALE")
                self.assertEqual(response.json()["params"]["collection"], "memory_voyage_4_large")
                start.assert_not_called()
                self.assertEqual(sorted(self.milvus.collections["memory_voyage_4_large"]["rows"]), ["memory:MEM#1#0"])

    def test_without_a_vector_db_the_rows_are_refused_with_the_clouds_code(self):
        def missing(customer_id):
            raise VectorDBNotConfigured(customer_id)

        with patch.object(route, "_vectors", cloud_vectors.ZillizVectors(client_for=missing)):
            response = self.upsert([row("memory:MEM#1#0", "MEM#1", "memory", "x")])
        self.assertEqual((response.status_code, response.json()["code"]), (409, "VECTOR_DB_NOT_CONFIGURED"))

    def test_bad_bodies_and_too_many_rows_are_refused_before_anything_is_written(self):
        self.assertEqual(self.upsert([row("m#0", "M", "memory", "x")], customer=None).status_code, 400)
        self.assertEqual(self.upsert([]).status_code, 400)
        self.assertEqual(self.post("/vectors/upsert", {"model": "granite", "rows": [row("m#0", "M", "memory", "x")]}).status_code, 400)
        self.assertEqual(self.upsert([row("m#0", "M", "turn", "imported history never comes here")]).status_code, 400)
        self.assertEqual(self.upsert([row("m#0", "M", "memory", "x", vector=(0.1,)), row("n#0", "N", "memory", "y")]).status_code, 400)
        with patch.object(route, "MAX_ROWS_PER_CALL", 1):
            response = self.upsert([row("m#0", "M", "memory", "x"), row("n#0", "N", "memory", "y")])
        self.assertEqual((response.status_code, response.json()["params"]["max"]), (413, "1"))
        self.assertEqual(self.milvus.collections, {})


class DeleteTest(_Routes):
    def test_items_go_from_every_collection_of_the_model_and_only_the_customers_rows(self):
        self.upsert([row("message:M1#0", "M1", "conversation", "a", parent="C1"), row("part:P1#0", "P1", "parts", "b")])
        parts = self.milvus.collections["instructions_voyage_4_large"]["rows"]
        parts["theirs"] = {"id": "theirs", "customer_id": "cust-2", "instruction_key": "", "part_key": "P1"}
        response = self.post("/vectors/delete", {"model": MODEL, "itemIds": ["M1", "P1"]})
        self.assertEqual(response.json(), {"deleted": 2})
        self.assertEqual(self.milvus.collections["conversation_voyage_4_large"]["rows"], {})
        self.assertEqual(sorted(parts), ["theirs"])

    def test_a_delete_names_its_items(self):
        self.assertEqual(self.post("/vectors/delete", {"model": MODEL, "itemIds": []}).status_code, 400)
        self.assertEqual(self.post("/vectors/delete", {"model": MODEL, "itemIds": ["x"], "dataType": "turn"}).status_code, 400)


class ReembedTest(_Routes):
    class Embedder:
        model_id = MODEL
        model_revision = None

        def __init__(self):
            self.texts = []

        def embed(self, texts):
            self.texts += texts
            return [[1.0, float(len(t))] for t in texts]

    def test_stitching_puts_an_overlapped_item_back_together(self):
        self.assertEqual(reembed.stitch(["one two three", "three four five", "five six"]), "one two three four five six")
        self.assertEqual(reembed.stitch(["alone"]), "alone")
        self.assertEqual(reembed.stitch(["abc", "xyz"]), "abcxyz")

    def test_the_run_moves_the_accounts_content_to_the_models_collection_on_the_one_chunker_and_clears_the_old(self):
        old = "conversation_text_embedding_3_small"
        self.milvus.collections[old] = {
            "description": json.dumps({"v": 1, "model_type": "openai", "model_name": "text-embedding-3-small", "dim": 2}),
            "rows": {}, "fields": []}
        long_text = "\n\n".join(f"paragraph {i} " + "word " * 300 for i in range(3))
        cut = len(long_text) // 2
        for i, text in enumerate([long_text[:cut + 40], long_text[cut:]]):
            self.milvus.collections[old]["rows"][f"M1_{i}"] = {"id": f"M1_{i}", "customer_id": CUSTOMER, "note_value": text,
                                                                "conversation_key": "C1", "message_key": "M1", "title": "",
                                                                "client": "web", "created_at": "2026-12-01T00:00:00Z"}
        self.milvus.collections[old]["rows"]["M2_0"] = {"id": "M2_0", "customer_id": CUSTOMER, "note_value": "short reply",
                                                         "conversation_key": "C1", "message_key": "M2", "client": "web",
                                                         "created_at": "2026-12-02T00:00:00Z"}
        self.milvus.collections[old]["rows"]["theirs"] = {"id": "theirs", "customer_id": "cust-2", "note_value": "not ours",
                                                           "conversation_key": "C9", "message_key": "M9"}
        embedder = self.Embedder()
        status = reembed.start(CUSTOMER, MODEL, vectors=self.vectors, embedder_for=lambda c, m: embedder, runner=lambda fn: fn(),
                               chats_indexed=lambda account: account == CUSTOMER)

        self.assertEqual((status["state"], status["items"], status["collections"]), ("done", 2, 1))
        new = self.milvus.collections["conversation_voyage_4_large"]
        self.assertEqual(json.loads(new["description"])["chunk_params"], chunker.PARAMS)
        expected_ids = [c["id"] for c in chunker.chunk_item("M1", long_text)] + ["M2#0"]
        self.assertEqual(sorted(new["rows"]), sorted(expected_ids))
        self.assertEqual(new["rows"]["M2#0"]["conversation_key"], "C1")
        self.assertEqual(new["rows"]["M2#0"]["created_at"], "2026-12-02T00:00:00Z")
        self.assertEqual(sorted(self.milvus.collections[old]["rows"]), ["theirs"])
        self.assertIn("short reply", embedder.texts)
        self.assertEqual(self.client.get("/vectors/reembed", headers={"X-Customer-Id": CUSTOMER}).json()["state"], "done")

    def test_a_run_cut_short_resumes_past_the_items_already_moved(self):
        old = "memory_text_embedding_3_small"
        self.milvus.collections[old] = {"description": None, "rows": {
            "MEM#1_0": {"id": "MEM#1_0", "customer_id": CUSTOMER, "note_value": "likes jazz", "memory_key": "MEM#1"},
            "MEM#2_0": {"id": "MEM#2_0", "customer_id": CUSTOMER, "note_value": "peanuts", "memory_key": "MEM#2"},
        }, "fields": []}
        self.upsert([row("MEM#1#0", "MEM#1", "memory", "likes jazz")])
        embedder = self.Embedder()
        reembed.start(CUSTOMER, MODEL, vectors=self.vectors, embedder_for=lambda c, m: embedder, runner=lambda fn: fn())
        self.assertEqual(embedder.texts, ["peanuts"])
        self.assertEqual(sorted(self.milvus.collections["memory_voyage_4_large"]["rows"]), ["MEM#1#0", "MEM#2#0"])

    def test_the_route_refuses_without_the_accounts_own_key_and_never_embeds(self):
        def no_key(customer_id, model):
            raise reembed.NoEmbeddingKey(customer_id)

        with patch.object(reembed, "account_embedder", no_key):
            response = self.post("/vectors/reembed", {"model": MODEL})
        self.assertEqual((response.status_code, response.json()["code"]), (409, "EMBEDDING_KEY_MISSING"))
        self.assertIsNone(reembed.status(CUSTOMER))

    def test_the_route_starts_one_run_at_a_time_and_answers_its_status(self):
        with patch.object(reembed, "account_embedder", lambda c, m: self.Embedder()), \
                patch.object(reembed, "_in_thread", lambda fn: None):
            first = self.post("/vectors/reembed", {"model": MODEL})
            second = self.post("/vectors/reembed", {"model": MODEL})
        self.assertEqual(first.status_code, 202)
        self.assertEqual((first.json()["state"], second.json()["state"]), ("running", "running"))
        self.assertEqual(first.json()["startedAt"], second.json()["startedAt"])


class ReembedChatsTest(_Routes):
    """UA-800: a run never touches chats unless the account turned "Index my chats" on, whatever started it."""

    OLD_CHATS = "conversation_text_embedding_3_small"
    OLD_MEMORIES = "memory_text_embedding_3_small"

    def setUp(self):
        super().setUp()
        self.embedder = ReembedTest.Embedder()
        self.milvus.collections[self.OLD_CHATS] = {"description": None, "fields": [], "rows": {
            "M1_0": {"id": "M1_0", "customer_id": CUSTOMER, "note_value": "a private chat", "conversation_key": "C1", "message_key": "M1"}}}
        self.milvus.collections[self.OLD_MEMORIES] = {"description": None, "fields": [], "rows": {
            "MEM#1_0": {"id": "MEM#1_0", "customer_id": CUSTOMER, "note_value": "likes jazz", "memory_key": "MEM#1"}}}
        self.reads = []

    def preferences(self, item=None, error=None):
        """CustomerPreferences as the run reads it: `item` for the account, or `error` raised."""
        def get_item(**kwargs):
            self.reads.append(kwargs)
            if error:
                raise error
            return {"Item": item} if item is not None else {}

        table = SimpleNamespace(get_item=get_item)
        ddb = SimpleNamespace(Table=lambda name: table if name == "CustomerPreferences" else self.fail(name))
        return patch("graph.credentials._shared_clients", lambda: (ddb, None))

    def assert_chats_untouched_and_memories_moved(self):
        self.assertEqual(self.embedder.texts, ["likes jazz"])
        self.assertEqual(sorted(self.milvus.collections[self.OLD_CHATS]["rows"]), ["M1_0"])
        self.assertNotIn("conversation_voyage_4_large", self.milvus.collections)
        self.assertEqual(sorted(self.milvus.collections["memory_voyage_4_large"]["rows"]), ["MEM#1#0"])

    def running_inline(self):
        """The routes' own runs, at once and on a fake embedder; everything else is the real one."""
        run = functools.partial(reembed.start, embedder_for=lambda c, m: self.embedder, runner=lambda fn: fn())
        return patch.object(reembed, "start", run)

    def test_a_key_change_leaves_chats_out_unless_the_preference_is_on(self):
        for item in (None, {}, {"indexChats": False}, {"indexChats": None}, {"indexChats": "true"}):
            with self.subTest(item=item):
                self.setUp()
                with self.preferences(item), self.running_inline(), patch.object(reembed, "account_embedder", lambda c, m: self.embedder):
                    response = self.post("/vectors/reembed", {"model": MODEL})
                self.assertEqual((response.status_code, response.json()["state"]), (202, "done"))
                self.assert_chats_untouched_and_memories_moved()
        self.assertEqual(self.reads, [{"Key": {"customerId": CUSTOMER}, "ProjectionExpression": "indexChats", "ConsistentRead": True}])

    def test_a_push_moves_nothing_whether_its_rows_are_taken_or_refused(self):
        self.upsert([row("part:P1#0", "P1", "parts", "tone")])
        with self.preferences({"indexChats": True}), self.running_inline():
            for extra, code in (({"chunkParams": {**chunker.PARAMS, "chunk_chars": 999}}, 200), ({"modelRevision": "r2"}, 409)):
                self.assertEqual(self.upsert([row("part:P2#0", "P2", "parts", "style")], **extra).status_code, code)
        self.assertEqual((self.embedder.texts, self.reads), ([], []))
        self.assertEqual(sorted(self.milvus.collections[self.OLD_CHATS]["rows"]), ["M1_0"])
        self.assertEqual(sorted(self.milvus.collections[self.OLD_MEMORIES]["rows"]), ["MEM#1_0"])

    def test_a_preference_that_cannot_be_read_leaves_chats_out_and_the_run_is_not_done(self):
        with self.preferences(error=RuntimeError("throttled")), self.running_inline(), patch.object(reembed.time, "sleep") as sleep:
            status = reembed.start(CUSTOMER, MODEL, vectors=self.vectors)
        self.assertEqual((status["state"], status["error"], status["items"], status["collections"]), ("failed", "CHAT_PREFERENCE_UNREADABLE", 1, 1))
        self.assertIsNotNone(status["finishedAt"])
        self.assertEqual((len(self.reads), sleep.call_count), (3, 2))
        self.assert_chats_untouched_and_memories_moved()

    def test_a_preference_read_at_the_second_try_moves_the_chats(self):
        reads = iter([RuntimeError("throttled")])

        def get_item(**kwargs):
            error = next(reads, None)
            if error:
                raise error
            return {"Item": {"indexChats": True}}

        ddb = SimpleNamespace(Table=lambda name: SimpleNamespace(get_item=get_item))
        with patch("graph.credentials._shared_clients", lambda: (ddb, None)), self.running_inline(), patch.object(reembed.time, "sleep"):
            status = reembed.start(CUSTOMER, MODEL, vectors=self.vectors)
        self.assertEqual((status["state"], status["items"]), ("done", 2))
        self.assertEqual(sorted(self.milvus.collections["conversation_voyage_4_large"]["rows"]), ["M1#0"])

    def test_turned_off_after_the_last_chat_moved_the_old_vectors_stay(self):
        self.upsert([row("M1#0", "M1", "conversation", "a private chat")])
        with self.running_inline():
            reembed.start(CUSTOMER, MODEL, vectors=self.vectors, chats_indexed=lambda account: False)
        self.assertEqual(sorted(self.milvus.collections[self.OLD_CHATS]["rows"]), ["M1_0"])

    def test_turned_off_in_the_middle_the_run_stops_before_the_next_chat_and_deletes_nothing(self):
        for i in (2, 3):
            self.milvus.collections[self.OLD_CHATS]["rows"][f"M{i}_0"] = {
                "id": f"M{i}_0", "customer_id": CUSTOMER, "note_value": f"chat {i}", "conversation_key": "C1", "message_key": f"M{i}"}
        embedded = self.embedder.texts

        def on_until_the_second_chat(account_id):
            return sum(text != "likes jazz" for text in embedded) < 2

        with self.running_inline():
            status = reembed.start(CUSTOMER, MODEL, vectors=self.vectors, chats_indexed=on_until_the_second_chat)
        self.assertEqual((status["state"], status["items"]), ("done", 3))
        self.assertEqual(len([t for t in embedded if t != "likes jazz"]), 2)
        self.assertEqual(len(self.milvus.collections[self.OLD_CHATS]["rows"]), 3)
        self.assertEqual(sorted(self.milvus.collections["memory_voyage_4_large"]["rows"]), ["MEM#1#0"])

    def test_chats_move_once_the_account_indexes_them(self):
        with self.preferences({"indexChats": True}), self.running_inline():
            reembed.start(CUSTOMER, MODEL, vectors=self.vectors)
        self.assertEqual(sorted(self.embedder.texts), ["a private chat", "likes jazz"])
        self.assertEqual(sorted(self.milvus.collections["conversation_voyage_4_large"]["rows"]), ["M1#0"])
        self.assertEqual(self.milvus.collections[self.OLD_CHATS]["rows"], {})


class DescriptionTest(unittest.TestCase):
    def test_a_collection_takes_only_vectors_of_its_own_revision_and_size(self):
        meta = json.loads(cloud_vectors.collection_description("voyage", "voyage-4", 1024, "r1", chunker.PARAMS))
        self.assertTrue(cloud_vectors.collection_takes(meta, "r1", 1024))
        self.assertFalse(cloud_vectors.collection_takes(meta, "r2", 1024))
        self.assertFalse(cloud_vectors.collection_takes(meta, None, 1024))
        self.assertFalse(cloud_vectors.collection_takes(meta, "r1", 512))

    def test_a_collection_that_names_no_revision_holds_a_vendors_model(self):
        for meta in ({"model_name": "voyage-4", "dim": 1024}, {}, None):
            with self.subTest(meta=meta):
                self.assertTrue(cloud_vectors.collection_takes(meta, None, 1024))
                self.assertFalse(cloud_vectors.collection_takes(meta, "r1", 1024))


if __name__ == "__main__":
    unittest.main()
