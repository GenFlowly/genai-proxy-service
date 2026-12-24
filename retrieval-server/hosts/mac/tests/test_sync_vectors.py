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
import os
import secrets
import tempfile
import unittest

import httpx

import ports
from hosts.mac import hostclient, search
from hosts.mac import keys as vault_keys
from hosts.mac.sync import vectors as cloud_vectors
from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.harness import FakeHost, Script
from hosts.mac.tests.test_search import FakeEmbedder
from hosts.mac.tests.test_sync import P, USER, Harness
from hosts.mac.vectors import SqliteVectors

MAC = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
VOYAGE = "voyage/voyage-4-large"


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

    def respond(self, method, path, query, headers, text):
        if path == cloud_vectors.MODEL_PATH:
            self.model_asks += 1
            return (self.model_status, {"model": self.model}) if self.model_status == 200 else (self.model_status, {"code": "X"})
        if path == cloud_vectors.PUSH_PATH:
            body = json.loads(text)
            self.vector_pushes.append(body)
            return self.push_reply or (200, {"upserted": len(body["rows"])})
        if path == cloud_vectors.DELETE_PATH:
            body = json.loads(text)
            self.deletes.append(body)
            return 200, {"deleted": len(body["itemIds"])}
        return super().respond(method, path, query, headers, text)


class VectorsSyncTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = Harness(self)
        self.server = FakeVectorsServer(clock=self.h.clock).start()
        self.addCleanup(self.server.stop)
        self.script = Script()
        self.script.default_keys = {("llm", "openai"), ("embedding", "voyage")}
        socket_dir = tempfile.mkdtemp(prefix="engv", dir="/tmp")
        token = secrets.token_bytes(16)
        self.host = FakeHost(os.path.join(socket_dir, "h.sock"), token, self.script).start()
        self.addCleanup(self.host.stop)
        hostclient.install(hostclient.HostSocket(self.host.socket_path, token))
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

    async def asyncTearDown(self):
        await self.h.client.stop()

    def sign_in(self):
        self.h.client.account(mode="signedIn", partition=P, user=USER, app_version="1.0.0", runner_id=MAC,
                              api_origin=self.server.url)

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


if __name__ == "__main__":
    unittest.main()
