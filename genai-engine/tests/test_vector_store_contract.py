"""What the engine relies on a vector store for, held by the stand-in its tests use (tests/fake_zilliz.py)
and by a real Milvus alike: every test here runs on both. A difference between the two is a failure here,
not a fault that the other tests can't see. For the real one see tests/real_milvus.py."""
import asyncio
import contextlib
import functools
import io
import threading
import time
import unittest
import uuid
from unittest import mock

from encoding_library.observability import JsonFormatter
from encoding_library.utils import platform_vector_db, vector_db
from encoding_library.utils.embedding_utils import EmbeddingKeyMissing
from encoding_library.utils.model_registry import EMBEDDING_MODEL_DIMENSIONS
from encoding_library.utils.vector_db import TenantGuardedClient, TenantIsolationError
from fastapi import HTTPException
from graph.fusion import MAX_KEYWORD_CHARS, MAX_KEYWORDS, like_filter, query_words
from ports.cloud import reembed
from ports.cloud import vectors as cloud_vectors
from ports.cloud.vectors import customer_filter, keyed_filter, row_id
from routes.search import SearchRequest, search
from tests import real_milvus
from tests.fake_zilliz import FakeMilvus, MilvusError, fake_vectors, partition_of
from tests.service_auth_support import signed_call

MODEL = "voyage/voyage-4-large"
MEMORIES, CHATS, INSTRUCTIONS = "memory_voyage_4_large", "conversation_voyage_4_large", "instructions_voyage_4_large"
OLD_MEMORIES = "memory_text_embedding_3_small"
ME = "CU1"
NEIGHBOUR = next(c for c in (f"CU{n}" for n in range(2, 1000)) if partition_of(c) == partition_of(ME))
STRANGER = next(c for c in (f"CU{n}" for n in range(2, 1000)) if partition_of(c) != partition_of(ME))
WINDOW = FakeMilvus.QUERY_WINDOW


def memory(row_id: str, customer: str = ME, item: str = "", text: str = "", vector=(1.0, 0.0), **more) -> dict:
    return {"id": row_id, "customer_id": customer, "vector": list(vector), "note_value": text or row_id, "title": "",
            "memory_key": item or row_id, "client": "web", "created_at": "2026-12-28", **more}


