"""Parts and instructions share the instructions collections (UA-881): searches,
deletes, the vectors a Mac pushes and the re-embed each keep to their own rows,
for one customer and for two. The rows are made as the engine makes them, over a
fake Milvus that evaluates the filters. No vendor or cluster is reached."""
import asyncio
import importlib
import json
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from encoding_library.utils import vector_db
from encoding_library.utils.embedding_utils import EmbeddingKeyMissing
from encoding_library.utils.vector_db import TenantGuardedClient
from fastapi import HTTPException
from graph import chunker
from ports.cloud import reembed
from ports.cloud import vectors as cloud_vectors
from routes import notes as notes_module
from routes.notes import (
    DeleteCustomerVectorsRequest,
    DeleteInstructionVectorsRequest,
    DeletePartVectorsRequest,
    delete_customer_vectors,
    delete_instruction_vectors,
    delete_part_vectors,
)
from routes.search import SearchRequest, search
from tests import row_filter
from tests.service_auth_support import signed_call
from tests.test_vectors_routes import MODEL, FakeMilvus, _Routes
from tests.test_vectors_routes import row as pushed

ME, THEM = "CU1", "CU2"
SHARED = "instructions_voyage_4_large"
EARLIER = "parts_voyage_4_large"
OLD_MODEL = "text_embedding_3_small"
# Both kinds under one id: nothing but the row itself tells them apart.
SAME_ID = "X-1"


def made(data_type, item, customer=ME, text="cite every source", vector=(1.0, 0.0), number=0, **meta):
    """A row as the engine writes it."""
    return cloud_vectors.record_for(data_type, {"item_id": item, "chunk": number, "text": text, "vector": list(vector),
                                                "metadata": {"title": f"{data_type} of {customer}", **meta}}, customer)


def earlier(item, customer=ME, text="cite every source", number=0):
    """A part's row in a collection of its own, from before parts shared the instructions'."""
    return {"id": f"{item}_{number}", "customer_id": customer, "vector": [1.0, 0.0], "note_value": text, "title": "earlier",
            "part_key": item, "version": 1, "client": "part", "created_at": "2026-12-01T00:00:00Z"}


def described(model_name, model_type="voyage", **more):
    return json.dumps({"v": 1, "model_type": model_type, "model_name": model_name, "dim": 2, **more})


PIPELINE_MADE = described("voyage-4-large")
CURRENT = described("voyage-4-large", model_revision=None, chunk_params=chunker.PARAMS)
OLD = described("text-embedding-3-small", "openai")


def database(**collections):
    """A cluster of {name: (description, rows)}."""
    client = FakeMilvus()
    for name, (description, rows) in collections.items():
        client.collections[name] = {"description": description, "rows": {r["id"] + r["customer_id"]: r for r in rows}, "fields": []}
    return client


def held(client, name=SHARED):
    """(customer, what the row is, its item) of each row, by the row alone."""
    rows = client.collections[name]["rows"].values()
    return sorted({(r["customer_id"], cloud_vectors.row_data_type("instructions", r), r.get("part_key") or r["instruction_key"])
                   for r in rows})


def both(customer, item=SAME_ID):
    return [made("instructions", item, customer), made("parts", item, customer)]


ALL_FOUR = [(ME, "instructions", SAME_ID), (ME, "parts", SAME_ID), (THEM, "instructions", SAME_ID), (THEM, "parts", SAME_ID)]


def repository_library():
    """encoding_library.utils.vector_db as this repository has it, with the modules beside it: the engine's lock
    names a published version, which can be behind."""
    source = str(Path(__file__).resolve().parents[2] / "encoding-library/src")

    def loaded():
        return [name for name in sys.modules if name.split(".")[0] == "encoding_library"]

    installed = {name: sys.modules.pop(name) for name in loaded()}
    try:
        with patch.object(sys, "path", [source, *sys.path]):
            return importlib.import_module("encoding_library.utils.vector_db")
    finally:
        for name in loaded():
            del sys.modules[name]
        sys.modules.update(installed)


