"""A text is embedded once per model (UA-637): what a re-embed and a Mac's push
pay for, counted in texts sent to the vendor. The collections are the ones a
sign-in leaves behind: made by the encoding pipeline, shared by the customers of
the cluster. Everything goes through the routes, over the fake Milvus of
tests.test_vectors_routes; no vendor or cluster is reached."""
import functools
import json
from unittest.mock import patch

from encoding_library.utils.vector_db import TenantGuardedClient
from graph import chunker
from ports.cloud import reembed
from routes import notes as notes_routes
from tests.service_auth_support import signed_call
from tests.test_vectors_routes import MODEL, _Routes, row

ME, THEM = "CU1", "CU2"
NEW, OLD = "voyage_4_large", "text_embedding_3_small"
OTHER_CHUNKING = {**chunker.PARAMS, "overlap": 200}
FIELDS = {"memory": "memory_key", "instructions": "instruction_key", "parts": "part_key", "notes": "note_key"}


class CutShort(Exception):
    """The engine stops in the middle of a run."""


def pipeline_row(data_type, item, customer, text, number=0):
    """A chunk as the encoding pipeline stores it."""
    return {"id": f"{item}_{number}", "customer_id": customer, "vector": [0.5, 0.5], "note_value": text, "title": "", "client": "web",
            "created_at": "2026-12-01T00:00:00Z", FIELDS[data_type]: item}


class _Counted(_Routes):
    def setUp(self):
        super().setUp()
        self.paid = []
        self.fail_at = None
        # (text, what happens while the vendor embeds it)
        self.meanwhile = (None, None)
        test = self

        class Vendor:
            model_id, model_revision = MODEL, None

            def embed(self, texts):
                if test.fail_at is not None and len(test.paid) >= test.fail_at:
                    raise CutShort()
                test.paid.extend(texts)
                if test.meanwhile[0] in texts:
                    test.meanwhile[1]()
                return [[1.0, 0.0] for _ in texts]

        run = functools.partial(reembed.start, embedder_for=lambda customer, model: Vendor(), runner=lambda fn: fn(),
                                chats_indexed=lambda customer: True)
        for patcher in (patch.object(reembed, "start", run), patch.object(reembed, "account_embedder", lambda customer, model: Vendor())):
            patcher.start()
            self.addCleanup(patcher.stop)

    def collection(self, name, *rows, model=("voyage", "voyage-4-large"), dim=2, **described):
        meta = {"v": 1, "model_type": model[0], "model_name": model[1], "dim": dim, **described}
        self.milvus.collections[name] = {"description": json.dumps(meta), "fields": [],
                                         "rows": {f"{r['customer_id']} {r['id']}": r for r in rows}}

    def reembed(self, customer=ME):
        response = self.post("/vectors/reembed", {"model": MODEL}, customer=customer)
        self.assertEqual(response.status_code, 202, response.text)
        return response.json()

    def texts(self, name, customer):
        rows = self.milvus.collections[name]["rows"].values()
        return sorted(r["note_value"] for r in rows if r["customer_id"] == customer)


