"""An account whose items were all saved before the unified index took any text: they have a vector and a record, and
no words in the index. They are found by their meaning under every use, beside what was saved since."""
import unittest
from unittest.mock import patch

from graph.knowledge_tool import SearchKnowledgeBaseTool
from graph.memory_tool import SearchMemoriesTool
from graph.nodes import memory as memory_mod
from graph.nodes import retrieval
from graph_tools.base import ToolContext
from ports.cloud import rag as unified_index
from routes.search import SearchRequest, search
from tests.service_auth_support import signed_call
from tests.unified_index import Index

ME, THEM = "CU1", "CU2"
QUESTION = "how do I get around town"
FALLS_BACK = AssertionError("today's search was asked")
KEYS = {"conversation": "C-old", "memory": "MEM#old", "instruction": "INS-old", "part": "PRT-old"}


class OlderItemsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        memory_mod._memory_cache.clear()
        memory_mod._collection_cache.clear()
        self.index = Index()
        for customer, mine in ((ME, ""), (THEM, "-theirs")):
            for kind, key in KEYS.items():
                chat = kind == "conversation"
                self.index.add(customer, kind, f"MSG-old{mine}" if chat else key + mine, "takes the tram", cosine=0.8,
                               parent=key + mine if chat else None, title=f"Older {kind}{mine}")
        self.index.text = self.index.rag.text = type(self.index.text)()
        self.index.key_for(ME)
        self.index.installed(self, answers=",".join(unified_index.USES))
        memories = [{"memoryId": key, "kind": "EPISODIC", "text": text, "updatedAt": "2026-01-01T00:00:00Z"}
                    for key, text in (("MEM#old", "takes the tram"), ("MEM#new", "bought a bicycle"))]
        for patched in (patch.object(memory_mod, "_get_cached_memories", lambda customer: memories if customer == ME else []),
                        patch.object(memory_mod, "record_usage", lambda *_, **__: None),
                        patch.object(memory_mod, "_milvus_client", side_effect=FALLS_BACK),
                        patch.object(retrieval, "get_milvus_client", side_effect=FALLS_BACK)):
            patched.start()
            self.addCleanup(patched.stop)

    def context(self, customer=ME) -> ToolContext:
        context = ToolContext(customer_id=customer, store=None)
        context.runtime["memory_enabled"] = True
        return context

    async def found(self, query=QUESTION, customer=ME) -> dict:
        answer = await signed_call(search, SearchRequest(customer_id=customer, query=query, top_n=20))
        return {result["key"]: result["match"] for result in answer["results"]}

    async def chats(self, customer=ME) -> list:
        return [source.title for source in (await SearchKnowledgeBaseTool().run({"query": QUESTION}, self.context(customer))).sources]

    async def recall(self, customer=ME) -> str:
        state = {"customer_id": customer, "memory_enabled": True, "original_query": QUESTION, "node_configs": {"MEMORY": {}}}
        return (await memory_mod.memory()(state)).get("recalled_memories_block", "")

    async def test_every_use_finds_them_by_their_meaning_in_an_empty_index(self):
        self.assertEqual(await self.found(), {key: "semantic" for key in KEYS.values()})
        self.assertEqual(await self.chats(), ["Older conversation"])
        self.assertIn("takes the tram", (await SearchMemoriesTool().run({"query": QUESTION}, self.context())).content)
        self.assertIn("takes the tram", await self.recall())

    async def test_they_stand_beside_what_was_saved_since(self):
        self.index.add(ME, "conversation", "MSG-new", "the bus around town", cosine=0.9, parent="C-new", title="Newer")
        self.index.add(ME, "memory", "MEM#new", "bought a bicycle", cosine=0.9)
        self.assertEqual(set(await self.found()), {*KEYS.values(), "C-new", "MEM#new"})
        self.assertEqual(await self.chats(), ["Newer", "Older conversation"])
        recalled = await self.recall()
        self.assertIn("takes the tram", recalled)
        self.assertIn("bought a bicycle", recalled)

    async def test_without_a_key_only_what_was_saved_since_is_found(self):
        self.index.targets.clear()
        self.index.add(ME, "memory", "MEM#new", "the tram pass")
        self.assertEqual(await self.found("tram"), {"MEM#new": "keyword"})

    async def test_another_customer_gets_nothing_of_them(self):
        self.index.key_for("CU3")
        self.assertEqual(await self.found(customer="CU3"), {})
        self.assertEqual(await self.chats("CU3"), [])
        self.assertEqual(await self.recall("CU3"), "")


if __name__ == "__main__":
    unittest.main()