class RowsTest(unittest.TestCase):
    def test_no_filter_for_an_instruction_matches_a_part_and_the_other_way_round(self):
        instruction, part = both(ME)
        for expression in ('instruction_key == "X-1"', 'instruction_key in ["X-1", "part:X-1", "X-1_0"]',
                           cloud_vectors.keyed_filter(ME, "instruction_key", ["X-1"]),
                           cloud_vectors.customer_filter(ME, cloud_vectors.rows_of("instructions", "instructions"))):
            with self.subTest(expression=expression):
                self.assertEqual([row_filter.matches(r, expression) for r in (instruction, part)], [True, False])
        for expression in ('part_key == "X-1"', 'part_key in ["X-1"]', cloud_vectors.keyed_filter(ME, "part_key", ["X-1"]),
                           cloud_vectors.customer_filter(ME, cloud_vectors.rows_of("instructions", "parts"))):
            with self.subTest(expression=expression):
                self.assertEqual([row_filter.matches(r, expression) for r in (instruction, part)], [False, True])

    def test_an_empty_key_names_no_item(self):
        with self.assertRaises(ValueError):
            cloud_vectors.keyed_filter(ME, "instruction_key", ["X-1", ""])

    def test_the_two_never_share_a_primary_key(self):
        instruction, part = both(ME)
        self.assertEqual((instruction["id"], part["id"]), (cloud_vectors.row_id(ME, "X-1", 0), cloud_vectors.row_id(ME, "part:X-1", 0)))
        self.assertNotEqual(instruction["id"], part["id"])

    def test_a_part_row_has_every_field_the_collection_requires(self):
        part = made("parts", SAME_ID, version=3)
        client = FakeMilvus()
        with patch.object(cloud_vectors, "_data_type"):
            schema, _ = cloud_vectors.schema_for(client, "instructions", 2, "d")
        self.assertEqual([f.name for f in schema.fields if f.name not in part], [])
        self.assertEqual(part["version"], 3)