class _Contract:
    """The tests, for a class that has `connect`: a client on a server without collections."""

    # What the client raises for a request the server refuses.
    refusal: type

    def setUp(self):
        self.client = self.connect()
        self.vectors = fake_vectors(self.client)
        sizes = mock.patch.dict(EMBEDDING_MODEL_DIMENSIONS, {("voyage", "voyage-4-large"): 2})
        sizes.start()
        self.addCleanup(sizes.stop)

    def collection(self, data_type: str = "memory", model: str = MODEL) -> str:
        return self.vectors.ensure_collection(self.client, data_type, model, 2, None, {})

    def put(self, *rows: dict, into: str = MEMORIES) -> None:
        self.client.insert(collection_name=into, data=list(rows))

    def ids(self, filter: str, name: str = MEMORIES, **how) -> list[str]:
        found = self.client.query(collection_name=name, filter=filter, output_fields=["id"], consistency_level="Strong", **how)
        return [row["id"] for row in found]

    def count(self, customer: str = ME, name: str = MEMORIES) -> int:
        """The rows that are stored, those under one id each for itself."""
        found = self.client.query(collection_name=name, filter=customer_filter(customer), output_fields=["count(*)"], consistency_level="Strong")
        return found[0]["count(*)"]

    def guarded(self, customer: str = ME) -> TenantGuardedClient:
        return TenantGuardedClient(self.client, customer, "SAKcluster000001")

    # --- collections --------------------------------------------------------------
    def test_a_missing_collection_is_told_as_missing_and_refuses_every_other_call(self):
        self.assertFalse(self.client.has_collection(MEMORIES))
        self.assertEqual(self.client.list_collections(), [])
        for call in (lambda: self.client.describe_collection(MEMORIES),
                     lambda: self.client.query(collection_name=MEMORIES, filter=customer_filter(ME), output_fields=["id"], limit=1),
                     lambda: self.client.search(collection_name=MEMORIES, data=[[1.0, 0.0]], filter=customer_filter(ME), limit=1),
                     lambda: self.client.insert(collection_name=MEMORIES, data=[memory("a")]),
                     lambda: self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME))):
            with self.assertRaises(self.refusal):
                call()
        self.assertEqual(self.client.list_collections(), [])

    def test_a_collection_made_again_keeps_its_rows_and_its_description(self):
        """Two writers can find it missing at the same time."""
        name = self.collection()
        described = self.client.describe_collection(name)["description"]
        self.put(memory("a"))
        schema, index = cloud_vectors.schema_for(self.client, "memory", 2, described)
        self.client.create_collection(collection_name=name, schema=schema, index_params=index)
        self.assertEqual((self.ids(customer_filter(ME)), self.client.list_collections()), (["a"], [name]))
        self.assertEqual(self.client.describe_collection(name)["description"], described)

    # --- writes -------------------------------------------------------------------
    def test_a_row_the_schema_does_not_take_is_refused_and_nothing_of_its_call_is_written(self):
        self.collection()
        for wrong in (memory("b", title="x" * 513), memory("b", title="é" * 257), memory("b", vector=(1.0, 0.0, 0.0)),
                      memory("b", title=None), {k: v for k, v in memory("b").items() if k != "title"}):
            with self.assertRaises(self.refusal):
                self.put(memory("a"), wrong)
        self.assertEqual(self.count(), 0)
        self.put(memory("a", title="é" * 256))
        self.assertEqual(self.count(), 1)

    def test_an_insert_never_replaces_and_a_delete_takes_both_rows_of_an_id(self):
        self.collection()
        self.put(memory("a", text="first"))
        self.put(memory("a", text="second"))
        self.assertEqual((self.count(), self.ids(customer_filter(ME))), (2, ["a"]))
        self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME, 'id in ["a"]'))
        self.assertEqual(self.count(), 0)

    def test_a_delete_takes_every_row_of_the_partition_that_has_the_id_of_a_match(self):
        self.collection()
        for customer in (ME, NEIGHBOUR, STRANGER):
            self.put(memory("shared", customer), memory("own", customer))
        self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME, 'id == "shared"'))
        left = {customer: sorted(self.ids(customer_filter(customer))) for customer in (ME, NEIGHBOUR, STRANGER)}
        self.assertEqual(left, {ME: ["own"], NEIGHBOUR: ["own"], STRANGER: ["own", "shared"]})
        self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME, 'id == "none"'))
        self.assertEqual((self.count(), self.count(NEIGHBOUR), self.count(STRANGER)), (1, 1, 2))

    def test_a_delete_counts_the_rows_its_filter_matches(self):
        self.collection()
        self.put(memory("a"), memory("b"), memory("a", NEIGHBOUR))
        for keys, matches in ((["a", "none"], 1), (["none"], 0)):
            answer = self.client.delete(collection_name=MEMORIES, filter=keyed_filter(ME, "memory_key", keys))
            self.assertEqual(cloud_vectors.deleted_count(answer), matches)

    def test_a_delete_sees_the_write_before_it_and_leaves_the_one_after(self):
        self.collection()
        for n in range(5):
            self.put(memory("a", text=f"{n}"))
            self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME, 'memory_key == "a"'))
            self.put(memory("a", text=f"{n} again"))
            found = self.client.query(collection_name=MEMORIES, filter=customer_filter(ME), output_fields=["note_value"], consistency_level="Strong")
            self.assertEqual([row["note_value"] for row in found], [f"{n} again"])
            self.assertEqual(self.count(), 1)
            self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME))
            self.assertEqual(self.count(), 0)

    def test_a_write_and_a_delete_at_once_leave_other_items_alone_and_the_next_write_whole(self):
        self.collection()
        self.put(memory("kept"), memory("kept", STRANGER))
        failed = []

        def at_once(*calls):
            start = threading.Barrier(len(calls))

            def one(call):
                start.wait(real_milvus.CALL_SECONDS)
                try:
                    call()
                except Exception as error:
                    failed.append(error)
            threads = [threading.Thread(target=one, args=(call,)) for call in calls]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(2 * real_milvus.CALL_SECONDS)
            self.assertFalse([thread for thread in threads if thread.is_alive()])

        def write():
            self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME, 'id in ["a_0", "a_1"]'))
            self.put(memory("a_0", item="a"), memory("a_1", item="a"))

        def delete():
            self.client.delete(collection_name=MEMORIES, filter=customer_filter(ME, 'memory_key == "a"'))

        for _ in range(5):
            at_once(write, delete, write, delete)
            self.assertLessEqual(set(self.ids(customer_filter(ME))), {"a_0", "a_1", "kept"})
            write()
            self.assertEqual((sorted(self.ids(customer_filter(ME))), self.count()), (["a_0", "a_1", "kept"], 3))
        self.assertEqual((failed, self.ids(customer_filter(STRANGER))), ([], ["kept"]))

    # --- reads --------------------------------------------------------------------
    def test_a_strong_read_sees_the_write_before_it(self):
        self.collection()
        for n in range(20):
            self.put(memory(f"{n:02d}"))
            self.assertEqual(len(self.ids(customer_filter(ME))), n + 1)

    def test_an_answer_has_the_fields_asked_for_that_the_row_has(self):
        self.collection()
        self.put(memory("a", text="tea", written_at=5), memory("b", text="jazz"))
        found = self.client.query(collection_name=MEMORIES, filter=customer_filter(ME), output_fields=["note_value", "written_at"],
                                  consistency_level="Strong")
        self.assertEqual([dict(row) for row in found], [{"id": "a", "note_value": "tea", "written_at": 5}, {"id": "b", "note_value": "jazz"}])
        [whole] = self.client.query(collection_name=MEMORIES, filter=customer_filter(ME, 'id == "a"'), output_fields=["*"],
                                    consistency_level="Strong")
        self.assertEqual({**whole, "vector": [float(x) for x in whole["vector"]]}, memory("a", text="tea", written_at=5))

    def test_a_query_reaches_as_far_as_the_window_and_the_re_embed_reads_beyond_it(self):
        self.collection()
        everything = [f"{n:05d}" for n in range(WINDOW + 1000)]
        for start in range(0, len(everything), 2500):
            self.put(*(memory(row_id) for row_id in reversed(everything[start:start + 2500])))
        self.put(memory("theirs", STRANGER), memory("theirs too", NEIGHBOUR))
        mine = customer_filter(ME)
        self.assertEqual(self.ids(mine, limit=3), everything[:3])
        self.assertEqual(self.ids(mine, limit=1000, offset=WINDOW - 1000), everything[WINDOW - 1000:WINDOW])
        for beyond in ({"limit": 1000, "offset": WINDOW - 999}, {"limit": WINDOW + 1}):
            with self.assertRaises(self.refusal):
                self.ids(mine, **beyond)
        self.assertEqual(sorted(self.ids(mine)), everything)
        for client in (self.client, self.guarded()):
            with self.subTest(client=type(client).__name__):
                run = reembed.Reembed(ME, MODEL, self.vectors, None, lambda customer: True)
                self.assertEqual(sorted(row["id"] for row in run._rows(client, MEMORIES, None, ["id"])), everything)

    # --- filters ------------------------------------------------------------------
    def test_a_condition_on_a_field_the_row_does_not_have_is_never_met(self):
        self.collection("instructions")
        common = {"vector": [1.0, 0.0], "note_value": "text", "title": "", "client": "web", "created_at": "", "category": "", "customer_id": ME}
        self.put({**common, "id": "an instruction", "instruction_key": "I", "version": 1},
                 {**common, "id": "a part", "instruction_key": "", "part_key": "P", "version": 2}, into=INSTRUCTIONS)
        for condition, found in (('part_key == "P"', ["a part"]), ('part_key != "P"', []), ('part_key != ""', ["a part"]),
                                 ('part_key == ""', []), ('no_such_field == "x"', []), ("version >= 2", ["a part"]),
                                 ('instruction_key == "I" or version == 2', ["a part", "an instruction"]),
                                 (cloud_vectors.rows_of("instructions", "parts"), ["a part"]),
                                 (cloud_vectors.rows_of("instructions", "instructions"), ["an instruction"])):
            with self.subTest(condition=condition):
                self.assertEqual(sorted(self.ids(customer_filter(ME, condition), INSTRUCTIONS)), found)

    def test_a_value_is_found_as_it_is_whatever_it_holds(self):
        self.collection()
        keys = ['quo"te', "back\\slash", "back\\\\slash", 'both\\"', "per%cent", "perXcent", "under_score", "underXscore", "__both__", "xbothx",
                "\\%x", "\\_x", "it's", "(paren)] and", "(a+b)*", "a.b", "axb", "naïve 日本", "end\\", "endless"]
        self.put(*(memory(str(n), item=key, text=f"say {key} twice") for n, key in enumerate(keys)))
        for n, key in enumerate(keys):
            with self.subTest(key=key):
                self.assertEqual(self.ids(keyed_filter(ME, "memory_key", [key])), [str(n)])
                self.assertEqual(self.ids(customer_filter(ME, like_filter("note_value", [key]))), [str(n)])
        self.assertEqual(len(self.ids(keyed_filter(ME, "memory_key", keys))), len(keys))

    def test_a_like_filter_finds_words_in_the_cases_people_write(self):
        self.collection()
        self.put(memory("a", text="the train\nto Lisbon 100%"), memory("b", text="the train to lisbon, 100 miles"), memory("c", text="LISBON on iPhone"))
        for words, found in ((["train", "to"], ["a", "b"]), (["Lisbon"], ["a", "b", "c"]), (["lisbon"], ["a", "b", "c"]),
                             (["LISBON"], ["a", "b", "c"]), (["lisbon", "TRAIN"], ["a", "b"]), (["rain"], ["a", "b"]), (["lisbon", "Paris"], []),
                             (["iPhone"], ["c"]), (query_words("lisbon 100%"), ["a", "b"])):
            with self.subTest(words=words):
                self.assertEqual(self.ids(customer_filter(ME, like_filter("note_value", words))), found)

    def test_a_filter_that_cannot_be_read_is_refused(self):
        self.collection()
        self.put(memory("a"))
        for broken in ('customer_id == "CU1" and (', 'customer_id == "CU1', "customer_id CU1", 'customer_id == "CU1" and id != "a\nb"',
                       'customer_id == "CU1" and id != "a\\_b"', 'customer_id == "CU1" and note_value like "%a\\%"'):
            for call in (lambda: self.ids(broken), lambda: self.client.delete(collection_name=MEMORIES, filter=broken)):
                with self.subTest(broken=broken), self.assertRaises((self.refusal, AssertionError)):
                    call()
        self.assertEqual(self.count(), 1)

    def test_the_longest_filters_the_engine_makes_pass_and_the_guard_refuses_longer_ones(self):
        self.collection()
        keys = [f"{n:04d}".ljust(cloud_vectors.MAX_KEY_BYTES, "x") for n in range(2000)]
        self.put(memory("a", item=keys[0]), memory("b", item=keys[199]), memory("c", item=keys[1999]))
        longest = keyed_filter(ME, "memory_key", keys[:cloud_vectors.DELETE_KEYS_PER_CALL])
        too_long = keyed_filter(ME, "memory_key", keys)
        platform = self.guarded()
        self.assertEqual(len(platform.query(collection_name=MEMORIES, filter=longest, output_fields=["id"], consistency_level="Strong")), 2)
        for call in (lambda: platform.query(collection_name=MEMORIES, filter=too_long, output_fields=["id"]),
                     lambda: platform.search(collection_name=MEMORIES, data=[[1.0, 0.0]], filter=too_long, limit=1),
                     lambda: platform.delete(collection_name=MEMORIES, filter=too_long)):
            with self.assertRaises(TenantIsolationError):
                call()
        self.assertEqual(self.ids(too_long), ["a", "b", "c"])
        platform.delete(collection_name=MEMORIES, filter=longest)
        self.assertEqual(self.ids(customer_filter(ME)), ["c"])

        words = query_words(" ".join(f"_\\{n}" + "_a" * MAX_KEYWORD_CHARS for n in range(MAX_KEYWORDS + 1)))
        self.assertEqual([len(word) for word in words], [MAX_KEYWORD_CHARS] * MAX_KEYWORDS)
        self.put(memory("d", text=" ".join(words).upper()))
        self.assertEqual([row["id"] for row in platform.query(collection_name=MEMORIES, filter=customer_filter(ME, like_filter("note_value", words)),
                                                              output_fields=["id"], consistency_level="Strong")], ["d"])

    # --- search -------------------------------------------------------------------
    def test_a_search_answers_the_customers_nearest_rows_by_cosine_with_the_fields_asked_for(self):
        self.collection()
        self.put(memory("far", vector=(0.0, 1.0)), memory("near", vector=(3.0, 0.3)), memory("same", vector=(0.5, 0.0)),
                 memory("theirs", NEIGHBOUR), memory("theirs too", STRANGER))
        found = self.client.search(collection_name=MEMORIES, data=[[2.0, 0.0]], filter=customer_filter(ME), limit=2,
                                   output_fields=["memory_key", "no_such_field"], search_params={"metric_type": "COSINE"}, **self.strong)
        self.assertEqual([[hit["id"] for hit in hits] for hits in found], [["same", "near"]])
        self.assertAlmostEqual(found[0][0]["distance"], 1.0, places=4)
        self.assertEqual(dict(found[0][0]["entity"]), {"memory_key": "same"})
        for limit in (0, WINDOW + 1):
            with self.assertRaises(self.refusal):
                self.client.search(collection_name=MEMORIES, data=[[1.0, 0.0]], filter=customer_filter(ME), limit=limit)

    def answer(self, query: str, vector=None) -> list[tuple]:
        """What the search route answers; without `vector` as for an account without an embedding key. Its reads
        aren't strong: they see what a strong one before them saw."""
        self.count()
        embedded = {"return_value": [{"vector": vector}]} if vector else {"side_effect": EmbeddingKeyMissing("voyage")}
        with mock.patch("routes.search.get_milvus_client", return_value=self.client), mock.patch("routes.search.customer_embedding_model"), \
                mock.patch("routes.search.create_embeddings", **embedded):
            found = asyncio.run(signed_call(search, SearchRequest(customer_id=ME, query=query)))["results"]
        return sorted((hit["key"], hit["match"]) for hit in found)

    def test_a_search_by_words_finds_them_in_any_case(self):
        self.collection()
        self.put(memory("a", text="A week in Lisbon"), memory("b", text="IMG_2041.png of lisbon"), memory("theirs", NEIGHBOUR, text="Lisbon"))
        for query, found in (("lisbon", ["a", "b"]), ("Lisbon", ["a", "b"]), ("WEEK lisbon", ["a"]), ("img_2041.PNG", []), ("img_2041", ["b"]), ("paris", [])):
            with self.subTest(query=query):
                self.assertEqual(self.answer(query), [(key, "keyword") for key in found])

    def test_a_search_whose_filter_is_refused_fails_or_answers_by_meaning_and_logs_no_word_of_it(self):
        self.collection()
        self.put(memory("a", text="a zebra"))
        with mock.patch("routes.search.like_filter", return_value='note_value like "%zebra\\%"'), mock.patch("content_logging.LOG_USER_CONTENT", False), \
                mock.patch("routes.search.count") as counted, self.assertNoLogs("pymilvus"):
            with self.assertLogs() as logs, self.assertRaises(HTTPException) as failed:
                self.answer("zebra")
            self.assertEqual((failed.exception.status_code, failed.exception.detail), (500, "Search failed"))
            with self.assertLogs() as more:
                self.assertEqual(self.answer("zebra", vector=[1.0, 0.0]), [("a", "semantic")])
        self.assertEqual(counted.call_args_list, [mock.call("keyword_search_failure_total", source="search")] * 2)
        told = "\n".join(logs.output + more.output)
        self.assertIn(f"Keyword search over '{MEMORIES}' failed", told)
        self.assertNotIn("zebra", told)

    def test_the_client_of_production_logs_every_failed_attempt_and_no_word_of_the_search(self):
        """get_milvus_client gives the routes a client that tries again and logs each error, which quotes the filter."""
        self.collection()
        self.put(memory("a", text="a zebra"))
        plain, clients = self.client, {}
        cluster = platform_vector_db.ClusterTarget("SAKcluster000001", "https://platform.example", "token")
        for name, assigned in (("own", None), ("platform", cluster)):
            with mock.patch.object(vector_db, "_cached_milvus_client", return_value=plain), mock.patch.object(platform_vector_db, "cached_cluster", return_value=assigned), \
                    mock.patch.object(vector_db, "get_zilliz_credentials", return_value=("https://own.example", "token")), \
                    mock.patch("graph.vector_db_endpoints.check_endpoint"):
                clients[name] = vector_db.get_milvus_client(ME, record_usage=False)
        self.enterContext(mock.patch.object(vector_db, "_record_cluster_op"))
        self.enterContext(mock.patch("encoding_library.utils.retry._delay_for", return_value=0))
        for name, client in clients.items():
            for vector, wrong in ((None, 'note_value like "%zebra\\%"'), ([1.0, 0.0], 'zebra ~ "x"')):
                with self.subTest(client=name, by="meaning" if vector else "words"), mock.patch("content_logging.LOG_USER_CONTENT", False), \
                        mock.patch("routes.search._row_filter", side_effect=lambda req, kind, data_type, also="": customer_filter(ME, wrong)), \
                        self.assertLogs() as logs, self.assertRaises(HTTPException) as failed:
                    self.client = client
                    try:
                        self.answer("zebra", vector=vector)
                    finally:
                        self.client = plain
                self.assertEqual(failed.exception.status_code, 500)
                attempts = [r for r in logs.records if r.name == "encoding_library.utils.retry"]
                self.assertEqual([r.levelname for r in attempts[:3]], ["WARNING", "WARNING", "ERROR"])
                formatted = [JsonFormatter("test").format(r) for r in logs.records] + logs.output
                self.assertNotIn("zebra", "\n".join(formatted))
                for record in attempts:
                    self.assertRegex(record.getMessage(), r": (AssertionError|MilvusException \(code \d+\))$")

    # --- what the engine makes of it ----------------------------------------------
    def push(self, item: str, numbers, text: str, customer: str = ME, client=None, kind: str = "conversation", **meta) -> None:
        port = self.vectors if client is None else fake_vectors(client)
        port.upsert(MODEL, [{"id": f"{kind}:{item}#{n}", "item_id": item, "chunk": n, "data_type": kind, "text": f"{text} {n}",
                             "metadata": {"parent": "C", **meta}, "vector": [1.0, 0.0]} for n in numbers], account_id=customer, chunk_params={})

    def texts(self, customer: str = ME, name: str = CHATS) -> list[str]:
        found = self.client.query(collection_name=name, filter=customer_filter(customer), output_fields=["note_value"], consistency_level="Strong")
        self.assertEqual(len(found), self.count(customer, name))
        return sorted(row["note_value"] for row in found)

    def test_customers_who_share_an_item_and_a_partition_keep_their_own_rows(self):
        for kind in ("instructions", "parts"):
            with self.subTest(kind=kind):
                for customer in (ME, NEIGHBOUR, STRANGER):
                    self.push("S", range(3), f"{kind} of {customer}", customer, kind=kind, version=1)
                self.push("S", range(3), f"{kind} of {ME}", kind=kind, version=1)
                self.push("S", [0, 1], "newer", kind=kind, version=2)
                self.assertEqual(self.texts(ME, INSTRUCTIONS), ["newer 0", "newer 1"])
                self.vectors.delete(MODEL, account_id=ME, item_ids=["S"])
                self.assertEqual(self.texts(ME, INSTRUCTIONS), [])
                for customer in (NEIGHBOUR, STRANGER):
                    self.assertEqual(self.texts(customer, INSTRUCTIONS), [f"{kind} of {customer} {n}" for n in range(3)])
                    self.vectors.delete(MODEL, account_id=customer, item_ids=["S"])

    def test_rows_with_the_names_of_now_and_of_before_are_found_replaced_and_deleted(self):
        self.collection()
        names = {"the pipeline's": row_id(ME, "K", 0)[:-1] + "{}", "the pipeline's of before": "K_{}", "a re-embed's of before": "K#{}",
                 "a push's of before": "memory:K#{}"}
        for whose, name in names.items():
            for then in ("replaced", "deleted"):
                with self.subTest(whose=whose, then=then):
                    self.put(*(memory(name.format(n), item="K", text=f"old {n}") for n in range(3)))
                    self.assertEqual(self.texts(ME, MEMORIES), ["old 0", "old 1", "old 2"])
                    if then == "replaced":
                        self.push("K", [0, 1], "new", kind="memory")
                        self.assertEqual(self.texts(ME, MEMORIES), ["new 0", "new 1"])
                    self.vectors.delete(MODEL, account_id=ME, item_ids=["K"])
                    self.assertEqual(self.texts(ME, MEMORIES), [])

    def test_a_pushed_text_is_whole_and_leaves_nothing_of_the_one_before(self):
        begin, end, whole = [0, 1], [2], [0, 1, 2]
        for n, calls in enumerate(([whole], [begin, end], [end, begin], [end, begin, end], [whole, whole])):
            for client in (self.client, self.guarded()):
                item = f"{n}{type(client).__name__}"
                with self.subTest(calls=calls, client=type(client).__name__):
                    self.push(item, range(5), "old", client=client)
                    for numbers in calls:
                        self.push(item, numbers, "new", client=client)
                    self.assertEqual(self.texts(), ["new 0", "new 1", "new 2"])
                    self.vectors.delete(MODEL, account_id=ME, item_ids=[item])
                    self.assertEqual(self.texts(), [])

    def test_a_re_embed_moves_every_text_and_empties_the_old_collection_of_the_customer_alone(self):
        class Vendor:
            model_id, model_revision, texts = MODEL, None, []

            def embed(self, texts):
                self.texts += texts
                return [[1.0, 0.0] for _ in texts]

        for customer, client in ((ME, self.client), (STRANGER, self.guarded(STRANGER))):
            with self.subTest(client=type(client).__name__):
                old = self.collection(model="openai/text-embedding-3-small")
                self.assertEqual(old, OLD_MEMORIES)
                self.put(*(memory(f"{who}-{n}_0", who, f"{who}-{n}", f"text {n}") for who in (ME, STRANGER) for n in range(5)), into=old)
                vendor = Vendor()
                vendor.texts = []
                with mock.patch.object(reembed, "READ_BATCH", 2):
                    run = reembed.Reembed(customer, MODEL, fake_vectors(client), lambda *asked: vendor, lambda who: True)
                    run.run()
                texts = [f"text {n}" for n in range(5)]
                other = STRANGER if customer == ME else ME
                self.assertEqual((sorted(vendor.texts), self.texts(customer, MEMORIES)), (texts, texts))
                self.assertEqual((self.texts(customer, old), self.texts(other, old)), ([], texts))
                self.client.drop_collection(old)

    def reembed(self, meanwhile=None, client=None) -> tuple:
        """A run for ME out of the older model's collection: how it ended, and the texts it had embedded.
        `meanwhile(texts)` happens while the vendor embeds them."""
        embedded = []

        class Vendor:
            model_id, model_revision = MODEL, None

            def embed(self, texts):
                embedded.extend(texts)
                if meanwhile:
                    meanwhile(texts)
                return [[1.0, 0.0] for _ in texts]

        state = reembed.start(ME, MODEL, vectors=self.vectors if client is None else fake_vectors(client), embedder_for=lambda *asked: Vendor(),
                              runner=lambda job: job(), chats_indexed=lambda customer: True)
        return state["state"], state["error"], embedded

    def older(self, *rows) -> None:
        for name in (OLD_MEMORIES, MEMORIES):
            if self.client.has_collection(name):
                self.client.drop_collection(name)
        self.collection(model="openai/text-embedding-3-small")
        self.put(*rows, into=OLD_MEMORIES)

    def replace(self, row_id: str, item: str, text: str) -> None:
        """What the pipeline does with an item that was saved again: a new row, here under the same id."""
        self.client.delete(collection_name=OLD_MEMORIES, filter=keyed_filter(ME, "memory_key", [item]))
        self.put(memory(row_id, item=item, text=text), into=OLD_MEMORIES)

    def test_a_text_that_comes_during_a_re_embed_moves_too(self):
        for name, client in (("own", None), ("platform", self.guarded())):
            with self.subTest(name):
                self.older(memory("A_0", item="A", text="first"), memory("A_0", STRANGER, "A", "theirs"))
                new = [memory("Z_0", item="Z", text="came meanwhile")]
                self.assertEqual(self.reembed(lambda texts: new and self.put(new.pop(), into=OLD_MEMORIES), client), ("done", None, ["first", "came meanwhile"]))
                self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["came meanwhile", "first"], []))
                self.assertEqual(self.texts(STRANGER, OLD_MEMORIES), ["theirs"])

    def test_a_text_replaced_during_a_re_embed_moves_as_it_is_now(self):
        """Before the item's turn, while it is embedded, and after it was written."""
        for during in ("a", "b", "c"):
            with self.subTest(during=during):
                self.older(*(memory(f"{item}_0", item=item, text=item.lower()) for item in "ABC"))
                newer = ["b, newer"]
                state, error, embedded = self.reembed(lambda texts: during in texts and newer and self.replace("B_0", "B", newer.pop()))
                self.assertEqual((state, error, self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), ("done", None, ["a", "b, newer", "c"], []))
                self.assertEqual(embedded, ["a", "b, newer", "c"] if during == "a" else ["a", "b", "b, newer", "c"] if during == "b" else ["a", "b", "c", "b, newer"])

    def test_a_row_that_names_no_item_is_never_deleted_unmoved(self):
        self.older(memory("A_0", item="A", text="first"), {**memory("lost", text="no item"), "memory_key": ""})
        for embedded in (["first"], []):
            self.assertEqual(self.reembed(), ("failed", "ROW_WITHOUT_ITEM", embedded))
            self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["first"], ["no item"]))

    def test_a_re_embed_that_leaves_rows_is_not_done_and_the_next_one_moves_them(self):
        self.older(memory("0_0", item="0", text="text 0"))
        coming = iter(range(1, 100))

        def one_more(texts):
            n = next(coming)
            self.put(memory(f"{n}_0", item=str(n), text=f"text {n}"), into=OLD_MEMORIES)

        self.assertEqual(self.reembed(one_more), ("failed", "ROWS_LEFT", ["text 0", "text 1"]))
        self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["text 0", "text 1"], ["text 2"]))
        self.assertEqual(self.reembed(), ("done", None, ["text 2"]))
        self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["text 0", "text 1", "text 2"], []))

    def test_a_text_that_comes_after_a_run_wrote_its_item_is_moved_by_the_next_run(self):
        def finished():
            self.assertEqual(self.reembed()[0], "done")

        def stopped_before_it_deleted():
            with mock.patch.object(reembed.Reembed, "_delete_through", side_effect=RuntimeError("stopped")):
                self.assertEqual(self.reembed()[0], "failed")

        def ended_with_rows_left():
            delete, late = reembed.Reembed._delete_through, iter(range(10))

            def changed_just_before(run, *args):
                self.replace("A_0", "A", f"after write {next(late)}")
                delete(run, *args)

            with mock.patch.object(reembed.Reembed, "_delete_through", changed_just_before):
                self.assertEqual(self.reembed()[:2], ("failed", "ROWS_LEFT"))

        for first_run in (finished, stopped_before_it_deleted, ended_with_rows_left):
            with self.subTest(first_run.__name__):
                self.older(memory("A_0", item="A", text="first"))
                first_run()
                self.replace("A_0", "A", "newer")
                self.assertEqual(self.reembed(), ("done", None, ["newer"]))
                self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["newer"], []))

    def test_what_a_run_wrote_before_it_stopped_is_not_paid_for_again(self):
        self.older(memory("A_0", item="A", text="first"))
        with mock.patch.object(reembed.Reembed, "_delete_through", side_effect=RuntimeError("stopped")):
            self.reembed()
        self.assertEqual(self.reembed(), ("done", None, []))
        self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["first"], []))

    def test_what_a_mac_wrote_over_a_moved_text_stays_and_the_old_rows_go(self):
        self.older(memory("A_0", item="A", text="first"))
        self.reembed()
        self.push("A", [0], "from the Mac", kind="memory")
        self.replace("A_0", "A", "older")
        self.assertEqual(self.reembed(), ("done", None, []))
        self.assertEqual((self.texts(name=MEMORIES), self.texts(name=OLD_MEMORIES)), (["from the Mac 0"], []))

    def test_a_run_that_is_not_done_is_counted_by_its_reason(self):
        self.older({**memory("lost", text="no item"), "memory_key": ""})
        with mock.patch.object(reembed, "count") as count:
            self.reembed()
        count.assert_called_once_with("reembed_not_done_total", result="ROW_WITHOUT_ITEM")

    def test_a_re_embed_deletes_in_batches_and_only_what_moved(self):
        items = [f"{n:03d}" for n in range(cloud_vectors.DELETE_KEYS_PER_CALL + 50)]
        self.older(*(memory(f"{item}_{n}", item=item, text=f"{item} part {n}") for item in items for n in (0, 1)))
        # Its first batch is gone by then.
        late = [lambda: self.put(memory("late_0", item="late", text="late"), into=OLD_MEMORIES)]
        with mock.patch.object(self.client, "delete", wraps=self.client.delete) as delete:
            state, error, _ = self.reembed(lambda texts: texts[0].startswith("240") and late and late.pop()())
        self.assertEqual((state, error, self.texts(name=OLD_MEMORIES)), ("done", None, []))
        self.assertEqual(len(self.texts(name=MEMORIES)), len(items) + 1)
        filters = [call.kwargs["filter"] for call in delete.call_args_list if call.kwargs["collection_name"] == OLD_MEMORIES]
        self.assertEqual(len(filters), 4)
        self.assertTrue(all(f.startswith(customer_filter(ME) + " and (id in [") for f in filters), filters[0][:80])


