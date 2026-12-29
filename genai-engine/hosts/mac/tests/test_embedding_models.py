"""Which model embeds what on the Mac (UA-778, UA-781, UA-782): another local
model, the account's own through the gateway, and what a search answers while
one takes over from the other and while there is no internet."""
import asyncio
import hashlib
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from encoding_library.adapters.dynamo_registry import HOSTED_MODELS, hosted_spec
from encoding_library.adapters.memory import HashVendor
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.registry import spec_from_manifest
from encoding_library.core.search.policy import GRANULARITY_CHUNK, search_policy
from hosts.mac import hostclient, indexer, keys, rag, search, sync
from hosts.mac.embed_gateway import GatewayTransport, account_vendors
from hosts.mac.embedding import ACCOUNT_KEY, ModelRefused
from hosts.mac.rag import AGENT_DATA, GRANITE
from hosts.mac.routes import search as routes
from hosts.mac.sync import embedding as account_embedding
from hosts.mac.sync import wire
from hosts.mac.tests.search_case import MODEL, SearchCase

TINY = Path(__file__).parent / "fixtures" / "tiny_model"
SECOND = "tiny-test-model"
SHORT = "short-window-model"
LARGE, SMALL, OPENAI = "voyage/voyage-4-large", "voyage/voyage-4", "openai/text-embedding-3-small"
ACCOUNT, OTHER = "cust-1", "cust-2"


class FakeGateway:
    """The host socket's /vendor routes: vectors made of hashes, for a partition with a key of the vendor."""

    def __init__(self):
        self.keys = {(ACCOUNT, "voyage"), (OTHER, "voyage"), (ACCOUNT, "openai")}
        self.reachable = True
        self.calls: list[dict] = []
        self._hash = HashVendor()

    def client(self, *, timeout, base_url, partition):
        return httpx.Client(transport=httpx.MockTransport(lambda request: self._answer(request, partition)), base_url=base_url)

    def _answer(self, request, partition):
        vendor, _, path = request.url.path.removeprefix("/vendor/").partition("/")
        body = json.loads(request.content)
        self.calls.append({"partition": partition, "vendor": vendor, "path": path, "headers": dict(request.headers), **body})
        if (partition, vendor) not in self.keys:
            return httpx.Response(401, json={"code": "VENDOR_KEY_MISSING"})
        if not self.reachable:
            return httpx.Response(502, json={"code": "VENDOR_UNREACHABLE"})
        made = self._hash.embed(body["input"], spec=hosted_spec(f"{vendor}/{body['model']}"), key=None)
        return httpx.Response(200, json={"data": [{"index": n, "embedding": list(v)} for n, v in enumerate(made.vectors)]})

    def embedded(self, input_type="document"):
        return [text for call in self.calls if call.get("input_type", input_type) == input_type for text in call["input"]]


class ModelsCase(SearchCase):
    SPECS = [MODEL, spec_from_manifest({"id": SECOND, "dims": 64, "maxTokens": 2048}),
             spec_from_manifest({"id": SHORT, "dims": 64, "maxTokens": 512}), *map(hosted_spec, HOSTED_MODELS)]

    def vendors(self):
        return {OnnxVendor.name: self.vendor, **account_vendors()}

    def setUp(self):
        self.gateway = FakeGateway()
        patch = mock.patch.object(hostclient, "_host", self.gateway)
        patch.start()
        self.addCleanup(patch.stop)
        super().setUp()

    def models_of(self, partition):
        return self.rag.vectors.models(partition)

    def by_meaning(self, query, partition="local"):
        # The hashes' cosines are low: a question shares few of a text's words.
        hits, *_ = self.index.find(query, partition, kinds=["conversation"], top_n=9,
                                  policy=search_policy(self.rag.config, granularity=GRANULARITY_CHUNK, floor=0.1))
        return [h.ref.key for h in hits if h.vector_rank is not None]

    def some_chats(self, partition, count=3):
        self.conversation(partition, "C1")
        for n in range(1, count + 1):
            self.exchange(partition, "C1", n, f"what about the budget review number {n}", f"It moved to Thursday, room {n}")

    def choose(self, model_id):
        self.index.models.choose(model_id)
        search.models_changed()

    def use_key(self, partition, model_id):
        self.index.models.use_account_key(partition, model_id is not None)
        self.index.models.set_account_model(partition, model_id)
        search.models_changed()