class SearchTest(unittest.TestCase):
    def setUp(self):
        self.client = database(**{SHARED: (PIPELINE_MADE, [*both(ME), *both(THEM), made("instructions", "INS-2", THEM),
                                                         made("parts", "PRT-2", THEM)])})

    def find(self, by_meaning=True, client=None, **kwargs):
        """(type, key, title) of each result."""
        embedded = {"return_value": [{"vector": [1.0, 0.0]}]} if by_meaning else {"side_effect": EmbeddingKeyMissing("voyage")}
        with patch("routes.search.get_milvus_client", return_value=client or self.client), \
                patch("routes.search.customer_embedding_model"), \
                patch("routes.search.create_embeddings", **embedded):
            results = asyncio.run(signed_call(search, SearchRequest(customer_id=ME, query="cite source", **kwargs)))["results"]
        self.assertEqual({r["match"] for r in results} - {"semantic" if by_meaning else "keyword"}, set())
        return sorted((r["type"], r["key"], r["title"]) for r in results)

    def check(self, expected, **kwargs):
        for by_meaning in (True, False):
            with self.subTest(by_meaning=by_meaning, **kwargs):
                self.assertEqual(self.find(by_meaning, **kwargs), expected)

    MY_INSTRUCTION = ("instructions", SAME_ID, "instructions of CU1")
    MY_PART = ("parts", SAME_ID, "parts of CU1")

    def test_a_search_for_one_never_returns_the_other(self):
        self.check([self.MY_INSTRUCTION], types=["instructions"])
        self.check([self.MY_PART], types=["parts"])

    def test_a_search_for_everything_names_each_for_what_it_is(self):
        self.check([self.MY_INSTRUCTION, self.MY_PART])

    def test_an_allow_list_reaches_the_listed_items_of_every_customer_and_nothing_of_the_other_kind(self):
        found = self.find(types=["instructions"], allowed_keys={"instructions": [SAME_ID, "INS-2", "PRT-2"]})
        self.assertEqual({(kind, key) for kind, key, _ in found}, {("instructions", SAME_ID), ("instructions", "INS-2")})
        found = self.find(types=["parts"], allowed_keys={"parts": [SAME_ID, "PRT-2", "INS-2"]})
        self.assertEqual({(kind, key) for kind, key, _ in found}, {("parts", SAME_ID), ("parts", "PRT-2")})
        for by_meaning in (True, False):
            found = self.find(by_meaning, types=["instructions"], allowed_keys={"instructions": ["PRT-2"]})
            self.assertEqual(found, [])
            found = self.find(by_meaning, types=["parts"], allowed_keys={"parts": ["INS-2"]})
            self.assertEqual(found, [])

    def test_an_empty_key_in_an_allow_list_opens_nobodys_parts(self):
        self.check([], types=["instructions"], allowed_keys={"instructions": [""]})
        self.check([], types=["parts"], allowed_keys={"parts": [""]})

    def test_an_allow_list_for_one_leaves_the_others_scope_alone(self):
        self.check([("instructions", "INS-2", "instructions of CU2"), self.MY_PART], allowed_keys={"instructions": ["INS-2"]})

    def test_many_instructions_do_not_crowd_out_a_part(self):
        crowd = [made("instructions", f"INS-{n}", vector=(1.0, 0.0)) for n in range(60)]
        client = database(**{SHARED: (PIPELINE_MADE, [*crowd, made("parts", "PRT-9", vector=(0.5, 0.0))])})
        found = self.find(client=client, top_n=100)
        self.assertIn(("parts", "PRT-9", "parts of CU1"), found)

    def test_an_earlier_parts_collection_is_searched_too_and_a_part_in_both_is_found_once(self):
        client = database(**{SHARED: (PIPELINE_MADE, both(ME)),
                             EARLIER: (PIPELINE_MADE, [earlier(SAME_ID), earlier("PRT-3"), earlier("PRT-4", THEM)])})
        for by_meaning in (True, False):
            found = self.find(by_meaning, client=client, types=["parts"])
            self.assertEqual([(kind, key) for kind, key, _ in found], [("parts", "PRT-3"), ("parts", SAME_ID)])
        self.assertEqual(self.find(client=client, types=["instructions"]), [self.MY_INSTRUCTION])

    def test_a_row_a_filter_let_through_is_still_told_apart_by_itself(self):
        with patch.object(cloud_vectors, "rows_of", return_value=None):
            self.check([self.MY_INSTRUCTION], types=["instructions"])
            self.check([self.MY_PART], types=["parts"])

    def test_on_a_platform_cluster_both_legs_pass_the_tenant_guard(self):
        self.check([self.MY_INSTRUCTION, self.MY_PART], client=TenantGuardedClient(self.client, ME, "SAKcluster000001"))

    LISTED = {"parts": [SAME_ID, "PRT-2", "PRT-3"]}

    def with_an_earlier_collection(self):
        self.client.collections.update(database(**{EARLIER: (PIPELINE_MADE, [earlier("PRT-3", THEM), earlier("PRT-4", THEM)])}).collections)
        return self.client

    def test_on_a_platform_cluster_the_repositorys_guard_takes_a_list_of_parts_in_both_collections(self):
        guarded = repository_library().TenantGuardedClient(self.with_an_earlier_collection(), ME, "SAKcluster000001")
        found = self.find(client=guarded, types=["parts"], allowed_keys=self.LISTED)
        self.assertEqual({key for _, key, _ in found}, {SAME_ID, "PRT-2", "PRT-3"})

    def test_a_guard_that_takes_no_list_of_parts_among_the_instructions_costs_only_those(self):
        guarded = TenantGuardedClient(self.with_an_earlier_collection(), ME, "SAKcluster000001")
        with patch.dict(vector_db._KEYED_FILTERS, {"instructions": re.compile(r'instruction_key in \["INS-2"\]')}):
            self.assertEqual(self.find(client=guarded, types=["parts"], allowed_keys=self.LISTED), [("parts", "PRT-3", "earlier")])
            self.assertEqual(self.find(client=guarded, allowed_keys={**self.LISTED, "instructions": ["INS-2"]}),
                             [("instructions", "INS-2", "instructions of CU2"), ("parts", "PRT-3", "earlier")])

    def test_a_guard_that_refuses_the_customers_own_scope_is_a_failed_search_not_an_empty_one(self):
        for by_meaning in (True, False):
            with self.subTest(by_meaning=by_meaning), self.assertRaises(HTTPException) as failed:
                self.find(by_meaning, client=TenantGuardedClient(self.client, THEM, "SAKcluster000001"), allowed_keys={"parts": [SAME_ID]})
            self.assertEqual(failed.exception.status_code, 500)

    def test_a_list_of_instructions_the_guard_refuses_is_a_failed_search_too(self):
        too_many = {"instructions": [SAME_ID, *(f"INS-{n:036d}" for n in range(2000))]}
        with self.assertRaises(HTTPException) as failed:
            self.find(client=TenantGuardedClient(self.client, ME, "SAKcluster000001"), allowed_keys=too_many)
        self.assertEqual(failed.exception.status_code, 500)


