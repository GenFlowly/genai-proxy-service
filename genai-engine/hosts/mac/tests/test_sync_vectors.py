"""The account's embedding model on this Mac and its vectors in the account's
vector DB (UA-637): after a pull the sidecar asks the proxy for the account's
model, embeds the signed-in partition on it through the gateway when this
Mac holds the vendor's key, pushes the vectors within a budget and marks
them, tells the cloud about deleted documents, and keeps imported history,
This Mac's rows and a keyless account on granite, which never leaves. Against
the fake sync server with the vectors routes, a fake gateway and the
harness's fake host. Run with `python -m unittest hosts.mac.tests.test_sync_vectors`."""
import asyncio
import json
import unittest
from types import SimpleNamespace
from typing import Optional
from unittest.mock import patch

import httpx

import ports
from graph import chunker
from hosts.mac import search
from hosts.mac import keys as vault_keys
from hosts.mac.sync import vectors as cloud_vectors
from hosts.mac.sync.state import iso
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.test_search import FakeEmbedder
from hosts.mac.tests.test_sync import P, Harness
from hosts.mac.vectors import SqliteVectors
from items import common, parts, versions
from ports.cloud import vectors as zilliz
from tests.fake_zilliz import FakeMilvus, fake_vectors

load_tests = sandbox.whole_module(__name__)

VOYAGE = "voyage/voyage-4-large"
LONG = "\n\n".join(["word " * 300] * 3)


class FakeGateway:
    """Electron's gateway as the engine sees it: Voyage answers with a vector per text."""

    def __init__(self):
        self.requests: list[dict] = []

    def base_url(self, vendor):
        return f"http://engine-host/vendor/{vendor}"

    def http_client(self, vendor, timeout=None, module=None):
        def answer(request: httpx.Request):
            body = json.loads(request.content)
            self.requests.append(body)
            vectors = [[1.0, float(len(t)), 0.5] for t in body["input"]]
            return httpx.Response(200, json={"data": [{"index": i, "embedding": v} for i, v in enumerate(vectors)]})

        return httpx.Client(transport=httpx.MockTransport(answer))


class FakeVectorsServer(FakeSyncServer):
    """The sync route as before, plus the proxy's embedding model and vectors routes."""

    def __init__(self, clock):
        super().__init__(clock)
        self.model = VOYAGE
        self.model_status = 200
        self.model_asks = 0
        self.vector_pushes: list[dict] = []
        self.deletes: list[dict] = []
        self.push_reply = None
        # Where a push's rows are written, by the cloud's own code; None keeps the calls only.
        self.zilliz: Optional[FakeMilvus] = None
        # How many of the next pushes are written without the Mac getting the answer.
        self.lost_replies = 0

    def store(self, body: dict) -> dict:
        rows = [{**r, "item_id": r["itemId"], "data_type": r["dataType"]} for r in body["rows"]]
        types = SimpleNamespace(VARCHAR="VARCHAR", FLOAT_VECTOR="FLOAT_VECTOR", INT64="INT64")
        with patch.object(zilliz, "_data_type", lambda: types):
            written = fake_vectors(self.zilliz).upsert(body["model"], rows, model_revision=body["modelRevision"],
                                                       chunk_params=body["chunkParams"], account_id=P)
        return {"upserted": written}

    def respond(self, method, path, query, headers, text):
        if path == cloud_vectors.MODEL_PATH:
            self.model_asks += 1
            return (self.model_status, {"model": self.model}) if self.model_status == 200 else (self.model_status, {"code": "X"})
        if path == cloud_vectors.PUSH_PATH:
            body = json.loads(text)
            self.vector_pushes.append(body)
            if self.zilliz is not None and self.push_reply is None:
                written = self.store(body)
                self.lost_replies -= 1
                return (503, {}) if self.lost_replies >= 0 else (200, written)
            return self.push_reply or (200, {"upserted": len(body["rows"])})
        if path == cloud_vectors.DELETE_PATH:
            body = json.loads(text)
            self.deletes.append(body)
            return 200, {"deleted": len(body["itemIds"])}
        return super().respond(method, path, query, headers, text)


class VectorsSyncTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = Harness(self, server=FakeVectorsServer)
        self.server, self.script = self.h.server, self.h.script
        self.script.default_keys = {("llm", "openai"), ("embedding", "voyage")}
        vault_keys._cache.clear()
        self.vectors = SqliteVectors(self.h.database)
        self.index = search.install(self.h.database, self.vectors, self.h.storage)
        self.addCleanup(search.reset)
        self.indexer = search.indexer()
        self.granite = FakeEmbedder()
        search.set_embedder(self.granite)
        self.gateway = FakeGateway()
        ports.install("gateway", self.gateway)
        self.sync = cloud_vectors.register(self.h.client, self.index)
        self.addCleanup(vault_keys.embedding_key_listeners.remove, self.sync.keys_changed)
        # The item layer stamps its rows by the test's clock, as the server does.
        clock = patch.object(common, "now_iso", lambda: iso(self.h.clock.now))
        clock.start()
        self.addCleanup(clock.stop)

    async def asyncTearDown(self):
        await self.h.client.stop()

    def sign_in(self):
        self.h.sign_in()

    async def settled(self):
        await self.h.settle()
        for _ in range(300):
            await asyncio.sleep(0.01)
            if self.sync._task is None and not self.h.client._tasks:
                break

    def embed_all(self):
        self.indexer._apply_queued()
        self.indexer._embed_some(10_000)

    async def pass_again(self):
        await self.h.client.sync_now()
        await self.settled()

    def rows_of(self, model, account):
        info = self.vectors.collection(model)
        if info is None:
            return []
        return self.h.database.conn().execute(f"SELECT id, pushed FROM {info['table']} WHERE account_id = ? ORDER BY id",
                                              (account,)).fetchall()

    async def test_the_signed_in_partition_embeds_on_the_accounts_model_and_its_vectors_go_up_once(self):
        conversation = self.h.conversation("Trip")
        message = self.h.message(conversation, "user", "book the train to Lisbon")
        self.h.storage.put_item("local", "Message", {"messageId": "L1", "conversationId": "CL", "text": "this Mac's own note",
                                                     "role": "user", "createdAt": "2026-12-20T10:00:00Z"})
        self.index.put(search.AGENT_DATA, search.Doc("note:imported.md", "note", "imported cli history", note=True))
        self.sign_in()
        await self.settled()
        self.assertEqual(self.index.model_for(P), VOYAGE)
        self.assertIsNone(self.index.account_embedders.get("local"))
        self.embed_all()
        self.assertEqual(len(self.rows_of(VOYAGE, P)), 1)
        self.assertEqual(len(self.rows_of(self.granite.model_id, "local")), 1)
        self.assertEqual(len(self.rows_of(self.granite.model_id, search.AGENT_DATA)), 1)
        self.assertEqual(self.gateway.requests[0]["input"], ["book the train to Lisbon"])

        await self.pass_again()

        self.assertEqual(len(self.server.vector_pushes), 1)
        push = self.server.vector_pushes[0]
        self.assertEqual((push["model"], push["chunkParams"]["chunker"]), (VOYAGE, "paragraph-pack/v1"))
        self.assertEqual([(r["id"], r["itemId"], r["dataType"], r["text"], r["metadata"]["parent"]) for r in push["rows"]],
                         [(f"message:{message}#0", message, "conversation", "book the train to Lisbon", conversation)])
        self.assertEqual(len(push["rows"][0]["vector"]), 3)
        self.assertEqual(self.rows_of(VOYAGE, P)[0][1], 1, "marked pushed")
        self.assertEqual(self.sync.last_push, {"model": VOYAGE, "pushed": 1, "left": 0})

        await self.pass_again()
        self.assertEqual(len(self.server.vector_pushes), 1, "nothing left to push")

    async def test_each_row_says_how_many_chunks_its_text_has_also_where_they_go_in_several_calls(self):
        message = self.h.message(self.h.conversation("Trip"), "user", "\n\n".join(["a line of the plan " * 60] * 3))
        self.sign_in()
        await self.settled()
        self.embed_all()
        with patch.object(cloud_vectors, "PUSH_ROWS_PER_CALL", 2):
            await self.pass_again()
        self.assertEqual([[(r["id"], r["chunk"], r["chunks"]) for r in push["rows"]] for push in self.server.vector_pushes],
                         [[(f"message:{message}#0", 0, 3), (f"message:{message}#1", 1, 3)], [(f"message:{message}#2", 2, 3)]])

    async def test_a_row_whose_document_isnt_listed_goes_without_that_number(self):
        self.h.message(self.h.conversation("Trip"), "user", "book the train")
        self.sign_in()
        await self.settled()
        self.embed_all()
        self.h.database.write(lambda conn: conn.execute("DELETE FROM search_docs WHERE account_id = ?", (P,)))
        await self.pass_again()
        self.assertEqual([("chunks" in r, r["text"]) for push in self.server.vector_pushes for r in push["rows"]], [(False, "book the train")])

    async def test_a_deleted_document_is_deleted_in_the_cloud_on_the_next_pass(self):
        conversation = self.h.conversation("Trip")
        message = self.h.message(conversation, "user", "book the train")
        self.sign_in()
        await self.settled()
        self.embed_all()
        await self.pass_again()
        self.h.storage.delete_item(P, "Message", {"messageId": message})
        self.indexer._apply_queued()
        await self.pass_again()
        self.assertEqual(self.server.deletes, [{"model": VOYAGE, "itemIds": [message]}])
        self.assertEqual(self.h.database.conn().execute("SELECT COUNT(*) FROM vector_deletes").fetchone()[0], 0)

    async def test_without_the_vendors_key_on_this_mac_the_partition_stays_on_granite_and_nothing_leaves(self):
        self.script.default_keys = {("llm", "openai")}
        vault_keys._cache.clear()
        conversation = self.h.conversation("Trip")
        self.h.message(conversation, "user", "book the train")
        self.sign_in()
        await self.settled()
        self.assertEqual(self.index.model_for(P), self.granite.model_id)
        self.embed_all()
        await self.pass_again()
        self.assertEqual(self.server.vector_pushes, [])
        self.assertEqual(self.gateway.requests, [])

    async def test_the_key_going_away_moves_the_partition_back_to_granite_and_re_embeds_it(self):
        conversation = self.h.conversation("Trip")
        self.h.message(conversation, "user", "book the train")
        self.sign_in()
        await self.settled()
        self.embed_all()
        await self.pass_again()
        self.assertEqual(len(self.server.vector_pushes), 1)

        self.server.model = None
        await self.pass_again()

        self.assertEqual(self.index.model_for(P), self.granite.model_id)
        self.assertEqual(self.rows_of(VOYAGE, P), [], "the old model's rows went")
        self.assertEqual(self.index.pending_count(P), 1)
        self.embed_all()
        self.assertEqual(len(self.rows_of(self.granite.model_id, P)), 1)
        await self.pass_again()
        self.assertEqual(len(self.server.vector_pushes), 1, "granite vectors never leave")

    async def test_a_push_the_proxy_refuses_waits_for_the_next_pass(self):
        conversation = self.h.conversation("Trip")
        self.h.message(conversation, "user", "book the train")
        self.sign_in()
        await self.settled()
        self.embed_all()
        self.server.push_reply = (409, {"code": "VECTORS_COLLECTION_STALE"})
        await self.pass_again()
        self.assertEqual(len(self.server.vector_pushes), 1)
        self.assertEqual(self.rows_of(VOYAGE, P)[0][1], 0, "still unpushed")
        self.server.push_reply = None
        await self.pass_again()
        self.assertEqual(len(self.server.vector_pushes), 2)
        self.assertEqual(self.rows_of(VOYAGE, P)[0][1], 1)

    async def test_rows_the_cloud_leaves_out_of_a_push_are_not_sent_again(self):
        conversation = self.h.conversation("Trip")
        self.h.message(conversation, "user", "book the train")
        self.sign_in()
        await self.settled()
        self.embed_all()
        self.server.push_reply = (200, {"upserted": 0})
        await self.pass_again()
        self.assertEqual(self.rows_of(VOYAGE, P)[0][1], 1)
        await self.pass_again()
        self.assertEqual(len(self.server.vector_pushes), 1)

    async def test_the_model_is_kept_from_the_last_answer_when_the_proxy_cannot_say(self):
        self.sign_in()
        await self.settled()
        self.assertEqual(self.index.model_for(P), VOYAGE)
        self.server.model_status = 503
        await self.pass_again()
        self.assertEqual(self.index.model_for(P), VOYAGE)

    async def test_an_embedding_key_stored_on_this_mac_starts_a_pass(self):
        self.sign_in()
        await self.settled()
        asks = self.server.model_asks
        vault_keys._embedding_key_changed(P, "embedding", "voyage")
        await self.settled()
        self.assertEqual(self.server.model_asks, asks + 1)
        self.assertEqual(self.index.model_for(P), VOYAGE)
        vault_keys._embedding_key_changed("local", "embedding", "voyage")
        vault_keys._embedding_key_changed(P, "llm", "anthropic")
        await self.settled()
        self.assertEqual(self.server.model_asks, asks + 1, "another partition's key or a chat key asks nothing")

    def in_the_cloud(self, collection: str) -> dict[tuple[str, int], str]:
        """The stored texts by item and chunk."""
        return {(r.get("message_key") or r.get("part_key"), int(rid.rpartition("_")[2])): r["note_value"]
                for rid, r in self.server.zilliz.collections[collection]["rows"].items()}

    def on_this_mac(self) -> dict[tuple[str, int], str]:
        found = self.h.database.conn().execute("SELECT id, text FROM search_chunks WHERE account_id = ?", (P,)).fetchall()
        return {(rid.partition(":")[2].rpartition("#")[0], int(rid.rpartition("#")[2])): text for rid, text in found}

    async def push_everything(self):
        while True:
            self.embed_all()
            await self.pass_again()
            if not self.index.pending_count(P) and not self.sync.last_push["left"]:
                return

    async def test_long_messages_cut_over_several_calls_are_whole_in_the_cloud_whatever_order_the_calls_have(self):
        self.server.zilliz, self.server.lost_replies = FakeMilvus(), 1
        conversation = self.h.conversation("Long")
        for n in range(80):
            self.h.message(conversation, "user", f"message {n}\n\n{LONG}")
        self.sign_in()
        await self.settled()
        await self.push_everything()

        calls = self.server.vector_pushes
        first, second = ({r["id"] for r in call["rows"]} for call in calls[:2])
        self.assertLessEqual(first, second, "what got no answer comes again")
        items = [{r["itemId"] for r in call["rows"]} for call in calls]
        self.assertTrue(any(a & b for a, b in zip(items, items[1:])), "the calls cut an item")
        chunks = self.on_this_mac()
        self.assertEqual(len(chunks), 240)
        self.assertEqual(self.in_the_cloud("conversation_voyage_4_large"), chunks)
        for name, order in (("each call twice", [c for call in calls for c in (call, call)]), ("the last call first", calls[::-1]),
                            ("the last call first, all of them twice", calls[::-1] * 2)):
            with self.subTest(order=name):
                self.server.zilliz = FakeMilvus()
                for call in order:
                    self.server.store(call)
                self.assertEqual(self.in_the_cloud("conversation_voyage_4_large"), chunks)

    async def test_a_message_that_gets_shorter_leaves_nothing_of_the_longer_text_in_the_cloud(self):
        begin, words = "\n\n".join(["word " * 300, "begin " * 300]), "\n\n".join(["more " * 300] * 6)
        for shorter in (begin, f"{begin}\n\nand another end", "word"):
            with self.subTest(chunks=len(chunker.chunk_turn(shorter))):
                self.server.zilliz, self.server.vector_pushes = FakeMilvus(), []
                conversation = self.h.conversation("Long")
                message = self.h.message(conversation, "user", f"{begin}\n\n{words}")
                self.sign_in()
                await self.settled()
                await self.push_everything()
                self.assertGreater(len(self.in_the_cloud("conversation_voyage_4_large")), 6)

                stored = self.h.storage.get_item(P, "Message", {"messageId": message})
                self.h.storage.put_item(P, "Message", {**stored, "text": shorter})
                self.indexer._apply_queued()
                await self.push_everything()

                there = {chunk: text for chunk, text in self.in_the_cloud("conversation_voyage_4_large").items() if message in chunk}
                self.assertEqual(there, {chunk: text for chunk, text in self.on_this_mac().items() if message in chunk})

    async def test_the_text_after_offline_edits_replaces_the_one_pushed_under_the_macs_own_number(self):
        """The server makes one version of several offline edits; the text keeps the number it was indexed under."""
        for offline_edits in (2, 3):
            with self.subTest(offline_edits=offline_edits):
                self.server.zilliz, self.server.vector_pushes = FakeMilvus(), []
                part = parts.create(self.h.storage, P, {"name": "Cite", "text": "one"})["id"]
                self.sign_in()
                await self.settled()
                await self.push_everything()
                part = next(p["id"] for p in self.server.parts.values() if p["clientId"] == part)
                self.h.sign_in(mode="local", partition="local")
                for n in range(offline_edits):
                    self.commit(part, f"offline {n}\n\n{LONG}")
                self.sign_in()
                await self.settled()
                await self.push_everything()
                self.assertEqual(len(self.in_the_cloud("instructions_voyage_4_large")), 3)

                self.commit(part, "short")
                await self.push_everything()

                versions_sent = [r["metadata"]["version"] for call in self.server.vector_pushes for r in call["rows"] if r["chunk"] == 0]
                self.assertEqual(versions_sent, [1, offline_edits + 1, 3], "the last number is no higher than the one before")
                self.assertEqual(self.in_the_cloud("instructions_voyage_4_large"), {(part, 0): "Cite\n\nshort"})

    def commit(self, part: str, text: str) -> None:
        self.h.clock.now += 60
        versions.commit(self.h.storage, P, "parts", part, {"name": "Cite", "text": text}, author_id=P, reason=versions.COMMITTED)
        self.indexer._apply_queued()
        self.h.clock.now += 1


if __name__ == "__main__":
    unittest.main()