class LocalModelTest(ModelsCase):
    def test_a_switch_makes_new_vectors_while_the_old_ones_answer_and_back(self):
        self.some_chats("local")
        self.note("a.md", "the budget of the folder")
        self.settle()
        for old, new in ((GRANITE, SECOND), (SECOND, GRANITE)):
            self.choose(new)
            self.assertEqual((self.index.semantic(), self.indexer.status()["model"]["id"]), ("rebuilding", new))
            self.assertEqual(sorted(self.by_meaning("budget review")), ["R1", "R2", "R3"], "the earlier vectors answer")
            self.settle()
            for partition in ("local", AGENT_DATA):
                self.assertEqual(self.models_of(partition), [new])
            self.assertEqual(self.index.semantic(), "ready")
            self.assertEqual(sorted(self.by_meaning("budget review")), ["R1", "R2", "R3"])
            self.assertEqual(self.indexer.status()["chunks"]["indexed"], 4)

    def test_a_switch_that_was_cut_off_goes_on_at_the_next_start_and_embeds_nothing_twice(self):
        self.some_chats("local", count=6)
        self.settle()
        self.vendor.calls.clear()
        self.choose(SECOND)
        self.indexer._looked_for_missing = True
        self.indexer._queue_missing("local")
        self.index.warm()
        with mock.patch.object(indexer, "STEP_CHUNKS", 2):
            self.indexer.embed_step()
        self.assertEqual(self.models_of("local"), [GRANITE, SECOND])
        self.assertEqual(len(set(self.by_meaning("budget review"))), 6)
        self.restart()
        self.assertEqual(self.index.models.local(), SECOND)
        self.settle()
        self.assertEqual(self.models_of("local"), [SECOND])
        self.assertEqual(sum(n for n, kind in self.vendor.calls if kind == "document"), 6)

    def test_an_item_the_new_model_cannot_embed_keeps_the_old_vectors(self):
        self.some_chats("local", count=2)
        self.settle()
        self.choose(SECOND)
        with mock.patch.object(self.vendor, "embed", side_effect=lambda texts, input_type="document", **kw:
                               HashVendor().embed(texts, input_type=input_type, **kw) if input_type == "query" else 1 / 0):
            self.settle()
        self.assertEqual(self.models_of("local"), [GRANITE])
        self.assertEqual(sorted(self.by_meaning("budget review")), ["R1", "R2"])

    def test_a_model_that_is_not_here_or_cuts_texts_otherwise_is_refused_and_changes_nothing(self):
        for model_id, code in (("nope", "EMBEDDING_MODEL_NOT_INSTALLED"), (LARGE, "EMBEDDING_MODEL_NOT_INSTALLED"),
                               (SHORT, "EMBEDDING_MODEL_CHUNKS_DIFFER")):
            with self.subTest(model_id), self.assertRaises(ModelRefused) as refused:
                self.index.models.choose(model_id)
            self.assertEqual((refused.exception.code, self.index.models.local()), (code, GRANITE))

    def test_a_chosen_model_that_was_removed_gives_its_place_back_to_granite(self):
        self.index.models.choose(SECOND)
        self.rag.registry._specs.pop(SECOND)
        self.assertEqual(self.index.models.local(), GRANITE)