class StandInTest(_Contract, unittest.TestCase):
    refusal = MilvusError
    strong = {}

    def connect(self):
        return FakeMilvus(doubles=True)


class RealMilvusTest(_Contract, unittest.TestCase):
    strong = {"consistency_level": "Strong"}

    @classmethod
    def setUpClass(cls):
        from pymilvus.exceptions import MilvusException

        cls.refusal = MilvusException
        cls.uri = real_milvus.uri()
        cls.gone, cls.until = None, time.monotonic() + real_milvus.TESTS_SECONDS

    def connect(self):
        """In a database of the test's own, so that a server someone else uses keeps what it has."""
        from pymilvus import MilvusClient

        if self.gone:
            self.fail(f"Milvus doesn't answer any more: {self.gone}")
        if time.monotonic() > self.until:
            self.fail(f"The tests before this one took more than {real_milvus.TESTS_SECONDS}s")
        database = f"contract_{uuid.uuid4().hex}"
        try:
            server = MilvusClient(uri=self.uri, timeout=real_milvus.CALL_SECONDS)
            self.addCleanup(server.close)
            server.create_database(database, timeout=real_milvus.CALL_SECONDS)
        except self.refusal as error:
            type(self).gone = error
            raise
        self.addCleanup(server.drop_database, database, timeout=real_milvus.CALL_SECONDS)
        client = MilvusClient(uri=self.uri, db_name=database, timeout=real_milvus.CALL_SECONDS)
        self.addCleanup(client.close)
        # A call without a limit of its own is repeated for minutes when the server is gone.
        for call in ("list_collections", "has_collection", "describe_collection", "create_collection", "drop_collection",
                     "insert", "delete", "query", "search"):
            setattr(client, call, functools.partial(getattr(client, call), timeout=real_milvus.CALL_SECONDS))
        self.addCleanup(lambda: [client.drop_collection(name) for name in client.list_collections()])
        return client


