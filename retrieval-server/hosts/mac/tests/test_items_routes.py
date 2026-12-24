"""The item routes on the Mac's SQLite storage, in-process (UA-611): the
proxy's paths and shapes, the partition from X-Identity, refusals as codes,
and a path no module answers as ENGINE_ROUTE_UNKNOWN."""
import json
import os
import shutil
import tempfile
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient

LOCAL = json.dumps({"mode": "local", "partition": "local", "user": None})
SIGNED_IN = json.dumps({"mode": "signedIn", "partition": "cust-1", "user": {"id": "u1", "name": "Ana"}})


class ItemRoutes(unittest.TestCase):
    """An app with the item routes over a fresh engine.sqlite."""

    def setUp(self):
        import ports
        from hosts.mac import db, routes, use_mac_bindings
        from hosts.mac.blobs import FolderBlobs
        from hosts.mac.storage import SqliteStorage

        use_mac_bindings()
        self.dir = tempfile.mkdtemp(prefix="engi")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.blobs = FolderBlobs(os.path.join(self.dir, "blobs"))
        self.store = SqliteStorage(self.database, blobs=self.blobs)
        ports.install("storage", self.store)
        ports.install("blobs", self.blobs)
        self.addCleanup(ports.reset)
        app = FastAPI()
        routes.include(app)
        self.client = TestClient(app)

    def call(self, method, path, identity=LOCAL, **kw):
        return self.client.request(method, f"/api/v1{path}", headers={"X-Identity": identity}, **kw)

    def turn_rows(self, account, conversation_id, space=None, title="Trip"):
        """A conversation and one exchange, as the engine's turn writes them (PortTurnStore)."""
        from turn_semantics import rows
        from turn_semantics.turn import PortTurnStore

        store = PortTurnStore(self.store)
        store.create_conversation(account, {"conversationId": conversation_id, "client": "REACT_APP",
                                            **({"space": space} if space else {}),
                                            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z"})
        store.set_title(account, conversation_id, title)
        base = {"conversationId": conversation_id, "customerId": account, "client": "REACT_APP",
                "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}]}
        store.put_message(account, rows.message_item({**base, "messageId": f"{conversation_id}-u", "role": "user",
                                                      "text": "Where to?", "sequence": 0}))
        store.put_message(account, rows.message_item({**base, "messageId": f"{conversation_id}-a", "role": "assistant",
                                                      "text": "Lisbon.", "sequence": 1, "inputTokens": 7,
                                                      "outputTokens": 2, "costUsd": 0.001,
                                                      "previousMessageId": f"{conversation_id}-u"}))
        store.touch_conversation(account, conversation_id, {"OPENAI"}, True)


class ConversationRoutesTest(ItemRoutes):
    def test_both_spaces_list_and_read_the_turns_rows(self):
        self.turn_rows("local", "chat-1")
        self.turn_rows("local", "build-1", space="build")
        chat = self.call("GET", "/conversations?pageSize=10&space=chat").json()
        build = self.call("GET", "/conversations?space=build").json()
        self.assertEqual([c["conversationId"] for c in chat["conversations"]], ["chat-1"])
        self.assertEqual([c["conversationId"] for c in build["conversations"]], ["build-1"])
        row = chat["conversations"][0]
        self.assertEqual((row["title"], row["vendors"], row["role"], row["space"], row["unread"]),
                         ("Trip", ["OPENAI"], "OWNER", "chat", False))
        history = self.call("GET", "/chat?conversationId=build-1").json()
        self.assertEqual(history["space"], "build")
        [pair] = history["promptAndResponseList"]
        self.assertEqual((pair["prompt"]["prompt"], pair["responses"][0]["text"], pair["responses"][0]["costUsd"]),
                         ("Where to?", "Lisbon.", 0.001))
        self.assertEqual(pair["sender"], {"customerId": "local", "name": None, "picture": None})
        usage = self.call("GET", "/message/usage?conversationId=build-1&messageId=build-1-a").json()
        self.assertEqual((usage["inputTokens"], usage["outputTokens"]), (7, 2))

    def test_pin_read_fork_and_delete(self):
        self.turn_rows("local", "c1")
        self.assertEqual(self.call("POST", "/conversation/pin?conversationId=c1").json(), {"status": "success"})
        pinned = self.call("GET", "/conversations/pinned?space=chat").json()["conversations"]
        self.assertEqual([c["conversationId"] for c in pinned], ["c1"])
        self.assertEqual(self.call("POST", "/conversation/read?conversationId=c1").status_code, 200)
        forked = self.call("POST", "/conversation/fork?conversationId=c1&messageId=c1-u").json()
        self.assertEqual((forked["title"], forked["parentConversationId"], forked["space"]), ("Forked Trip", "c1", "chat"))
        self.assertTrue(forked["pinnedAt"])
        copy = self.call("GET", f"/chat?conversationId={forked['conversationId']}").json()
        self.assertEqual(copy["promptAndResponseList"][0]["responses"], [])
        self.assertEqual(self.call("DELETE", "/conversation/c1").json(), {"status": "success"})
        self.assertEqual(self.call("GET", "/chat?conversationId=c1").json(), {"code": "ACCESS_DENIED"})
        stone = self.database.conn().execute("SELECT body FROM items WHERE tbl = 'ItemTombstones'").fetchone()
        self.assertEqual(json.loads(stone[0])["itemId"], "c1")

    def test_a_partitions_rows_are_its_own(self):
        self.turn_rows("cust-1", "theirs")
        self.assertEqual(self.call("GET", "/conversations").json()["conversations"], [])
        response = self.call("POST", "/conversation/pin?conversationId=theirs")
        self.assertEqual((response.status_code, response.json()["code"]), (403, "CONVERSATION_PIN_FORBIDDEN"))
        mine = self.call("GET", "/chat?conversationId=theirs", identity=SIGNED_IN).json()
        self.assertEqual(mine["promptAndResponseList"][0]["sender"]["name"], "Ana")

    def test_refusals_are_codes_with_params(self):
        response = self.call("GET", "/chat")
        self.assertEqual((response.status_code, response.json()),
                         (400, {"code": "MISSING_PARAMETER", "params": {"name": "conversationId"}}))
        response = self.call("GET", "/conversations?space=draft")
        self.assertEqual((response.status_code, response.json()),
                         (400, {"code": "SPACE_INVALID", "params": {"space": "draft"}}))
        self.assertEqual(self.client.get("/api/v1/conversations").json(), {"code": "ENGINE_IDENTITY_MISSING"})

    def test_a_path_no_module_answers_is_route_unknown(self):
        response = self.call("POST", "/no-such/thing")
        self.assertEqual((response.status_code, response.json()), (404, {"code": "ENGINE_ROUTE_UNKNOWN"}))

    def test_a_reply_step_texts_are_read_from_the_partitions_blobs(self):
        self.turn_rows("local", "c1")
        path = "/conversation/c1/messages/c1-a/activity-detail"
        self.assertEqual(self.call("GET", path).json()["code"], "CONVERSATION_MESSAGE_NOT_FOUND")
        self.blobs.write("local/activity/c1/c1-a.json", json.dumps({"v": 1, "steps": {"s1": {"prompt": "p"}}}).encode())
        self.assertEqual(self.call("GET", path).json(), {"v": 1, "steps": {"s1": {"prompt": "p"}}})


class ProjectRoutesTest(ItemRoutes):
    def test_a_build_project_holds_build_conversations_and_its_delete_keeps_them(self):
        made = self.call("POST", "/project", json={"name": " Engine ", "space": "build"}).json()
        self.assertEqual((made["name"], made["space"]), ("Engine", "build"))
        self.assertEqual(self.call("GET", "/projects?space=build").json()["projects"][0]["projectId"], made["projectId"])
        self.assertEqual(self.call("GET", "/projects?space=chat").json()["projects"], [])
        self.turn_rows("local", "b1", space="build")
        self.turn_rows("local", "c1")
        pid = made["projectId"]
        refused = self.call("POST", f"/conversation/assign-project?conversationId=c1&projectId={pid}")
        self.assertEqual((refused.status_code, refused.json()["code"]), (400, "PROJECT_NOT_IN_CONVERSATION_SPACE"))
        self.assertEqual(self.call("POST", f"/conversation/assign-project?conversationId=b1&projectId={pid}").status_code, 200)
        listed = self.call("GET", f"/projects/conversations?projectId={pid}&space=build").json()
        self.assertEqual([c["conversationId"] for c in listed["conversations"]], ["b1"])
        self.assertEqual(self.call("GET", "/conversations?space=build").json()["conversations"][0]["projectName"], "Engine")
        self.assertEqual(self.call("POST", f"/project/rename?projectId={pid}", json={"name": "Core"}).status_code, 200)
        self.assertEqual(self.call("DELETE", f"/project?projectId={pid}").json(), {"status": "success"})
        self.assertIsNone(self.call("GET", "/conversations?space=build").json()["conversations"][0]["projectId"])
        response = self.call("DELETE", f"/project?projectId={pid}")
        self.assertEqual((response.status_code, response.json()["code"]), (404, "PROJECT_NOT_FOUND"))

    def test_a_code_agents_conversation_is_build(self):
        from items.conversations import agent_space

        self.store.put_item("local", "CustomerGraphs", {"graphId": "g1", "category": "CODE", "nodes": []})
        self.assertEqual(agent_space(self.store, "local", "g1"), "build")
        self.assertEqual(agent_space(self.store, "cust-1", "g1"), "chat")


class TurnBookkeepingTest(ItemRoutes):
    def test_a_turn_with_an_agent_counts_its_use_and_the_reference_is_seeded_once(self):
        import reference
        from turn_semantics import turn

        self.assertTrue(reference.seed(self.store))
        self.assertFalse(reference.seed(self.store))
        turn._record_agent_use("local", "g1")
        turn._record_agent_use("local", "g1")
        self.assertEqual(self.store.get_item("local", "CustomerAgentUsage", {"graphId": "g1"})["usageCount"], 2)


if __name__ == "__main__":
    unittest.main()