class InstalledModelTest(SearchCase):
    """Two models of files in the two folders of the app, through onnxruntime: fixtures/tiny_model, whose twelve words
    lie in three groups, with the manifests of granite and of a downloaded model."""

    def setUp(self):
        self.bundled, self.downloaded = (tempfile.mkdtemp(prefix="models") for _ in range(2))
        for folder in (self.bundled, self.downloaded):
            self.addCleanup(shutil.rmtree, folder, True)
        self.install(self.bundled, GRANITE)
        super().setUp()
        self.conversation("local", "c1")
        self.exchange("local", "c1", 1, "pasta sauce", "garlic tomato pasta sauce with garlic")
        self.exchange("local", "c1", 2, "bike tyre", "chain wheel bike tyre and the wheel")

    def install(self, folder, model_id):
        target = os.path.join(folder, model_id)
        shutil.copytree(TINY, target)
        files = [{"path": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                 for name, data in ((path.name, path.read_bytes()) for path in sorted(TINY.iterdir()))]
        with open(os.path.join(target, "manifest.json"), "w") as f:
            json.dump({"id": model_id, "dims": 8, "maxTokens": 2048, "pooling": "mean", "floor": 0.5,
                       "variants": {"int8": "model.onnx"}, "files": files}, f)

    def make_rag(self):
        return rag.open_rag(self.database, self.bundled, self.downloaded)

    def nearest(self, query):
        hits, mode, _ = self.index.find(query, "local", kinds=["conversation"], top_n=5)
        self.assertEqual(mode, "hybrid")
        return [h.ref.key for h in hits if h.vector_rank is not None]

    def test_granite_to_a_downloaded_model_and_back(self):
        self.settle()
        self.assertEqual(self.nearest("tomato"), ["R1"])
        with self.assertRaises(ModelRefused):
            self.index.models.choose(SECOND)
        self.install(self.downloaded, SECOND)
        for model in (SECOND, GRANITE):
            self.index.models.choose(model)
            search.models_changed()
            self.assertEqual(self.nearest("tomato"), ["R1"], "the earlier vectors answer")
            self.settle()
            self.assertEqual(self.rag.vectors.models("local"), [model])
            self.assertEqual((self.nearest("tomato"), self.nearest("chain")), (["R1"], ["R2"]))

    def test_a_model_that_left_the_folder_gives_way_to_granite(self):
        self.install(self.downloaded, SECOND)
        self.index.models.choose(SECOND)
        self.settle()
        shutil.rmtree(os.path.join(self.downloaded, SECOND))
        self.restart()
        self.assertEqual(self.index.models.of("local"), GRANITE)
        self.settle()
        self.assertEqual((self.rag.vectors.models("local"), self.nearest("tomato")), ([GRANITE], ["R1"]))


class AccountKeyTest(ModelsCase):
    def test_off_by_default_and_no_text_reaches_a_vendor(self):
        self.some_chats(ACCOUNT)
        self.settle()
        self.assertEqual(sorted(self.by_meaning("budget review", ACCOUNT)), ["R1", "R2", "R3"])
        self.assertEqual((self.models_of(ACCOUNT), self.gateway.calls), ([GRANITE], []))

    def test_on_the_accounts_texts_alone_go_to_its_vendor_on_its_own_key(self):
        for partition in (ACCOUNT, OTHER, "local"):
            self.some_chats(partition)
        self.note("a.md", "the budget of the folder")
        self.settle()
        self.use_key(ACCOUNT, LARGE)
        self.assertEqual(sorted(self.by_meaning("budget review", ACCOUNT)), ["R1", "R2", "R3"], "granite answers meanwhile")
        self.settle()
        self.assertEqual({p: self.models_of(p) for p in (ACCOUNT, OTHER, "local", AGENT_DATA)},
                         {ACCOUNT: [LARGE], OTHER: [GRANITE], "local": [GRANITE], AGENT_DATA: [GRANITE]})
        self.assertEqual({call["partition"] for call in self.gateway.calls}, {ACCOUNT})
        self.assertEqual(len(self.gateway.embedded()), 3, "each text once")
        self.assertFalse([call for call in self.gateway.calls if "authorization" in call["headers"]])
        self.assertEqual(sorted(self.by_meaning("budget review", ACCOUNT)), ["R1", "R2", "R3"])

    def test_two_accounts_on_one_model_never_share_a_call(self):
        for partition in (ACCOUNT, OTHER):
            self.conversation(partition, "C1")
            self.exchange(partition, "C1", 1, f"the secret plan of {partition}", "nobody else may know of it")
            self.use_key(partition, LARGE)
        self.settle()
        for partition in (ACCOUNT, OTHER):
            texts = [text for call in self.gateway.calls if call["partition"] == partition for text in call["input"]]
            self.assertEqual((len(texts), all(partition in text for text in texts)), (1, True))

    def test_on_and_off_again_ends_with_granite_alone(self):
        self.some_chats(ACCOUNT)
        self.settle()
        for finished in (True, False):
            with self.subTest(finished=finished):
                self.use_key(ACCOUNT, LARGE)
                if finished:
                    self.settle()
                self.use_key(ACCOUNT, None)
                self.settle()
                self.assertEqual((self.models_of(ACCOUNT), self.index.semantic()), ([GRANITE], "ready"))
        self.assertEqual(len(self.gateway.embedded()), 3)

    def test_a_change_within_a_family_pays_for_nothing_again(self):
        self.some_chats(ACCOUNT)
        self.use_key(ACCOUNT, SMALL)
        self.settle()
        self.gateway.calls.clear()
        self.use_key(ACCOUNT, LARGE)
        self.settle()
        self.assertEqual((self.gateway.calls, self.index.semantic()), ([], "ready"))
        self.assertEqual(sorted(self.by_meaning("budget review", ACCOUNT)), ["R1", "R2", "R3"])
        self.assertEqual(self.indexer.status()["chunks"]["indexed"], 3)
        self.exchange(ACCOUNT, "C1", 4, "what about the budget review number 4", "It moved to Friday")
        self.settle()
        self.assertEqual((self.models_of(ACCOUNT), len(self.gateway.embedded())), ([SMALL, LARGE], 1))

    def test_this_mac_and_the_agents_folder_have_no_such_switch(self):
        for partition in ("local", AGENT_DATA):
            with self.subTest(partition), self.assertRaises(ModelRefused):
                self.index.models.use_account_key(partition, True)
            # Whatever the file says.
            self.database.set_meta(f"embedding_account_model:{partition}", LARGE)
            self.assertEqual(self.index.models.of(partition), GRANITE)
            self.assertIsNone(self.index.models.target(partition, LARGE))

    def test_a_vendor_the_mac_does_not_call_leaves_granite(self):
        self.index.models.use_account_key(ACCOUNT, True)
        for model_id in ("huggingface/some-model", "voyage/unheard-of", SECOND):
            self.assertFalse(self.index.models.set_account_model(ACCOUNT, model_id))
        self.assertEqual(self.index.models.of(ACCOUNT), GRANITE)

    def test_a_removed_account_takes_its_switch_with_it(self):
        self.some_chats(ACCOUNT)
        self.use_key(ACCOUNT, LARGE)
        self.settle()
        self.store.remove_partition(ACCOUNT)
        self.settle()
        self.assertFalse(self.index.models.uses_account_key(ACCOUNT))
        self.assertEqual((self.index.models.of(ACCOUNT), self.held(ACCOUNT)), (GRANITE, {}))


class SwitchedOffTest(ModelsCase):
    """After the switch went off no text goes to the vendor, not even a question to the vectors it made before."""

    def setUp(self):
        super().setUp()
        self.some_chats(ACCOUNT)
        self.use_key(ACCOUNT, LARGE)
        self.settle()
        self.assertEqual(self.models_of(ACCOUNT), [LARGE])
        self.use_key(ACCOUNT, None)
        self.gateway.calls.clear()

    def assert_words_alone(self):
        hits, mode, _ = self.index.find("budget review", ACCOUNT, kinds=["conversation"], top_n=5)
        self.assertEqual((mode, sorted(h.ref.key for h in hits)), ("keyword_only", ["R1", "R2", "R3"]))
        self.assertIsNone(self.index.models.target(ACCOUNT, LARGE))

    def test_before_the_rebuild_and_after_a_restart_in_the_middle_of_it(self):
        self.indexer.pause(["battery"])
        self.settle()
        for restarted in (False, True):
            with self.subTest(restarted=restarted):
                if restarted:
                    self.restart()
                self.assertEqual(self.models_of(ACCOUNT), [LARGE])
                self.index._answered.clear()
                self.assert_words_alone()
                self.index.warm()
                self.index.find("budget review", ACCOUNT, kinds=["conversation"], top_n=5)
                self.port.knowledge(ACCOUNT, "budget review", top_n=5, min_score=0.1)
                self.assertEqual(self.gateway.calls, [])
        self.settle()
        self.assertEqual((self.models_of(ACCOUNT), self.gateway.calls), ([GRANITE], []))

    def test_with_an_item_that_is_never_embedded(self):
        embed = self.vendor.embed

        def fails_on_the_second(texts, **kw):
            if any("number 2" in text for text in texts):
                raise ZeroDivisionError
            return embed(texts, **kw)

        with mock.patch.object(self.vendor, "embed", fails_on_the_second):
            self.settle()
            self.assertEqual((self.models_of(ACCOUNT), self.index.semantic()), ([GRANITE, LARGE], "rebuilding"))
            for _ in range(self.rag.config.max_attempts):
                self.index.find("budget review", ACCOUNT, kinds=["conversation"], top_n=5)
                self.database.conn().execute("UPDATE rag_pending SET retry_at = 0")
                self.settle()
            self.assertEqual((self.index.unfinished(ACCOUNT), self.index.waiting_in_all()), (True, 0))
            self.index.find("budget review", ACCOUNT, kinds=["conversation"], top_n=5)
            self.assertEqual((self.gateway.calls, self.models_of(ACCOUNT), self.index.semantic()), ([], [GRANITE], "ready"))
        self.assertIn("R2", self.found("budget review", ACCOUNT))

    def test_on_again_the_vendor_is_asked(self):
        self.use_key(ACCOUNT, LARGE)
        self.assertEqual(sorted(self.by_meaning("budget review", ACCOUNT)), ["R1", "R2", "R3"])
        self.assertEqual({call["partition"] for call in self.gateway.calls}, {ACCOUNT})


class GatewayTransportTest(ModelsCase):
    def test_a_call_that_names_no_partition_never_leaves(self):
        for headers in (None, {}, {"Authorization": "Bearer "}, {"Authorization": ""}):
            with self.subTest(headers=headers), self.assertRaises(EmbeddingError) as refused:
                GatewayTransport().request("voyage", "POST", "/v1/embeddings", headers=headers, json={"input": ["x"], "model": "m"})
            self.assertEqual(refused.exception.code, "key_missing")
        self.assertEqual(self.gateway.calls, [])


class FailedPartTest(ModelsCase):
    """Nothing found is said only when all of it was searched (encoding-library/README.md, section 4)."""

    NOWHERE = "zeppelin"

    def setUp(self):
        super().setUp()
        self.some_chats(ACCOUNT)
        self.use_key(ACCOUNT, LARGE)
        self.settle()
        app = FastAPI()
        app.include_router(routes.router)
        self.client = TestClient(app)

    def answers(self, query):
        """What every search of the account answers: the status of each route, and of the engine's own two."""
        headers = {"X-Identity": json.dumps({"mode": "signedIn", "partition": ACCOUNT})}
        out = {}
        for path in ("search", "instructions/search", "parts/search"):
            answer = self.client.get(f"/api/v1/{path}", params={"q": query}, headers=headers)
            out[path] = answer.status_code if answer.status_code == 200 else (answer.status_code, answer.json())
        for name, ask in (("knowledge", lambda: self.port.knowledge(ACCOUNT, query, top_n=5, min_score=0.99)),
                          ("memories", lambda: self.port.memories(ACCOUNT, query, top_k=5, min_score=0.99))):
            try:
                out[name] = ask()
            except search.SearchFailed:
                out[name] = "failed"
        return out

    FAILED = {**dict.fromkeys(("search", "instructions/search", "parts/search"), (502, {"code": "SEARCH_UNAVAILABLE"})),
              "knowledge": "failed", "memories": "failed"}
    NOTHING = {**dict.fromkeys(("search", "instructions/search", "parts/search"), 200), "knowledge": [], "memories": []}

    def test_with_the_vendor_out_of_reach_nothing_found_is_an_error_and_a_find_is_not(self):
        self.gateway.reachable = False
        self.assertEqual(self.answers(self.NOWHERE), self.FAILED)
        self.assertEqual(self.answers("budget")["search"], 200)

    def test_hits_the_caller_leaves_out_are_nothing_found(self):
        self.gateway.reachable = False
        asked = dict(top_n=5, min_score=0.1)
        self.assertTrue(self.port.knowledge(ACCOUNT, "budget review", **asked))
        with self.assertRaises(search.SearchFailed):
            self.port.knowledge(ACCOUNT, "budget review", exclude_message_ids=["R1", "R2", "R3"], **asked)

    def test_what_is_not_asked_is_no_failure(self):
        def offline():
            search.set_offline(True)

        def no_key():
            self.gateway.keys.clear()

        def switched_off():
            self.use_key(ACCOUNT, None)
            self.index._answered.clear()

        for change in (no_key, offline, switched_off):
            with self.subTest(change.__name__):
                change()
                self.assertEqual(self.answers(self.NOWHERE), self.NOTHING)

    def test_items_that_wait_for_their_vectors_are_no_failure(self):
        self.indexer.pause(["battery"])
        self.exchange(ACCOUNT, "C1", 9, "a new question", "a new answer about the harbour")
        self.settle()
        self.assertEqual(self.index.waiting_in_all(), 1)
        self.assertEqual(self.answers(self.NOWHERE), self.NOTHING)

    def without(self, model_id):
        """The model removed and the engine started again: its registry has no such model."""
        self.SPECS = [spec for spec in self.SPECS if spec.id != model_id]
        self.restart()
        self.index.warm()

    def test_a_local_model_removed_before_the_rebuild_was_done_is_no_failure(self):
        self.use_key(ACCOUNT, None)
        self.choose(SECOND)
        self.settle()
        self.indexer.pause(["battery"])
        self.choose(GRANITE)
        with mock.patch.object(self.index.models, "installed", side_effect=lambda model_id: model_id != SECOND):
            self.assertEqual(self.answers(self.NOWHERE), self.NOTHING, "removed, not started again yet")
        self.without(SECOND)
        self.assertEqual(self.models_of(ACCOUNT), [SECOND])
        self.assertEqual(self.answers(self.NOWHERE), self.NOTHING)
        self.assertEqual((self.answers("budget")["search"], self.index.semantic()), (200, "rebuilding"))
        self.settle()
        self.assertEqual((self.models_of(ACCOUNT), self.index.semantic()), ([GRANITE], "ready"))

    def test_the_vectors_of_a_removed_model_go_though_the_present_one_gave_up_on_an_item(self):
        self.note("a.md", "the parser drops the last token")
        self.use_key(ACCOUNT, None)
        self.choose(SECOND)
        self.settle()
        self.choose(GRANITE)
        self.without(SECOND)
        with mock.patch.object(self.vendor, "embed", side_effect=lambda texts, input_type="document", **kw:
                               HashVendor().embed(texts, input_type=input_type, **kw) if input_type == "query" else 1 / 0):
            self.settle()
            self.assertEqual(self.models_of(ACCOUNT), [SECOND], "it may be downloaded again while items wait")
            for _ in range(self.rag.config.max_attempts):
                self.database.conn().execute("UPDATE rag_pending SET retry_at = 0")
                self.settle()
        for partition in (ACCOUNT, AGENT_DATA):
            self.assertTrue(self.index.unfinished(partition), "given up on")
            self.assertEqual(self.models_of(partition), [])
        self.assertEqual((self.answers(self.NOWHERE), self.index.semantic()), (self.NOTHING, "ready"))
        self.assertEqual(self.answers("budget")["search"], 200)

    def test_an_unknown_model_of_a_vendor_stays_a_failure(self):
        with mock.patch.object(self.rag.vectors, "models", return_value=["voyage/one-of-tomorrow"]):
            self.assertEqual(self.answers(self.NOWHERE), self.FAILED)

    def test_the_agents_folder_answers_an_error_when_its_vectors_cannot_be_read(self):
        self.note("a.md", "the parser drops the last token")
        self.settle()
        ask = lambda query: self.client.post("/engine/search/query", json={"q": query})  # noqa: E731
        self.assertEqual((ask(self.NOWHERE).status_code, len(ask("parser").json()["hits"])), (200, 1))
        with mock.patch.object(self.rag.vectors, "search", side_effect=OSError("secret text")):
            refused = ask(self.NOWHERE)
            self.assertEqual((refused.status_code, refused.json()), (502, {"code": "SEARCH_UNAVAILABLE"}))
            self.assertEqual(len(ask("parser").json()["hits"]), 1)


class OfflineTest(ModelsCase):
    def setUp(self):
        super().setUp()
        self.some_chats(ACCOUNT)
        self.some_chats("local")
        self.use_key(ACCOUNT, LARGE)
        self.settle()

    def test_a_vendor_out_of_reach_leaves_the_words(self):
        self.gateway.reachable = False
        hits, mode, _ = self.index.find("budget review", ACCOUNT, kinds=["conversation"], top_n=5)
        self.assertEqual((mode, sorted(h.ref.key for h in hits)), ("keyword_only", ["R1", "R2", "R3"]))
        self.assertEqual(len(self.gateway.embedded("query")), 1, "a question is not sent again and again")

    def test_offline_nothing_is_sent_and_a_local_partition_goes_on(self):
        search.set_offline(True)
        self.gateway.calls.clear()
        self.exchange(ACCOUNT, "C1", 4, "what about the budget review number 4", "It moved to Friday")
        self.exchange("local", "C1", 4, "what about the budget review number 4", "It moved to Friday")
        self.settle()
        hits, mode, _ = self.index.find("budget review", ACCOUNT, kinds=["conversation"], top_n=5)
        self.assertEqual((mode, len(hits), self.gateway.calls), ("keyword_only", 4, []))
        status = self.indexer.status()
        self.assertEqual((status["semantic"], status["offline"], status["pausedBy"]), ("paused_offline", True, []))
        self.assertIn("R4", self.by_meaning("budget review"))
        search.set_offline(False)
        self.settle()
        self.assertIn("R4", self.by_meaning("budget review", ACCOUNT))
        self.assertEqual(self.indexer.status()["semantic"], "ready")

    def test_back_online_an_item_that_failed_is_embedded_at_once(self):
        self.gateway.reachable = False
        self.exchange(ACCOUNT, "C1", 4, "what about the budget review number 4", "It moved to Friday")
        self.settle()
        self.assertIsNotNone(self.rag.pending.held(ACCOUNT))
        self.gateway.reachable = True
        search.set_offline(True)
        search.set_offline(False)
        self.settle()
        self.assertIn("R4", self.by_meaning("budget review", ACCOUNT))

    def test_only_local_models_offline_is_ready(self):
        self.use_key(ACCOUNT, None)
        self.settle()
        search.set_offline(True)
        self.assertEqual(self.index.semantic(), "ready")

    def test_offline_in_the_middle_of_a_switch_the_local_vectors_answer(self):
        self.some_chats(OTHER)
        self.settle()
        search.set_offline(True)
        self.use_key(OTHER, LARGE)
        self.settle()
        self.assertEqual(sorted(self.by_meaning("budget review", OTHER)), ["R1", "R2", "R3"])


class FakeClient:
    """What AccountModel uses of the sync client."""

    def __init__(self, partition, answer):
        self.appliers = []
        self._partition, self._answer, self._wire, self.asked = partition, answer, self, []

    def partition(self):
        return self._partition

    async def _call(self, method, path):
        self.asked.append((method, path))
        if isinstance(self._answer, Exception):
            raise self._answer
        return wire.Reply(*self._answer)


class AccountModelTest(ModelsCase):
    def settle_with(self, answer, vault=True, partition=ACCOUNT):
        client = FakeClient(partition, answer)
        with mock.patch.object(keys, "held", return_value=vault) as asked:
            asyncio.run(account_embedding.AccountModel(client, self.index.models, search.models_changed).settle(ACCOUNT))
        self.asked_vault = asked.call_args_list
        return client

    def test_nothing_is_asked_while_the_switch_is_off(self):
        client = self.settle_with((200, {"model": LARGE}))
        self.assertEqual((client.asked, self.asked_vault, self.index.models.of(ACCOUNT)), ([], [], GRANITE))

    def test_the_accounts_model_counts_with_its_vendors_key_here(self):
        self.index.models.use_account_key(ACCOUNT, True)
        self.settle_with((200, {"model": LARGE}))
        self.assertEqual((self.index.models.of(ACCOUNT), self.asked_vault), (LARGE, [mock.call(ACCOUNT, "embedding", "voyage")]))
        self.assertFalse(self.indexer._looked_for_missing)
        for answer, vault in (((200, {"model": LARGE}), False), ((200, {"model": None}), True)):
            self.index.models.set_account_model(ACCOUNT, LARGE)
            self.settle_with(answer, vault)
            self.assertEqual(self.index.models.of(ACCOUNT), GRANITE)

    def test_no_answer_changes_nothing(self):
        self.index.models.use_account_key(ACCOUNT, True)
        self.index.models.set_account_model(ACCOUNT, LARGE)
        for answer, vault in ((wire.Unreachable("no connection"), True), ((502, {"code": "X"}), True), ((200, None), True),
                              ((200, {"model": OPENAI}), None)):
            with self.subTest(answer=answer, vault=vault):
                self.settle_with(answer, vault)
                self.assertEqual(self.index.models.of(ACCOUNT), LARGE)

    def test_another_accounts_line_settles_nothing(self):
        self.index.models.use_account_key(ACCOUNT, True)
        client = self.settle_with((200, {"model": LARGE}), partition=OTHER)
        self.assertEqual((client.asked, self.index.models.of(ACCOUNT)), ([], GRANITE))

    def test_the_switch_turned_off_while_the_cloud_was_asked_stays_off(self):
        self.index.models.use_account_key(ACCOUNT, True)
        self.index.models.use_account_key(ACCOUNT, False)
        self.assertFalse(self.index.models.set_account_model(ACCOUNT, LARGE))
        self.assertIsNone(self.database.meta(ACCOUNT_KEY + ACCOUNT))


class RoutesTest(ModelsCase):
    def setUp(self):
        super().setUp()
        app = FastAPI()
        app.include_router(routes.router)
        self.http = TestClient(app)
        self.client = FakeClient(ACCOUNT, (200, {"model": LARGE}))
        patches = (mock.patch.object(account_embedding, "_account_model", account_embedding.AccountModel(
                       self.client, self.index.models, search.models_changed)),
                   mock.patch.object(keys, "_listed", side_effect=lambda partition: frozenset({("embedding", "voyage")})
                                     if partition == ACCOUNT else frozenset()))
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def test_the_accounts_switch(self):
        path = f"/engine/partitions/{ACCOUNT}/embedding"
        self.assertEqual(self.http.get(path).json(), {"useAccountKey": False, "hasKey": True})
        self.assertEqual(self.http.put(path, json={"useAccountKey": True}).json(), {"useAccountKey": True, "hasKey": True})
        self.assertEqual(self.index.models.of(ACCOUNT), LARGE)
        self.assertEqual(self.http.get(f"/engine/partitions/{OTHER}/embedding").json(), {"useAccountKey": False, "hasKey": False})
        self.assertEqual(self.http.put(path, json={"useAccountKey": False}).json(), {"useAccountKey": False, "hasKey": True})
        self.assertEqual(self.index.models.of(ACCOUNT), GRANITE)
        for body in ({}, {"useAccountKey": "true"}, []):
            self.assertEqual(self.http.put(path, json=body).status_code, 400)
        with mock.patch.object(sync, "is_leaving", side_effect=lambda account: account == ACCOUNT):
            refused = self.http.put(path, json={"useAccountKey": True})
            self.assertEqual((refused.status_code, refused.json()), (409, {"code": "ACCOUNT_NOT_SIGNED_IN"}))
            self.assertFalse(self.index.models.uses_account_key(ACCOUNT), "nothing is noted of an account whose data is going")
        refused = self.http.put("/engine/partitions/local/embedding", json={"useAccountKey": True})
        self.assertEqual((refused.status_code, refused.json()), (409, {"code": "ACCOUNT_REQUIRED"}))

    def test_the_local_model(self):
        self.assertEqual(self.http.put("/engine/search/model", json={"id": SECOND}).json()["model"]["id"], SECOND)
        refused = self.http.put("/engine/search/model", json={"id": "nope"})
        self.assertEqual((refused.status_code, refused.json()), (409, {"code": "EMBEDDING_MODEL_NOT_INSTALLED"}))
        self.assertEqual(self.http.put("/engine/search/model", json={"id": 1}).status_code, 400)

    def test_offline_beside_the_pause_reasons(self):
        self.assertTrue(self.http.post("/engine/search/pause", json={"reasons": ["battery"], "offline": True}).json()["offline"])
        self.assertTrue(self.http.post("/engine/search/pause", json={"reasons": []}).json()["offline"], "left out: as it was")
        self.assertFalse(self.http.post("/engine/search/pause", json={"reasons": [], "offline": False}).json()["offline"])
        self.assertEqual(self.http.post("/engine/search/pause", json={"reasons": [], "offline": 1}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