class AnotherModelTest(_Counted):
    """The account's texts are in another model's collections; the new model's were made at sign-in."""

    def setUp(self):
        super().setUp()
        self.collection(f"memory_{OLD}", *[pipeline_row("memory", f"MEM#{who}-{n}", who, f"{who} memory {n}") for who in (ME, THEM) for n in (1, 2, 3)],
                        model=("openai", "text-embedding-3-small"))
        self.collection(f"instructions_{OLD}", pipeline_row("instructions", "I1", ME, "answer in haiku"), model=("openai", "text-embedding-3-small"))
        self.collection(f"memory_{NEW}")
        self.collection(f"instructions_{NEW}")
        self.mine = [f"{ME} memory {n}" for n in (1, 2, 3)]

    def test_the_texts_move_into_the_collections_made_at_sign_in_and_are_paid_for_once(self):
        status = self.reembed()
        self.assertEqual((status["state"], status["items"], status["collections"]), ("done", 4, 2))
        self.assertEqual(sorted(self.paid), sorted([*self.mine, "answer in haiku"]))
        self.assertEqual(self.texts(f"memory_{NEW}", ME), self.mine)
        self.assertEqual(self.texts(f"instructions_{NEW}", ME), ["answer in haiku"])
        self.assertEqual((self.texts(f"memory_{OLD}", ME), self.texts(f"instructions_{OLD}", ME)), ([], []))

        self.paid.clear()
        for _ in range(3):
            self.assertEqual(self.reembed()["state"], "done")
        self.assertEqual(self.paid, [])

    def test_a_run_on_a_platform_cluster_passes_its_tenant_guard_and_reads_beyond_the_query_window(self):
        self.vectors._client_for = lambda customer: TenantGuardedClient(self.milvus, customer, "SAKcluster000001")
        with patch.object(reembed, "READ_BATCH", 2), patch.object(self.milvus, "QUERY_WINDOW", 3, create=True):
            self.assertEqual(self.reembed()["state"], "done")
        self.assertEqual(sorted(self.paid), sorted([*self.mine, "answer in haiku"]))
        self.assertEqual((self.texts(f"memory_{NEW}", ME), self.texts(f"memory_{OLD}", ME)), (self.mine, []))
        self.assertEqual(self.texts(f"memory_{OLD}", THEM), [f"{THEM} memory {n}" for n in (1, 2, 3)])

    def test_a_text_written_just_before_the_run_moves_too(self):
        self.milvus.lagging = True
        self.milvus.last_insert = {self.milvus._key(pipeline_row("memory", f"MEM#{ME}-3", ME, ""))}
        self.assertEqual(self.reembed()["state"], "done")
        self.assertEqual((self.texts(f"memory_{NEW}", ME), self.texts(f"memory_{OLD}", ME)), (self.mine, []))

    def test_no_batch_of_a_reading_may_pass_over_a_smaller_id(self):
        """Milvus may do so over several segments, unless asked not to; the next batch starts after it, and
        the text passed over would be deleted with the old collection."""
        with patch.object(self.milvus, "query", wraps=self.milvus.query) as query:
            self.assertEqual(self.reembed()["state"], "done")
        batches = [c.kwargs for c in query.call_args_list if "id > " in c.kwargs["filter"]]
        self.assertTrue(batches)
        for batch in batches:
            self.assertEqual((batch.get("consistency_level"), batch.get("reduce_stop_for_best")), ("Strong", True))

    def test_notes_stay_where_they_are_until_the_account_is_deleted(self):
        """No app has notes; in a full database a collection for them would hold up everything else."""
        self.collection(f"notes_{OLD}", *[pipeline_row("notes", f"NOTE-{who}", who, f"{who} note") for who in (ME, THEM)],
                        model=("openai", "text-embedding-3-small"))
        with patch.object(self.milvus, "create_collection", side_effect=RuntimeError("exceeded the limit number of collections")):
            status = self.reembed()
        self.assertEqual((status["state"], status["items"], status["collections"]), ("done", 4, 2))
        self.assertEqual(sorted(self.paid), sorted([*self.mine, "answer in haiku"]))
        self.assertNotIn(f"notes_{NEW}", self.milvus.collections)
        self.assertEqual(self.texts(f"notes_{OLD}", ME), [f"{ME} note"])

        with patch.object(notes_routes, "get_milvus_clients_for_delete", return_value=[self.milvus]):
            signed_call(notes_routes.delete_customer_vectors, notes_routes.DeleteCustomerVectorsRequest(customer_id=ME))
        self.assertEqual((self.texts(f"notes_{OLD}", ME), self.texts(f"memory_{NEW}", ME)), ([], []))
        self.assertEqual(self.texts(f"notes_{OLD}", THEM), [f"{THEM} note"])

    def test_one_customers_finished_run_says_nothing_of_anothers(self):
        self.reembed(ME)
        theirs = [f"{THEM} memory {n}" for n in (1, 2, 3)]
        self.assertEqual((self.texts(f"memory_{OLD}", THEM), self.texts(f"memory_{NEW}", THEM)), (theirs, []))

        self.paid.clear()
        self.assertEqual(self.reembed(THEM)["items"], 3)
        self.assertEqual(sorted(self.paid), theirs)
        self.assertEqual((self.texts(f"memory_{NEW}", THEM), self.texts(f"memory_{NEW}", ME)), (theirs, self.mine))

        self.paid.clear()
        self.reembed(ME)
        self.reembed(THEM)
        self.assertEqual(self.paid, [])

    def test_a_run_cut_short_goes_on_where_it_stopped_and_pays_for_nothing_twice(self):
        for stops_after in range(4):
            with self.subTest(stops_after=stops_after):
                self.setUp()
                self.fail_at = stops_after
                self.assertEqual(self.reembed()["state"], "failed")
                found = {text for name in self.milvus.collections for text in self.texts(name, ME)}
                self.assertEqual(found, {*self.mine, "answer in haiku"})
                self.fail_at = None
                self.assertEqual(self.reembed()["state"], "done")
                self.assertEqual(sorted(self.paid), sorted([*self.mine, "answer in haiku"]))
                self.assertEqual(self.texts(f"memory_{NEW}", ME), self.mine)

    def test_what_the_pipeline_or_a_mac_already_put_on_the_new_model_is_not_paid_for(self):
        self.collection(f"memory_{NEW}", pipeline_row("memory", f"MEM#{ME}-1", ME, f"{ME} memory 1"))
        self.assertEqual(self.upsert([row(f"memory:MEM#{ME}-2#0", f"MEM#{ME}-2", "memory", f"{ME} memory 2")], customer=ME).status_code, 200)
        self.reembed()
        self.assertEqual(sorted(self.paid), sorted([f"{ME} memory 3", "answer in haiku"]))
        self.assertEqual(self.texts(f"memory_{NEW}", ME), self.mine)

    def test_what_happens_to_an_item_during_the_run_counts_and_its_old_text_does_not(self):
        """The item is the run's second, or the very one that is being embedded."""
        memory, new_words = f"MEM#{ME}-2", [f"new words {n}" for n in range(3)]

        def push(*numbers):
            rows = [row(f"memory:{memory}#{n}", memory, "memory", new_words[n]) for n in numbers]
            self.assertEqual(self.upsert(rows, customer=ME).status_code, 200)

        def delete():
            with patch.object(notes_routes, "get_milvus_clients_for_delete", return_value=[self.milvus]):
                signed_call(notes_routes.delete_memory_vectors, notes_routes.DeleteMemoryVectorsRequest(customer_id=ME, memory_key=memory))

        def delete_from_the_mac():
            self.assertEqual(self.post("/vectors/delete", {"model": MODEL, "itemIds": [memory]}, customer=ME).status_code, 200)

        for what, happens, after, left in (("a newer text", lambda: push(0, 1, 2), None, new_words),
                                           ("the end of one", lambda: push(2), lambda: push(0, 1), new_words),
                                           ("deleted", delete, None, []), ("deleted by the Mac alone", delete_from_the_mac, None, [])):
            for during, paid in ((self.mine[0], []), (self.mine[1], [self.mine[1]])):
                with self.subTest(what=what, during=during):
                    self.setUp()
                    self.meanwhile = (during, happens)
                    self.assertEqual(self.reembed()["state"], "done")
                    if after:
                        after()
                    self.assertEqual(self.texts(f"memory_{NEW}", ME), sorted([self.mine[0], self.mine[2], *left]))
                    self.assertEqual(sorted(self.paid), sorted([self.mine[0], *paid, self.mine[2], "answer in haiku"]))
                    self.assertEqual(self.texts(f"memory_{OLD}", ME), [])

    def test_what_the_mac_clears_goes_from_every_models_collections_and_no_run_brings_it_back(self):
        """Nothing but the Mac clears a member's copy of a shared part or instruction whose sharing has ended."""
        old = ("openai", "text-embedding-3-small")
        for who in (ME, THEM):
            self.upsert([row("instruction:S1#0", "S1", "instructions", f"{who} shared"), row("part:S2#0", "S2", "parts", f"{who} shared")], customer=who)
        self.collection(f"instructions_{OLD}", *[r for who in (ME, THEM) for r in (
            pipeline_row("instructions", "S1", who, f"{who} shared"),
            {**pipeline_row("parts", "S2", who, f"{who} shared"), "id": "part:S2_0", "instruction_key": ""},
            pipeline_row("instructions", "KEPT", who, f"{who} own"))], model=old)
        self.collection(f"parts_{OLD}", *[pipeline_row("parts", "S2", who, f"{who} shared") for who in (ME, THEM)], model=old)
        # Emails have no items a Mac could name.
        self.collection(f"email_{OLD}", {"id": f"{ME}:S1", "customer_id": ME, "note_value": "an email"}, model=old)

        response = self.post("/vectors/delete", {"model": MODEL, "itemIds": ["S1", "S2"]}, customer=ME)
        self.assertEqual((response.status_code, response.json()), (200, {"deleted": 5}))
        self.assertEqual(self.reembed()["state"], "done")

        self.assertEqual(self.texts(f"instructions_{NEW}", ME), [f"{ME} own"])
        self.assertEqual((self.texts(f"instructions_{OLD}", ME), self.texts(f"parts_{OLD}", ME)), ([], []))
        self.assertEqual(self.texts(f"email_{OLD}", ME), ["an email"])
        self.assertEqual(self.texts(f"instructions_{NEW}", THEM), [f"{THEM} shared"] * 2)
        self.assertEqual(self.texts(f"instructions_{OLD}", THEM), [f"{THEM} own"] + [f"{THEM} shared"] * 2)
        self.assertEqual(self.texts(f"parts_{OLD}", THEM), [f"{THEM} shared"])

    def test_all_of_a_model_goes_from_its_own_collections_alone(self):
        self.upsert([row("memory:M#0", "M", "memory", "new")], customer=ME)
        self.assertEqual(self.vectors.delete(MODEL, account_id=ME), 1)
        self.assertEqual((self.texts(f"memory_{NEW}", ME), self.texts(f"memory_{OLD}", ME)), ([], self.mine))

    def test_a_part_the_pipeline_stored_on_the_new_model_keeps_its_newer_text(self):
        self.collection(f"parts_{OLD}", pipeline_row("parts", "P1", ME, "the older text"), model=("openai", "text-embedding-3-small"))
        self.collection(f"parts_{NEW}", pipeline_row("parts", "P1", ME, "the newer text"))
        self.assertEqual(self.reembed()["state"], "done")
        self.assertNotIn("the older text", self.paid)
        self.assertEqual((self.texts(f"parts_{NEW}", ME), self.texts(f"parts_{OLD}", ME)), (["the newer text"], []))

    def test_of_an_item_in_two_old_collections_the_first_to_move_stays_and_one_is_paid_for(self):
        self.collection("memory_voyage_3_large", pipeline_row("memory", f"MEM#{ME}-1", ME, "of another time"), model=("voyage", "voyage-3-large"))
        self.assertEqual(self.reembed()["state"], "done")
        self.assertEqual(sorted(self.paid), sorted([*self.mine, "answer in haiku"]))
        self.assertEqual((self.texts(f"memory_{NEW}", ME), self.texts("memory_voyage_3_large", ME)), (self.mine, []))

    def test_a_kind_that_fails_does_not_hold_up_the_others(self):
        self.collection(f"instructions_{OLD}", pipeline_row("instructions", "I1", ME, "answer in haiku"),
                        {**pipeline_row("parts", "P1", ME, "a part"), "instruction_key": ""}, model=("openai", "text-embedding-3-small"))
        items = reembed.Reembed._items

        def too_large(run, client, name, type_token, unless=None):
            if (name, type_token) == (f"instructions_{OLD}", "instructions"):
                raise RuntimeError("too large")
            return items(run, client, name, type_token, unless)

        with patch.object(reembed.Reembed, "_items", too_large):
            status = self.reembed()
        self.assertEqual((status["state"], status["error"], status["items"], status["collections"]), ("failed", "RuntimeError", 4, 1))
        self.assertEqual((self.texts(f"memory_{NEW}", ME), self.texts(f"instructions_{NEW}", ME)), (self.mine, ["a part"]))
        self.assertEqual(self.texts(f"instructions_{OLD}", ME), ["answer in haiku"])
        self.assertEqual(self.reembed()["state"], "done")
        self.assertEqual(self.texts(f"instructions_{NEW}", ME), ["a part", "answer in haiku"])

    def test_a_database_without_room_for_the_new_collection_costs_nothing(self):
        del self.milvus.collections[f"memory_{NEW}"], self.milvus.collections[f"instructions_{NEW}"]
        with patch.object(self.milvus, "create_collection", side_effect=RuntimeError("exceeded the limit number of collections")):
            for _ in range(2):
                self.assertEqual(self.reembed()["state"], "failed")
        self.assertEqual((self.paid, self.texts(f"memory_{OLD}", ME)), ([], self.mine))

    def test_a_new_collection_of_another_size_costs_nothing(self):
        self.collection(f"memory_{NEW}", dim=4)
        self.collection(f"instructions_{NEW}", dim=4)
        for _ in range(2):
            status = self.reembed()
            self.assertEqual((status["state"], status["error"]), ("failed", "CollectionStale"))
        self.assertEqual((self.paid, self.texts(f"memory_{OLD}", ME)), ([], self.mine))


