"""The MEMORY node's recall and search_memories from the unified index."""
import logging
import threading
import time
import unittest
from unittest.mock import patch

from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.core import RagConfig
from encoding_library.core.embed.protocol import EmbeddingError
from graph.entitlements import entitled_tools
from graph.memory_tool import SearchMemoriesTool
from graph.nodes import memory as memory_mod
from graph_tools.base import ToolContext
from tests.unified_index import FailingText, Index, not_ready

ME, THEM = "CU1", "CU2"


def _context() -> ToolContext:
    context = ToolContext(customer_id=ME, store=None)
    context.runtime["memory_enabled"] = True
    return context


def _memory(key, text, kind="EPISODIC", **more) -> dict:
    return {"memoryId": key, "kind": kind, "text": text, "updatedAt": "2026-01-01T00:00:00Z", **more}


class MemoriesTest(unittest.IsolatedAsyncioTestCase):
    MEMORIES = [_memory("MEM#1", "is allergic to peanuts"), _memory("MEM#2", "has a dog called Biscuit"),
                _memory("MEM#3", "lives in Porto"), _memory("MEM#core", "is a nurse", "CORE"),
                _memory("MEM#other", "keeps bees", placements={"PRJ-2": "EPISODIC"})]
    COSINES = {"MEM#1": 0.9, "MEM#2": 0.45, "MEM#3": 0.55, "MEM#core": 0.95, "MEM#other": 0.99}

    def setUp(self):
        memory_mod._memory_cache.clear()
        self.index = Index()
        for item in self.MEMORIES:
            self.index.add(ME, "memory", item["memoryId"], item["text"], cosine=self.COSINES[item["memoryId"]])
        self.index.add(ME, "memory", "MEM#gone", "was forgotten", cosine=0.99)
        self.index.add(THEM, "memory", "MEM#9", "is allergic to cats", cosine=1.0)
        self.index.key_for(ME)
        self.used = []
        for patched in (patch.object(memory_mod, "_get_cached_memories", lambda customer: self.MEMORIES if customer == ME else []),
                        patch.object(memory_mod, "record_usage", lambda context, customer, used, source: self.used.extend(used))):
            patched.start()
            self.addCleanup(patched.stop)

    async def recall(self, query="what may I eat", **config):
        self.index.installed(self)
        state = {"customer_id": ME, "memory_enabled": True, "original_query": query, "node_configs": {"MEMORY": config}}
        return (await memory_mod.memory()(state)).get("recalled_memories_block", "")

    async def tool(self, query="allergic", **args):
        self.index.installed(self)
        return (await SearchMemoriesTool().run({"query": query, **args}, _context())).content

    async def test_recall_brings_what_applies_here_above_its_floor(self):
        block = await self.recall()
        self.assertLess(block.index("peanuts"), block.index("Porto"))
        for absent in ("Biscuit", "nurse", "bees", "forgotten", "cats"):
            self.assertNotIn(absent, block)

    async def test_the_nodes_own_floor_goes_before_the_deployments(self):
        self.index.rag.config = RagConfig(floors={"recall": 0.8})
        self.assertNotIn("Porto", await self.recall())
        self.assertIn("Biscuit", await self.recall(recall_min_score=0.4))

    async def test_a_memory_its_words_alone_find_ranks_as_one_at_the_floor(self):
        block = await self.recall("a dog called what", recall_recency_weight=0)
        self.assertLess(block.index("Porto"), block.index("Biscuit"))
        self.assertNotIn("Biscuit", await self.recall("dog food or cat food"))

    async def test_recall_and_the_tools_serve_an_account_without_a_key_or_a_vector_db(self):
        self.index.targets.clear()
        nothing = {"is_vector_db_storing_enabled": False, "is_embedding_creation_enabled": False}
        self.index.installed(self)
        result = await memory_mod.memory()({"customer_id": ME, "memory_enabled": True, "original_query": "a dog called what",
                                            "node_configs": {}, "entitlements": nothing})
        self.assertIn("Biscuit", result["memories_block"])
        self.assertEqual(entitled_tools(["search_knowledge_base", "search_memories", "web_search"], nothing),
                         ["search_knowledge_base", "search_memories"])

    async def test_the_scores_are_observed_as_before(self):
        seen = []
        with patch.object(memory_mod, "observe", lambda name, value: seen.append((name, round(value, 2)))):
            await self.recall()
        self.assertEqual(sorted(seen), [("memory_recall_score", 0.55), ("memory_recall_score", 0.9)])

    async def test_a_recall_that_fails_leaves_the_core_memories(self):
        self.index = Index(text=FailingText())
        self.index.installed(self)
        with self.assertLogs(memory_mod.logger, logging.WARNING) as logs:
            result = await memory_mod.memory()({"customer_id": ME, "memory_enabled": True, "original_query": "a quiet wish",
                                                "node_configs": {}})
        self.assertIn("nurse", result["core_memories_block"])
        self.assertNotIn("quiet", "".join(logs.output))

    async def test_the_tool_finds_every_kind_that_applies_here(self):
        content = await self.tool()
        for found in ("[1] is allergic to peanuts", "nurse", "Porto", "Biscuit", "similarity 0.90", "best match first"):
            self.assertIn(found, content)
        for absent in ("bees", "forgotten", "cats"):
            self.assertNotIn(absent, content)
        self.assertEqual({how for _, how in self.used}, {"search"})

    async def test_the_tool_says_when_only_words_matched(self):
        self.index.targets.clear()
        self.assertIn("is allergic to peanuts (EPISODIC; updated 2026-01-01; matches the words)", await self.tool())

    async def test_a_search_that_fails_is_no_empty_answer(self):
        self.index = Index(text=FailingText())
        with self.assertLogs("graph.memory_tool", logging.ERROR):
            self.assertIn("Memory search failed", await self.tool())

    async def test_out_of_time_the_tool_says_so_and_recall_leaves_the_core_memories(self):
        release = threading.Event()
        self.addCleanup(release.set)
        with patch.object(self.index.text, "search", lambda *_, **__: release.wait(5)), \
                patch("graph.memory_tool._SEARCH_SECONDS", 0.1), patch.object(memory_mod, "_RECALL_SECONDS", 0.1):
            self.assertIn("Memory search failed", await self.tool())
            self.index.installed(self)
            result = await memory_mod.memory()({"customer_id": ME, "memory_enabled": True, "original_query": "peanuts",
                                                "node_configs": {}})
        self.assertIn("nurse", result["core_memories_block"])
        self.assertEqual(result["recalled_memories_block"], "")

    async def test_a_vendor_that_hangs_costs_a_turn_only_what_is_found_by_meaning(self):
        class Hangs:
            asked = []

            def request(self, *_, timeout, **__):
                self.asked.append(timeout)
                time.sleep(timeout)
                raise EmbeddingError("unavailable", "ReadTimeout", retriable=True)

        self.index.rag.vendors["voyage"] = VoyageVendor(Hangs())
        with patch.object(memory_mod, "_RECALL_SECONDS", 3.3):
            started = time.monotonic()
            block = await self.recall("a dog called what")
            took = time.monotonic() - started
        self.assertIn("Biscuit", block)
        self.assertEqual(1, len(Hangs.asked))
        self.assertLess(took, 2.3)

    async def test_without_its_database_a_turn_goes_on_at_once_and_the_tool_says_so(self):
        started = time.monotonic()
        not_ready(self)
        with self.assertLogs(memory_mod.logger, logging.WARNING) as logs:
            result = await memory_mod.memory()({"customer_id": ME, "memory_enabled": True, "original_query": "a quiet wish",
                                                "node_configs": {}})
        self.assertIn("nurse", result["core_memories_block"])
        self.assertEqual(result["recalled_memories_block"], "")
        self.assertIn("(not_ready)", logs.output[0])
        self.assertNotIn("Traceback", logs.output[0])
        answer = await SearchMemoriesTool().run({"query": "allergic"}, _context())
        self.assertIn("isn't available right now", answer.content)
        self.assertLess(time.monotonic() - started, 1)


if __name__ == "__main__":
    unittest.main()