class DeleteTest(unittest.TestCase):
    def setUp(self):
        self.client = database(**{SHARED: (PIPELINE_MADE, [*both(ME), *both(THEM)]),
                                  EARLIER: (PIPELINE_MADE, [earlier(SAME_ID), earlier(SAME_ID, THEM)])})

    def run_route(self, route, body, client=None):
        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=[client or self.client]):
            return signed_call(route, body)

    def test_a_deleted_part_goes_wherever_it_is_and_nothing_else_does(self):
        guarded = TenantGuardedClient(self.client, ME, "SAKcluster000001")
        result = self.run_route(delete_part_vectors, DeletePartVectorsRequest(customer_id=ME, part_key=SAME_ID), guarded)
        self.assertEqual(result["deleted"], {SHARED: 1, EARLIER: 1})
        self.assertEqual(held(self.client), [f for f in ALL_FOUR if f != (ME, "parts", SAME_ID)])
        self.assertEqual([r["customer_id"] for r in self.client.collections[EARLIER]["rows"].values()], [THEM])

    def test_a_deleted_instruction_leaves_every_part(self):
        result = self.run_route(delete_instruction_vectors, DeleteInstructionVectorsRequest(customer_id=ME, instruction_key=SAME_ID))
        self.assertEqual(result["deleted"], {SHARED: 1})
        self.assertEqual(held(self.client), [f for f in ALL_FOUR if f != (ME, "instructions", SAME_ID)])
        self.assertEqual(len(self.client.collections[EARLIER]["rows"]), 2)

    def test_one_kind_of_an_account_goes_without_the_other(self):
        for data_type, left in (("instructions", 2), ("parts", 1)):
            with self.subTest(data_type=data_type):
                self.setUp()
                self.run_route(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id=ME, data_type=data_type))
                self.assertEqual(held(self.client), [f for f in ALL_FOUR if f != (ME, data_type, SAME_ID)])
                self.assertEqual(len(self.client.collections[EARLIER]["rows"]), left)

    def test_a_deleted_account_leaves_nothing_of_either_and_the_others_rows(self):
        self.run_route(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id=ME))
        self.assertEqual(held(self.client), [f for f in ALL_FOUR if f[0] == THEM])
        self.assertEqual([r["customer_id"] for r in self.client.collections[EARLIER]["rows"].values()], [THEM])


class _Stored(_Routes):
    def fill(self, **collections):
        self.milvus.collections.update(database(**collections).collections)