class ServerTest(unittest.TestCase):
    """Whether the real one is asked for, skipped or required."""

    def setUp(self):
        environment = mock.patch.dict("os.environ")
        environment.start()
        self.addCleanup(environment.stop)
        for name in ("CI", real_milvus.REQUIRED_ENV, real_milvus.URI_ENV):
            real_milvus.os.environ.pop(name, None)

    def test_without_docker_the_real_tests_are_skipped_with_the_reason_and_where_they_are_required_they_fail(self):
        with mock.patch.object(real_milvus, "_missing", return_value="Docker doesn't answer"):
            with self.assertRaisesRegex(unittest.SkipTest, "Docker doesn't answer.*" + real_milvus.URI_ENV):
                real_milvus.uri()
            real_milvus.os.environ[real_milvus.REQUIRED_ENV] = "true"
            for ci in ("true", "false"):
                real_milvus.os.environ["CI"] = ci
                with self.assertRaisesRegex(RuntimeError, "Docker doesn't answer.*have to run"):
                    real_milvus.uri()

    def test_a_ci_job_that_does_not_require_the_real_tests_never_asks_docker_or_a_registry(self):
        real_milvus.os.environ["CI"] = "true"
        with mock.patch.object(real_milvus.subprocess, "run") as run, \
                self.assertRaisesRegex(unittest.SkipTest, real_milvus.REQUIRED_ENV):
            real_milvus.uri()
        run.assert_not_called()

    def test_what_is_missing_is_told_and_no_wait_for_it_is_without_an_end(self):
        def docker(**answers):
            def run(command, timeout, **_):
                answer = answers.get(command[1], "")
                if answer is None:
                    raise real_milvus.subprocess.TimeoutExpired(command, timeout)
                return mock.Mock(returncode=1 if answer else 0, stderr=answer, stdout="")
            return mock.patch.object(real_milvus.subprocess, "run", side_effect=run)

        missing = real_milvus._missing.__wrapped__
        with mock.patch.object(real_milvus.shutil, "which", return_value=None):
            self.assertEqual(missing(), "Docker isn't installed")
        with mock.patch.object(real_milvus.shutil, "which", return_value="docker"):
            for answers, told in (({"info": "no daemon"}, "Docker doesn't answer (docker info failed: no daemon)"),
                                  ({"info": None}, "Docker doesn't answer (docker info took more than 30s)"),
                                  ({"image": "none", "pull": "toomanyrequests"}, f"The image {real_milvus.IMAGE} can't be had (docker pull failed: toomanyrequests)"),
                                  ({"image": "none", "pull": None}, f"The image {real_milvus.IMAGE} can't be had (docker pull took more than {real_milvus.PULL_SECONDS}s)"),
                                  ({"image": "none"}, ""), ({"pull": "not asked for an image that is there"}, "")):
                with self.subTest(answers=answers), docker(**answers):
                    self.assertEqual(missing(), told)

    def test_a_server_that_ended_too_early_is_told_with_its_log_and_is_removed(self):
        for running, told in (("true", ""), ("false", "Milvus ended before the tests did.*lease lost")):
            calls = []

            def run(command, **_):
                calls.append(command[1])
                return mock.Mock(returncode=0, stdout=running if command[1] == "inspect" else "lease lost", stderr="")
            with self.subTest(running=running), mock.patch.object(real_milvus.subprocess, "run", side_effect=run), \
                    contextlib.redirect_stderr(io.StringIO()) as printed:
                real_milvus._remove("c1")
                self.assertRegex(printed.getvalue().replace("\n", " "), f"^{told}")
                self.assertEqual(bool(printed.getvalue()), bool(told))
                self.assertEqual(calls[-1], "rm")

    def test_a_server_that_is_named_is_the_one_used(self):
        real_milvus.os.environ[real_milvus.URI_ENV] = "http://127.0.0.1:1"
        with mock.patch.object(real_milvus, "_container", side_effect=AssertionError("started one")):
            self.assertEqual(real_milvus.uri(), "http://127.0.0.1:1")


if __name__ == "__main__":
    unittest.main()
