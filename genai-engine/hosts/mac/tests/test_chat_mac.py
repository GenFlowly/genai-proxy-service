"""Chat as This Mac against a real sidecar and a fake host (UA-617): a turn on
a vendor this Mac has no key for is refused with a code before anything is
written; with a key the model writes the new conversation's title; a
conversation the cloud ran, pulled into the store, goes on here."""
import asyncio
import json
import sqlite3
import time
import unittest
from types import SimpleNamespace
from unittest import mock

from hosts.mac.tests.harness import FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn


def _rows(sidecar, table):
    return [json.loads(r[0]) for r in sidecar.db().execute(
        "SELECT body FROM items WHERE account_id = 'local' AND tbl = ?", (table,)).fetchall()]


class ChatMacTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("eng")
        cls.sidecar = Sidecar(cls.base)
        cls.script = Script()
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.sidecar.start()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def setUp(self):
        self.script.default_keys = {("llm", "openai")}

    def test_a_turn_on_a_vendor_without_a_key_is_refused_with_a_code_and_writes_nothing(self):
        before = len(_rows(self.sidecar, "Conversation"))
        body = {"aiConfig": {"aiVendor": "CLAUDE", "model": "claude-test"}, "conversationId": "", "client": "REACT_APP",
                "prompt": {"prompt": "Hello there"}}
        response = self.sidecar.post("/api/v1/generate-text-stream", json=body)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {"code": "MAC_VENDOR_KEY_MISSING", "params": {"vendor": "Anthropic"}})
        self.assertEqual(len(_rows(self.sidecar, "Conversation")), before)
        self.script.default_keys = set()
        time.sleep(2.1)
        refused = self.sidecar.post("/api/v1/generate-text", json={**body, "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}]})
        self.assertEqual(refused.json()["params"], {"vendor": "OpenAI"})
        self.script.default_keys = {("llm", "openai")}
        time.sleep(2.1)

    def test_a_model_without_a_key_beside_one_that_answered_is_a_failed_result(self):
        """Turned down as a whole, the first model's answer would be lost."""
        self.script.answers["Name one lake"] = "Ladoga."
        body = {"aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}, {"aiVendor": "CLAUDE", "model": "claude-test"}],
                "conversationId": "", "client": "REACT_APP", "prompt": {"prompt": "Name one lake."}}
        response = self.sidecar.post("/api/v1/generate-text", json=body)
        self.assertEqual(response.status_code, 200)
        answered, refused = response.json()["results"]
        self.assertEqual((answered["text"], answered.get("error")), ("Ladoga.", None))
        self.assertIn(answered["messageId"], {m["messageId"] for m in _rows(self.sidecar, "Message")})
        self.assertEqual((refused["messageId"], refused["conversationId"]), (None, answered["conversationId"]))
        self.assertEqual(refused["error"], {"error": "This needs a Anthropic key on this Mac. Add it in Settings.",
                                            "code": "MAC_VENDOR_KEY_MISSING", "params": {"vendor": "Anthropic"}})

    def test_a_turn_without_a_pick_runs_the_seeded_default_chat_agent_as_one_llm_step(self):
        """UA-667: the sidecar seeds the cloud's default Chat agent, so a turn with no agentId runs it (memory, one
        answering step, its tools unused) exactly as asking for it by id does, and as the direct pipeline did."""
        from items import agents

        chat_agent = agents.seeded_id("GRP", "system-agent", "chat")
        self.script.answers["Name one sea"] = "The Baltic."

        def turn(agent_id):
            before = len(self.script.calls)
            body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                    "prompt": {"prompt": "Name one sea."}, **({"agentId": agent_id} if agent_id else {})}
            _, frames = stream_turn(self.sidecar, body)
            self.assertEqual(frames[-1]["status"], "ok", frames)
            self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "The Baltic.")
            answers = [c for c in self.script.calls[before:] if c["prompt"].startswith("Name one sea")]
            steps = [f["v"]["node"] for f in frames if f["t"] == "ac" and f["v"].get("node") not in (None, "__run__")]
            return len(answers), [n for i, n in enumerate(steps) if n not in steps[:i]]

        by_default = turn(None)
        self.assertEqual(by_default, turn(chat_agent))
        self.assertEqual(by_default[0], 1)
        self.assertEqual(set(by_default[1]), {agents.seeded_id("NOD", "system-agent", "chat#memory"),
                                              agents.seeded_id("NOD", "system-agent", "chat#agent")})

    def test_a_picked_instruction_reaches_the_model_and_another_accounts_does_not(self):
        made = self.sidecar.post("/api/v1/instruction", json={"name": "Reviewer", "instruction": "Cite every source."})
        self.assertEqual(made.status_code, 200, made.text)
        mine = made.json()["id"]
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        with conn:
            conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('CU_other', 'Instructions', ?, ?)",
                         ("INS-other#0000000001", json.dumps({"instructionId": "INS-other", "version": 1, "instructions": "Not yours.",
                                                              "instructionKey": "INS-other#0000000001", "customerId": "CU_other"})))
        conn.close()
        self.script.answers["Name one hill"] = "Munamagi."

        def asked_with(instruction_id):
            before = len(self.script.calls)
            _, frames = stream_turn(self.sidecar, {
                "aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                "prompt": {"prompt": "Name one hill.", "instructionId": instruction_id, "instructionVersion": "1"}})
            self.assertEqual(frames[-1]["status"], "ok", frames)
            return json.dumps(next(c for c in self.script.calls[before:] if c["prompt"].startswith("Name one hill"))["messages"])

        self.assertIn("Cite every source.", asked_with(mine))
        self.assertNotIn("Not yours.", asked_with("INS-other"))

    def test_with_a_key_the_model_titles_a_new_conversation_once_the_reply_is_in(self):
        self.script.answers["What is the capital of Portugal"] = "Lisbon."
        self.script.answers["Title for this conversation"] = "Capital of Portugal"
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                "prompt": {"prompt": "What is the capital of Portugal?"}}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        conversation = response.headers["x-conversation-id"]
        title = None
        for _ in range(100):
            row = next(r for r in _rows(self.sidecar, "Conversation") if r["conversationId"] == conversation)
            title = row.get("title")
            if title == "Capital of Portugal":
                break
            time.sleep(0.1)
        self.assertEqual(title, "Capital of Portugal")
        self.assertTrue(any(c["prompt"].startswith("Title for this conversation") for c in self.script.calls))

    def test_a_reply_has_the_time_of_its_runs_last_event(self):
        from turn_semantics import turn as turns

        self.script.answers["Name one river"] = "The Neva."
        response, frames = stream_turn(self.sidecar, {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "",
                                                      "client": "REACT_APP", "prompt": {"prompt": "Name one river."}})
        reply = next(m for m in _rows(self.sidecar, "Message") if m["messageId"] == response.headers["x-response-message-id"])
        run_id = next(f["v"] for f in frames if f["t"] == "run")
        ended, = self.sidecar.db().execute("SELECT created_at FROM run_events WHERE run_id = ? AND terminal", (run_id,)).fetchone()
        self.assertEqual(reply["createdAt"], turns.iso(ended / 1000))

    def test_a_conversation_the_cloud_ran_goes_on_here_once_it_is_in_the_store(self):
        conversation, user, reply = "conv-from-cloud", "msg-user-cloud", "msg-reply-cloud"
        rows = [
            ("Conversation", conversation, {"conversationId": conversation, "client": "REACT_APP", "title": "Trip",
                                            "createdAt": "2026-12-20T10:00:00Z", "updatedAt": "2026-12-20T10:00:05Z"}),
            ("Message", user, {"messageId": user, "conversationId": conversation, "role": "user", "sequence": 0,
                               "client": "REACT_APP", "text": "Plan a trip to Porto", "previousMessageId": "",
                               "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}]}),
            ("Message", reply, {"messageId": reply, "conversationId": conversation, "role": "assistant", "sequence": 1,
                                "client": "REACT_APP", "text": "Day one: Ribeira.", "previousMessageId": user,
                                "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}]}),
        ]
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        with conn:
            for table, pk, body in rows:
                conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', ?, ?, ?)",
                             (table, pk, json.dumps({**body, "customerId": "local"})))
        conn.close()
        self.script.answers["And day two"] = "Day two: Foz."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": conversation,
                "client": "REACT_APP", "prompt": {"prompt": "And day two?"}}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Day two: Foz.")
        messages = {}
        for _ in range(100):
            messages = {m["messageId"]: m for m in _rows(self.sidecar, "Message") if m["conversationId"] == conversation}
            if response.headers["x-response-message-id"] in messages:
                break
            time.sleep(0.1)
        new_user = messages[response.headers["x-message-id"]]
        self.assertEqual(new_user["previousMessageId"], reply)
        self.assertEqual(messages[response.headers["x-response-message-id"]]["text"], "Day two: Foz.")


WEB_GRAPH = "GRweb"


def _web_graph() -> dict:
    nodes = [
        {"nodeId": "agent", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
            {"input_template": "{original_query}", "output_key": "generated_response", "is_streaming": True,
             "tools": ["web_search"]})},
        {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": json.dumps({"tools": ["web_search"]})},
    ]
    return {"graphId": WEB_GRAPH, "customerId": "local", "name": "Searcher", "isDefault": False, "entryPoint": "agent",
            "maxIterations": 10, "nodes": nodes, "edges": json.dumps({
                "edges": [{"from": "tools", "to": "agent"}],
                "conditional_edges": [{"from": "agent", "condition_type": "tool_route",
                                       "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})}


class ChatToolsMacTest(unittest.TestCase):
    """A Chat turn with web search, and a regenerate, on one LLM key."""

    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("eng")
        cls.sidecar = Sidecar(cls.base)
        cls.script = Script()
        cls.script.default_keys = {("llm", "openai"), ("search", "tavily")}
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.sidecar.start()
        conn = sqlite3.connect(f"{cls.sidecar.data_dir}/engine.sqlite", timeout=30)
        with conn:
            conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                         (WEB_GRAPH, json.dumps(_web_graph())))
        conn.close()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def test_a_chat_turn_with_web_search_streams_its_sources(self):
        self.script.tool_calls["SEARCH"] = [{"id": "call_ws", "type": "function", "function": {
            "name": "web_search", "arguments": json.dumps({"purpose": "Find it", "query": "Porto weather"})}}]
        self.script.answers["SEARCH"] = "Porto is mild today."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                "agentId": WEB_GRAPH, "prompt": {"prompt": "SEARCH the weather in Porto"}}
        response, frames = stream_turn(self.sidecar, body, timeout=90)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Porto is mild today.")
        self.assertEqual([s["query"] for s in self.script.searches], ["Porto weather"])
        self.assertEqual(self.script.searches[0]["auth"], "Bearer gateway")
        self.assertEqual(self.script.searches[0]["partition"], "local")
        self.assertTrue(any(f["t"] == "ws" for f in frames), [f["t"] for f in frames])

    def test_a_vendor_the_gateway_cannot_reach_ends_the_turn_with_vendor_unreachable(self):
        self.script.unreachable.add("OFFLINE")
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                "prompt": {"prompt": "OFFLINE question"}}
        response, frames = stream_turn(self.sidecar, body, timeout=120)
        done = frames[-1]
        self.assertEqual((done["t"], done["status"], done.get("c")), ("done", "error", "VENDOR_UNREACHABLE"), frames)
        err = next(f for f in frames if f["t"] == "err")
        self.assertEqual(err["c"], "VENDOR_UNREACHABLE")
        self.assertNotIn("d", err)

    def test_a_regenerate_answers_the_same_message_again(self):
        self.script.answers["Name a colour"] = "Blue."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "REACT_APP",
                "prompt": {"prompt": "Name a colour"}}
        first, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        conversation, user = first.headers["x-conversation-id"], first.headers["x-message-id"]
        self.script.answers["Name a colour"] = "Green."
        again, frames = stream_turn(self.sidecar, {**body, "conversationId": conversation, "regenerateMessageId": user})
        self.assertEqual(frames[-1]["status"], "ok", frames)
        self.assertEqual(again.headers["x-message-id"], user)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Green.")
        users = [m for m in _rows(self.sidecar, "Message") if m["conversationId"] == conversation and m["role"] == "user"]
        self.assertEqual(len(users), 1)
        # The regenerate forked a sibling: both replies follow the one prompt, the first kept as it was.
        self.assertNotEqual(again.headers["x-response-message-id"], first.headers["x-response-message-id"])
        # A reply is stored just after its stream ends.
        until = time.time() + 30
        while len(replies := [m for m in _rows(self.sidecar, "Message")
                              if m["conversationId"] == conversation and m["role"] == "assistant"]) < 2 and time.time() < until:
            time.sleep(0.05)
        self.assertEqual(sorted(m["text"] for m in replies), ["Blue.", "Green."])
        self.assertEqual({m["previousMessageId"] for m in replies}, {user})


class PreflightTest(unittest.TestCase):
    """Which vendors a turn needs keys for, in-process with a stub store."""

    def setUp(self):
        from hosts.mac import use_mac_bindings

        use_mac_bindings()
        import ports
        from hosts.mac import keys

        self.graphs = {}
        test = self

        class Storage:
            def graph_by_id(self, graph_id):
                return test.graphs.get(graph_id)

            def default_graph(self, account_id):
                return None

            def get_item(self, *_):
                return None

        ports.install("storage", Storage())
        self.names = frozenset()
        self._stored = keys.stored
        keys.stored = lambda partition: self.names

    def tearDown(self):
        from hosts.mac import keys

        keys.stored = self._stored

    def test_needs(self):
        from hosts.mac import chat

        coding = [{"nodeType": "CODING_AGENT", "config": "{}"}]
        self.graphs["code"] = ({}, coding)
        self.graphs["mixed"] = ({}, [{"nodeType": "LLM", "config": json.dumps({"vendor": "CLAUDE", "model": "m"})},
                                     {"nodeType": "LLM", "config": {}}])
        self.assertEqual(chat.needed_vendors("local", {}, {"aiVendor": "OPENAI"}), ["openai"])
        self.assertEqual(chat.needed_vendors("local", {"agentId": "code"}, {"aiVendor": "claude-code"}), [])
        self.assertEqual(chat.needed_vendors("local", {"agentId": "code"}, {"aiVendor": "OPENAI"}), [])
        self.assertEqual(chat.needed_vendors("local", {"agentId": "mixed"}, {"aiVendor": "GEMINI"}), ["google", "anthropic"])
        with self.assertRaises(chat.KeyMissing) as missing:
            chat.preflight("local", {"agentId": "mixed"}, {"aiVendor": "OPENAI"})
        self.assertEqual(missing.exception.vendor, "OpenAI")
        self.names = frozenset({("llm", "openai")})
        with self.assertRaises(chat.KeyMissing) as missing:
            chat.preflight("local", {"agentId": "mixed"}, {"aiVendor": "OPENAI"})
        self.assertEqual(missing.exception.vendor, "Anthropic")
        self.names = frozenset({("llm", "openai"), ("llm", "anthropic")})
        chat.preflight("local", {"agentId": "mixed"}, {"aiVendor": "OPENAI"})

    def test_a_name_a_person_gave_a_chat_during_the_model_call_stays_and_a_deleted_chat_stays_away(self):
        import ports
        from hosts.mac import chat, db
        from hosts.mac.storage import SqliteStorage

        base = short_dir("eng")
        self.addCleanup(cleanup, base)
        db.migrate(f"{base}/engine.sqlite")
        database = db.Database(f"{base}/engine.sqlite")
        self.addCleanup(database.close)
        store = SqliteStorage(database)
        ports.install("storage", store)
        key = {"conversationId": "C1"}
        does = {"nothing": (lambda: None, "Capital of Portugal"),
                "renamed": (lambda: store.update_item("local", "Conversation", key, {"title": "Mine"}), "Mine"),
                "deleted": (lambda: store.delete_item("local", "Conversation", key), None)}

        class Model:
            async def ainvoke(self, _messages):
                work()
                return SimpleNamespace(content="Capital of Portugal")

        credentials = SimpleNamespace(llm=lambda partition, provider: None)
        for what, (work, title) in does.items():
            with self.subTest(what), mock.patch("graph.llm_factory.get_llm", lambda *a, **kw: Model()), \
                    mock.patch.object(ports, "installed", lambda port: {"storage": store, "credentials": credentials}.get(port)):
                store.put_item("local", "Conversation", {**key, "title": "What is the capital?"})
                written = asyncio.run(chat.write_title("local", "C1", "What is the capital?", "What is the capital?", "Lisbon.", "openai", "gpt-test"))
                self.assertEqual((written, (store.get_item("local", "Conversation", key) or {}).get("title")),
                                 ("Capital of Portugal" if what == "nothing" else None, title))

    def test_the_title_model(self):
        from hosts.mac import chat

        self.assertIsNone(chat.title_model("local", "openai", "gpt-test"))
        self.names = frozenset({("llm", "openai")})
        self.assertEqual(chat.title_model("local", "openai", "gpt-test"), ("openai", "gpt-test"))
        self.assertEqual(chat.title_model("local", None, ""), ("openai", "gpt-5.6-sol"))


if __name__ == "__main__":
    unittest.main()
