"""The memory routes in-process (UA-619): the list and a reply's learned facts
carry MEMORY_NEEDS_KEY while this Mac has no vendor key, and nothing once it has."""
import json
import time

from hosts.mac import keys, memory
from hosts.mac.tests.test_items_routes import ItemRoutes


class MemoryRoutesTest(ItemRoutes):
    def setUp(self):
        super().setUp()
        memory.install(self.store)
        self.addCleanup(memory.reset)
        self.addCleanup(keys._forget, "local")

    def with_key(self, *names):
        with keys._cache_lock:
            keys._cache["local"] = (time.monotonic(), frozenset(names))

    def reply(self, facts):
        self.store.put_item("local", "Conversation", {"conversationId": "C1"})
        self.store.put_item("local", "Message", {"messageId": "R1", "conversationId": "C1", "role": "assistant",
                                                  **({"learnedFactsJson": json.dumps(facts)} if facts is not None else {})})

    def test_without_a_key_the_list_and_the_learned_facts_say_memory_needs_one(self):
        self.with_key()
        self.reply([])
        self.assertEqual(self.call("GET", "/memories").json(), {"memories": [], "notice": {"code": "MEMORY_NEEDS_KEY"}})
        facts = self.call("GET", "/conversation/learned-facts?conversationId=C1&messageId=R1").json()
        self.assertEqual(facts, {"status": "done", "facts": [], "notice": {"code": "MEMORY_NEEDS_KEY"}})

    def test_a_pending_reply_says_nothing_yet(self):
        self.with_key()
        self.reply(None)
        facts = self.call("GET", "/conversation/learned-facts?conversationId=C1&messageId=R1").json()
        self.assertEqual(facts, {"status": "pending"})

    def test_with_a_key_there_is_no_notice(self):
        self.with_key(("llm", "openai"))
        self.reply([])
        made = self.call("POST", "/memories", json={"text": "Lives in Porto.", "kind": "CORE"}).json()["memory"]
        listed = self.call("GET", "/memories").json()
        self.assertEqual([m["memoryId"] for m in listed["memories"]], [made["memoryId"]])
        self.assertNotIn("notice", listed)
        facts = self.call("GET", "/conversation/learned-facts?conversationId=C1&messageId=R1").json()
        self.assertEqual(facts, {"status": "done", "facts": []})