class PushTest(_Stored):
    """The vectors a Mac makes."""

    def test_a_push_makes_the_instructions_collection_and_never_one_for_parts(self):
        response = self.upsert([pushed("part:P1#0", "P1", "parts", "tone", version=2, title="Tone")], customer=ME)
        self.assertEqual(response.json(), {"upserted": 1})
        self.assertEqual(sorted(self.milvus.collections), [SHARED])
        self.assertIn("instruction_key", self.milvus.collections[SHARED]["fields"])
        [stored] = self.milvus.collections[SHARED]["rows"].values()
        self.assertEqual((stored["id"], stored["instruction_key"], stored["part_key"], stored["version"], stored["category"]),
                         (cloud_vectors.row_id(ME, "part:P1", 0), "", "P1", 2, ""))

    def test_a_part_pushed_again_replaces_only_its_rows_and_loses_those_in_the_parts_collections(self):
        self.fill(**{SHARED: (CURRENT, [*both(ME), *both(THEM)]), EARLIER: (CURRENT, [earlier(SAME_ID), earlier(SAME_ID, THEM), earlier("PRT-3")]),
                     f"parts_{OLD_MODEL}": (OLD, [earlier(SAME_ID)])})
        response = self.upsert([pushed(f"part:{SAME_ID}#0", SAME_ID, "parts", "new words")], customer=ME)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(held(self.milvus), ALL_FOUR)
        texts = {r["customer_id"]: r["note_value"] for r in self.milvus.collections[SHARED]["rows"].values() if r.get("part_key")}
        self.assertEqual(texts, {ME: "new words", THEM: "cite every source"})
        left = [(r["customer_id"], r["part_key"]) for r in self.milvus.collections[EARLIER]["rows"].values()]
        self.assertEqual(sorted(left), [(ME, "PRT-3"), (THEM, SAME_ID)])
        self.assertEqual(self.milvus.collections[f"parts_{OLD_MODEL}"]["rows"], {})

    def test_an_instruction_pushed_again_leaves_the_part_of_the_same_id(self):
        self.fill(**{SHARED: (CURRENT, [*both(ME), *both(THEM)]), EARLIER: (CURRENT, [earlier(SAME_ID)])})
        self.upsert([pushed(f"instruction:{SAME_ID}#0", SAME_ID, "instructions", "new words")], customer=ME)
        self.assertEqual(held(self.milvus), ALL_FOUR)
        texts = {(r["customer_id"], bool(r.get("part_key"))): r["note_value"] for r in self.milvus.collections[SHARED]["rows"].values()}
        self.assertEqual({k for k, text in texts.items() if text == "new words"}, {(ME, False)})
        self.assertEqual(len(self.milvus.collections[EARLIER]["rows"]), 1)

    def test_a_delete_of_one_kind_leaves_the_other(self):
        for data_type in ("parts", "instructions"):
            with self.subTest(data_type=data_type):
                self.fill(**{SHARED: (CURRENT, [*both(ME), *both(THEM)])})
                response = self.post("/vectors/delete", {"model": MODEL, "itemIds": [SAME_ID], "dataType": data_type}, customer=ME)
                self.assertEqual(response.json(), {"deleted": 1})
                self.assertEqual(held(self.milvus), [f for f in ALL_FOUR if f != (ME, data_type, SAME_ID)])

    def test_a_server_that_answers_a_delete_with_the_keys_of_the_rows_is_understood(self):
        counted = self.milvus.delete
        with patch.object(self.milvus, "delete", lambda **kwargs: ["a key"] * counted(**kwargs)["delete_count"]):
            for _ in range(2):
                response = self.upsert([pushed("part:P1#0", "P1", "parts", "tone")], customer=ME)
                self.assertEqual((response.status_code, response.json()), (200, {"upserted": 1}))
            self.assertEqual(self.vectors.delete(MODEL, account_id=ME, item_ids=["P1"]), 1)
            self.upsert([pushed("part:P1#0", "P1", "parts", "tone")], customer=ME)
            self.assertEqual(self.vectors.delete(MODEL, account_id=ME, data_type="parts"), 1)

    def test_all_of_one_kind_can_be_deleted_without_the_other(self):
        for data_type in ("parts", "instructions"):
            with self.subTest(data_type=data_type):
                self.fill(**{SHARED: (CURRENT, [*both(ME), *both(THEM)])})
                self.assertEqual(self.vectors.delete(MODEL, account_id=ME, data_type=data_type), 1)
                self.assertEqual(held(self.milvus), [f for f in ALL_FOUR if f != (ME, data_type, SAME_ID)])