class TheSameModelTest(_Counted):
    """The account's texts are on its model already, in collections others share."""

    MADE_BY = {"the pipeline": {}, "an engine with another chunker": {"model_revision": None, "chunk_params": OTHER_CHUNKING},
               "this engine": {"model_revision": None, "chunk_params": chunker.PARAMS}}

    def shared(self, **described):
        self.collection(f"memory_{NEW}", *[pipeline_row("memory", f"MEM#{who}-{n}", who, f"{who} memory {n}") for who in (ME, THEM) for n in (1, 2)],
                        **described)
        return json.loads(json.dumps(self.milvus.collections))

    def test_no_run_pays_for_a_text_or_touches_a_row(self):
        for made_by, described in self.MADE_BY.items():
            with self.subTest(made_by=made_by):
                before = self.shared(**described)
                for customer in (ME, ME, THEM, ME):
                    status = self.reembed(customer)
                    self.assertEqual((status["state"], status["items"], status["collections"]), ("done", 0, 0))
                self.assertEqual(self.paid, [])
                self.assertEqual(json.loads(json.dumps(self.milvus.collections)), before)

    def test_a_push_is_taken_and_starts_no_run(self):
        for made_by, described in self.MADE_BY.items():
            with self.subTest(made_by=made_by), patch.object(reembed, "start") as start:
                self.shared(**described)
                for number in (2, 3):
                    response = self.upsert([row(f"memory:MEM#{ME}-{number}#0", f"MEM#{ME}-{number}", "memory", "from the Mac")], customer=ME)
                    self.assertEqual((response.status_code, response.json()), (200, {"upserted": 1}))
                start.assert_not_called()
                self.assertEqual(self.texts(f"memory_{NEW}", ME), [f"{ME} memory 1", "from the Mac", "from the Mac"])
                self.assertEqual(self.texts(f"memory_{NEW}", THEM), [f"{THEM} memory 1", f"{THEM} memory 2"])
        self.reembed()
        self.assertEqual(self.paid, [])

    def test_a_collection_whose_description_is_missing_or_cannot_be_read_keeps_its_rows(self):
        for description in (None, "", "not ours"):
            with self.subTest(description=description):
                self.shared()
                self.milvus.collections[f"memory_{NEW}"]["description"] = description
                self.reembed()
                self.assertEqual((self.paid, len(self.milvus.collections[f"memory_{NEW}"]["rows"])), ([], 4))
        self.shared()
        with patch.object(self.milvus, "describe_collection", side_effect=RuntimeError("unavailable")):
            self.reembed()
        self.assertEqual((self.paid, len(self.milvus.collections[f"memory_{NEW}"]["rows"])), ([], 4))