class ReembedTest(_Stored):
    """An account's parts and instructions moved to its current model or chunking."""

    def setUp(self):
        super().setUp()
        self.embedded = embedded = []

        class Embedder:
            model_id, model_revision = MODEL, None

            def embed(self, texts):
                embedded.extend(texts)
                return [[1.0, 1.0] for _ in texts]

        self.embedder = Embedder()

    def move(self):
        status = reembed.start(ME, MODEL, vectors=self.vectors, embedder_for=lambda customer, model: self.embedder,
                               runner=lambda run: run(), chats_indexed=lambda customer: True)
        self.assertEqual((status["state"], status["error"]), ("done", None))
        return status

    def test_a_new_model_takes_both_out_of_one_collection_and_leaves_the_other_customer(self):
        old = f"instructions_{OLD_MODEL}"
        self.fill(**{old: (OLD, [*both(ME), *both(THEM)])})
        status = self.move()
        self.assertEqual((status["items"], status["collections"]), (2, 1))
        self.assertEqual(held(self.milvus), ALL_FOUR[:2])
        self.assertEqual(held(self.milvus, old), ALL_FOUR[2:])
        self.assertEqual(sorted(self.milvus.collections), [old, SHARED])

    def test_a_run_cut_short_after_the_instructions_still_moves_the_parts(self):
        old = f"instructions_{OLD_MODEL}"
        self.fill(**{old: (OLD, [made("instructions", SAME_ID), made("parts", SAME_ID, text="the part")]),
                     SHARED: (CURRENT, [made("instructions", SAME_ID)])})
        self.move()
        self.assertEqual(self.embedded, ["the part"])
        self.assertEqual(held(self.milvus), ALL_FOUR[:2])
        self.assertEqual(self.milvus.collections[old]["rows"], {})

    def test_a_part_in_both_kinds_of_collection_moves_once_with_its_newer_text(self):
        for parts_first in (False, True):
            with self.subTest(parts_first=parts_first):
                self.milvus.collections.clear()
                self.embedded.clear()
                self.fill(**{f"instructions_{OLD_MODEL}": (OLD, [made("parts", SAME_ID, text="the newer text")]),
                             f"parts_{OLD_MODEL}": (OLD, [earlier(SAME_ID, text="the older text"), earlier(SAME_ID, THEM)])})
                with patch.object(self.milvus, "list_collections", lambda: sorted(self.milvus.collections, reverse=parts_first)):
                    self.move()
                self.assertEqual(self.embedded, ["the newer text"])
                self.assertEqual([r["note_value"] for r in self.milvus.collections[SHARED]["rows"].values()], ["the newer text"])
                self.assertEqual([r["customer_id"] for r in self.milvus.collections[f"parts_{OLD_MODEL}"]["rows"].values()], [THEM])

    def test_a_parts_collection_of_the_model_itself_is_left_alone(self):
        self.fill(**{EARLIER: (PIPELINE_MADE, [earlier(SAME_ID), earlier(SAME_ID, THEM)]), SHARED: (PIPELINE_MADE, both(THEM))})
        status = self.move()
        self.assertEqual((status["items"], self.embedded), (0, []))
        self.assertEqual(len(self.milvus.collections[EARLIER]["rows"]), 2)
        self.assertEqual(held(self.milvus), ALL_FOUR[2:])

    def test_no_parts_collection_is_made_for_another_model(self):
        self.fill(**{f"parts_{OLD_MODEL}": (OLD, [earlier("PRT-3"), earlier("PRT-3", THEM)])})
        self.move()
        self.assertEqual(sorted(self.milvus.collections), [SHARED, f"parts_{OLD_MODEL}"])
        self.assertEqual(held(self.milvus), [(ME, "parts", "PRT-3")])
        self.assertEqual([r["customer_id"] for r in self.milvus.collections[f"parts_{OLD_MODEL}"]["rows"].values()], [THEM])


if __name__ == "__main__":
    unittest.main()
