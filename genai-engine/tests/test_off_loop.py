"""
Nothing a reply waits for stops the event loop, which writes everybody's replies (UA-913).

  * no `async def` of the engine makes a blocking call itself (blocking_calls reads the source)
  * the memory step, the memory and knowledge tools, the search bar, the Mac's vectors, the grouping of texts, the
    scratch files, a tool host's address and a step's key: while each waits, the loop goes on
  * a search ends in time: the reply goes on without it, it is counted, and its thread stops before the next step;
    the search bar's is an error, never an empty answer
  * one customer's slow calls, and the slow names they chose, leave threads to the others
"""
import asyncio
import contextlib
import math
import pathlib
import threading
import time
import unittest
from collections import OrderedDict
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException

from graph import off_loop, vector_db_endpoints
from graph.fs_tools import FsListTool, FsReadTool, FsWriteTool
from graph.knowledge_tool import SearchKnowledgeBaseTool
from graph.memory_tool import SearchMemoriesTool
from graph.nodes import llm_node, memory as memory_mod, retrieval
from graph.similarity_tool import SimilarityTool
from graph_tools.base import ToolContext
from graph_tools.providers import mcp_tool, safe_client
from ports.cloud import lazy
from routes import search as search_route, vectors as vectors_route
from tests.blocking_calls import Program
from tests.service_auth_support import signed_call

# record_usage writes in a thread whenever a loop runs.
WRITES_IN_A_THREAD = {
    "engine/graph/memory_tool.py::run::self._answer",
    "engine/graph/nodes/memory.py::node::record_usage",
}


class SourceTests(unittest.TestCase):
    maxDiff = None

    def test_no_async_function_makes_a_new_blocking_call(self):
        found = Program().on_the_loop()
        new = {place: end for place, end in found.items() if place not in WRITES_IN_A_THREAD}
        self.assertEqual(new, {}, "these stop every reply while they wait: asyncio.to_thread for our own tables, "
                                  "graph.off_loop.search for a vector DB or an embedding vendor")
        self.assertEqual(WRITES_IN_A_THREAD - set(found), set(), "no longer there: take them off the list")

    def _found(self, **sources):
        return set(Program({name: (pathlib.Path(name + ".py"), text) for name, text in sources.items()}).on_the_loop())

    def test_the_check_follows_a_call_to_its_end(self):
        store = "def row(key):\n    return table().get_item(Key=key)\n\ndef name(key):\n    return row(key)['name']\n"
        cases = {
            "itself": ("import time\nasync def go():\n    time.sleep(1)\n", "time.sleep"),
            "an import": ("from store import name\nasync def go():\n    return name('k')\n", "name"),
            "an import in the function": ("async def go():\n    from store import name\n    return name('k')\n", "name"),
            "a module": ("import store\nasync def go():\n    return store.name('k')\n", "store.name"),
            "a method": ("from store import name\nclass A:\n    def b(self):\n        return name('k')\n"
                         "    async def go(self):\n        return self.b()\n", "self.b"),
            "an object": ("from store import name\nclass A:\n    def b(self):\n        return name('k')\n"
                          "async def go():\n    return A().b()\n", "A().b"),
            "a port": ("import ports\nasync def go():\n    if (local := ports.installed('search')) is not None:\n"
                       "        return local.memories('q')\n", "local.memories"),
        }
        for case, (source, call) in cases.items():
            with self.subTest(case):
                self.assertEqual(self._found(store=store, used=source), {f"used.py::go::{call}"})

    def test_the_check_knows_the_calls_that_wait(self):
        for call in ("httpx.get(url)", "httpx.post(url)", "chain.invoke(url)", "future.result()", "s3().get_paginator(url)",
                     "client.insert(url)", "client.upsert(url)", "client.delete(url)", "context.store.put(url)",
                     "context.store.get(url)", "context.store.list(url)"):
            with self.subTest(call):
                self.assertEqual(self._found(used=f"import httpx\nasync def go(url):\n    return {call}\n"),
                                 {f"used.py::go::{call.rsplit('(', 1)[0]}"})
        self.assertEqual(self._found(used="async def go(task, seen, key):\n    seen.get(key)\n    return task.result()\n"), set())

    def test_the_check_lets_a_thread_and_an_awaited_call_pass(self):
        self.assertEqual(self._found(
            store="def row(key):\n    return table().get_item(Key=key)\n",
            used="import asyncio\nfrom store import row\nasync def go(table):\n"
                 "    await asyncio.to_thread(row, 'k')\n    await asyncio.to_thread(lambda: row('k'))\n"
                 "    return await table.get_item(Key='k')\n"), set())


class _Slow:
    """A stand-in that comes back only when the loop has answered it, so one called on the loop never does."""

    def __init__(self, result=None):
        self.result = result
        self._entered, self._answered = threading.Event(), threading.Event()
        self.loop_went_on = []

    def __call__(self, *args, **kwargs):
        self._entered.set()
        self.loop_went_on.append(self._answered.wait(2))
        return self.result

    async def answer(self):
        while not self._entered.is_set():
            await asyncio.sleep(0.005)
        self._answered.set()


def _memory(key="MEM#a", kind="EPISODIC", text="Worked at a bakery."):
    return {"memoryId": key, "kind": kind, "text": text, "updatedAt": "2026-10-01T12:00:00Z"}


_COLLECTIONS = {("voyage", "voyage-4"): ["memory_voyage_4"]}
_HITS = [[{"id": "1", "distance": 0.9, "entity": {"memory_key": "MEM#a"}}]]


def _state():
    return {"customer_id": "cust-1", "memory_enabled": True, "original_query": "my first job", "node_configs": {},
            "entitlements": None}


def _context(**runtime):
    context = ToolContext(customer_id="cust-1", store=None)
    context.runtime.update(runtime)
    return context


class _Case(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        memory_mod._memory_cache.clear()
        memory_mod._collection_cache.clear()

    def with_(self, target, name, value):
        patcher = patch.object(target, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)
        return value

    def memories(self, search=None, embed=None, load=None):
        self.with_(memory_mod, "_load_memories", load or MagicMock(return_value=[
            _memory(), _memory("MEM#core", "CORE", "Lives in Oslo.")]))
        self.with_(memory_mod, "_milvus_client", MagicMock(return_value=MagicMock(
            search=search or MagicMock(return_value=_HITS))))
        self.with_(memory_mod, "_memory_collections", MagicMock(return_value=_COLLECTIONS))
        self.with_(memory_mod, "_embed_query", embed or MagicMock(return_value=[0.1]))
        self.with_(memory_mod, "record_usage", MagicMock())

    async def goes_on(self, slow, work):
        """The result of `work`, which must not hold the loop while `slow` waits."""
        answering = asyncio.create_task(slow.answer())
        result = await work
        await asyncio.wait_for(answering, 5)
        self.assertTrue(slow.loop_went_on and all(slow.loop_went_on), "the loop stood still while it waited")
        return result


@contextlib.contextmanager
def _collections(**waits):
    """One collection of conversations behind POST /search, whose steps are `waits`."""
    row = {"conversation_key": "C1", "note_value": "Closed on Mondays."}
    client = MagicMock()
    steps = {"get_milvus_client": client, "create_embeddings": [{"vector": [0.1]}], "customer_embedding_model": None,
             "list_collections": ["conversation_voyage_4"], "describe_collection": {"description": None},
             "query": [], "search": [[{"id": "1", "distance": 0.9, "entity": row}]]}
    calls = {name: waits.get(name) or MagicMock(return_value=result) for name, result in steps.items()}
    if isinstance(calls["get_milvus_client"], _Slow):
        calls["get_milvus_client"].result = client
    for name in ("list_collections", "describe_collection", "query", "search"):
        setattr(client, name, calls[name])
    with patch.multiple(search_route, **{name: calls[name] for name in
                                         ("get_milvus_client", "create_embeddings", "customer_embedding_model")}):
        yield calls


def _ask(customer_id="cust-1"):
    return signed_call(search_route.search, search_route.SearchRequest(customer_id=customer_id, query="hours"))


class TheLoopGoesOnTests(_Case):
    async def test_the_search_bar(self):
        for where, result in {"get_milvus_client": None, "list_collections": ["conversation_voyage_4"],
                              "describe_collection": {"description": None}, "query": [], "customer_embedding_model": None,
                              "create_embeddings": [{"vector": [0.1]}],
                              "search": [[{"id": "1", "distance": 0.9, "entity": {"conversation_key": "C1"}}]]}.items():
            with self.subTest(where):
                slow = _Slow(result)
                with _collections(**{where: slow}):
                    found = await self.goes_on(slow, _ask())
                self.assertEqual([hit["key"] for hit in found["results"]], ["C1"])

    _MEMORY_WAITS = {"load": [_memory()], "embed": [0.1], "search": _HITS}

    async def test_the_memory_step(self):
        for where, result in self._MEMORY_WAITS.items():
            with self.subTest(where):
                memory_mod._memory_cache.clear()
                slow = _Slow(result)
                self.memories(**{where: slow})
                out = await self.goes_on(slow, memory_mod.memory()(_state()))
                self.assertIn("Worked at a bakery.", out["recalled_memories_block"])

    async def test_the_memory_tool(self):
        for where, result in self._MEMORY_WAITS.items():
            with self.subTest(where):
                memory_mod._memory_cache.clear()
                slow = _Slow(result)
                self.memories(**{where: slow})
                out = await self.goes_on(slow, SearchMemoriesTool().run({"query": "job"}, _context(memory_enabled=True)))
                self.assertIn("Worked at a bakery.", out.content)

    async def test_the_knowledge_tool(self):
        hit = {"id": "1", "distance": 0.9, "entity": {"note_value": "Closed on Mondays.", "conversation_key": "c"}}
        client = MagicMock()
        results = {"get_milvus_client": client, "create_embeddings": [{"vector": [0.1]}], "search": [[hit]],
                   "visible_results": [{**hit, "source_collection": "conversation_m"}]}
        self.with_(retrieval, "_discover_collections", MagicMock(return_value={("v", "m"): ["conversation_m"]}))
        self.with_(retrieval, "customer_embedding_model", MagicMock())
        for where in results:
            with self.subTest(where):
                waits = {name: _Slow(result) if name == where else MagicMock(return_value=result)
                         for name, result in results.items()}
                client.search = waits["search"]
                for name in ("get_milvus_client", "create_embeddings", "visible_results"):
                    self.with_(retrieval, name, waits[name])
                out = await self.goes_on(waits[where], SearchKnowledgeBaseTool().run({"query": "hours"}, _context()))
                self.assertIn("1 match", out.content)

    async def test_the_conversations_a_chat_was_forked_from(self):
        slow = _Slow(["c"])
        with patch("graph.visibility.conversation_lineage", slow), \
                patch.object(retrieval, "_search_collections", MagicMock(return_value=[])):
            await self.goes_on(slow, SearchKnowledgeBaseTool().run(
                {"query": "hours", "scope": "this_conversation"}, _context(context_window={"conversation_id": "c"})))

    async def test_the_address_of_a_tools_host(self):
        server = MagicMock(credential_ref=None, header_templates={}, url="https://tool.example.com/mcp", timeout=5)
        server._call = MagicMock(side_effect=ConnectionError)
        for name, work in (
            ("a request", lambda: safe_client.request("GET", "https://tool.example.com/x", customer_id="cust-1")),
            ("an MCP call", lambda: mcp_tool.McpTool.call(server, {}, None)),
        ):
            with self.subTest(name):
                slow = _Slow([(2, 1, 6, "", ("93.184.216.34", 443))])

                async def until_it_connects():
                    try:
                        await work()
                    except ConnectionError:
                        pass

                with patch.object(safe_client.socket, "getaddrinfo", slow), \
                        patch.object(safe_client, "pinned_transport", MagicMock(side_effect=ConnectionError)):
                    await self.goes_on(slow, until_it_connects())

    async def test_the_macs_vectors(self):
        rows = [{"id": "message:M1#0", "itemId": "M1", "chunk": 0, "dataType": "conversation", "text": "t", "vector": [0.1]}]
        for name, route, result in (("upsert", vectors_route.upsert, 1), ("delete", vectors_route.delete, 1)):
            with self.subTest(name):
                slow = _Slow(result)
                with patch.object(vectors_route._vectors, name, slow), \
                        patch.object(vectors_route, "_customer", return_value="cust-1"), \
                        patch.object(vectors_route, "_body", AsyncMock(return_value={
                            "model": "voyage/voyage-4", "rows": rows, "itemIds": ["M1"]})), \
                        patch.object(asyncio, "to_thread", side_effect=AssertionError("the pool everybody shares")):
                    answer = await self.goes_on(slow, route(MagicMock()))
                self.assertIn(1, answer.values())

    async def test_the_grouping_of_texts(self):
        vectors, seen = [{"vector": [1.0, 0.0]}], []
        for where in ("the client", "the embedding"):
            slow = _Slow(vectors)

            def step(name):
                def call(*args, **kwargs):
                    seen.append(off_loop.check())
                    return slow() if name == where else vectors
                return call

            with self.subTest(where), \
                    patch("graph.similarity_tool.embedding_model_of", return_value=("voyage", "voyage-4")), \
                    patch.object(retrieval, "customer_embedding_model", step("the client")), \
                    patch("encoding_library.utils.embedding_utils.create_embeddings", step("the embedding")):
                out = await self.goes_on(slow, SimilarityTool().run({"texts": [{"id": "a", "text": "t"}]}, _context()))
                self.assertIn('"clusters"', out.content)
        self.assertEqual(len(seen), 4)
        self.assertNotIn(None, seen, "outside the threads and the time of a search")

    async def test_the_scratch_files(self):
        for name, result, tool in (("put", None, FsWriteTool()), ("get", b"text", FsReadTool()), ("list", [], FsListTool())):
            with self.subTest(name):
                slow = _Slow(result)
                context = _context()
                context.store = MagicMock(**{name: slow})
                with patch("graph.fs_tools._prefix", return_value="scratch/c/"):
                    out = await self.goes_on(slow, tool.run({"path": "a.md", "content": "text"}, context))
                self.assertNotIn("Error", out.content)

    async def test_a_steps_key(self):
        slow = _Slow({"openai_api_key": "k"})

        async def step():
            with self.assertRaises(LookupError):
                await llm_node._llm_invoke_step("openai", "cust-1", "m", 10, [], False, [], None, None, [])

        with patch.object(llm_node, "resolve_credentials", slow), \
                patch.object(llm_node, "_build_llm_and_structured", MagicMock(side_effect=LookupError)):
            await self.goes_on(slow, step())


class InTimeTests(_Case):
    def setUp(self):
        super().setUp()
        self.release = threading.Event()
        self.addCleanup(self.release.set)

    def never(self, *args, **kwargs):
        self.release.wait(5)

    async def test_a_slow_recall_is_left_out_of_the_reply_and_counted(self):
        self.memories(search=self.never)
        self.with_(memory_mod, "_RECALL_SECONDS", 0.05)
        with patch.object(memory_mod, "count") as count:
            out = await memory_mod.memory()(_state())
        self.assertIn("Lives in Oslo.", out["memories_block"])
        self.assertEqual(out["recalled_memories_block"], "")
        count.assert_called_once_with("memory_recall_failure_total", source="node")

    async def test_slow_memories_are_left_out_of_the_reply_and_counted(self):
        self.memories(load=self.never)
        self.with_(memory_mod, "_LOAD_SECONDS", 0.05)
        with patch.object(memory_mod, "count") as count:
            self.assertEqual(await memory_mod.memory()(_state()), {})
        count.assert_called_once_with("memory_load_failure_total")

    async def test_a_slow_memory_search_tells_the_model_and_is_counted(self):
        self.memories(search=self.never)
        with patch("graph.memory_tool._SEARCH_SECONDS", 0.05), patch("graph.memory_tool.count") as count:
            out = await SearchMemoriesTool().run({"query": "job"}, _context(memory_enabled=True))
        self.assertIn("Memory search failed", out.content)
        count.assert_called_once_with("memory_recall_failure_total", source="tool")

    async def test_a_slow_knowledge_search_tells_the_model(self):
        with patch.object(retrieval, "_SEARCH_SECONDS", 0.05), patch.object(retrieval, "get_milvus_client", self.never):
            out = await SearchKnowledgeBaseTool().run({"query": "hours"}, _context())
        self.assertIn("Knowledge base search failed", out.content)

    async def test_a_slow_search_of_the_search_bar_is_an_error(self):
        for where in ("get_milvus_client", "list_collections", "describe_collection", "query", "create_embeddings", "search"):
            with self.subTest(where), _collections(**{where: self.never}), \
                    patch.object(search_route, "_SEARCH_SECONDS", 0.05), self.assertRaises(HTTPException) as refused:
                await _ask()
            self.assertEqual(refused.exception.status_code, 504)

    async def test_an_embedding_vendor_has_what_the_search_has_left_and_a_save_no_limit(self):
        from encoding_library.core.net.time_limit import seconds_left
        from encoding_library.utils.model_registry import build_collection_description

        self.with_(retrieval, "get_embedding_model_for_customer", MagicMock())
        given = []

        def create(*_, **__):
            given.append(seconds_left())
            return [{"vector": [0.1]}]

        real, embed_query = retrieval.customer_embedding_model, memory_mod._embed_query
        self.memories(embed=embed_query)
        with patch("encoding_library.utils.embedding_utils.create_embeddings", create), \
                patch.object(retrieval, "create_embeddings", create), \
                patch.object(retrieval, "get_milvus_client", MagicMock()), \
                patch.object(retrieval, "_discover_collections", MagicMock(return_value={("voyage", "voyage-4"): ["notes_voyage_4"]})), \
                patch("graph.similarity_tool.embedding_model_of", MagicMock(return_value=("voyage", "voyage-4"))), \
                _collections(customer_embedding_model=real, create_embeddings=create, describe_collection=MagicMock(return_value={
                    "description": build_collection_description("voyage", "voyage-4", 1)})):
            for work, seconds in (
                    (_ask, search_route._SEARCH_SECONDS),
                    (lambda: memory_mod.memory()(_state()), memory_mod._RECALL_SECONDS),
                    (lambda: SearchMemoriesTool().run({"query": "job"}, _context(memory_enabled=True)), 20.0),
                    (lambda: SearchKnowledgeBaseTool().run({"query": "hours"}, _context()), retrieval._SEARCH_SECONDS),
                    (lambda: SimilarityTool().run({"texts": [{"id": "a", "text": "one"}]}, _context()), 120.0)):
                given.clear()
                await work()
                self.assertEqual(len(given), 1)
                self.assertTrue(seconds - 2 < given[0] < seconds, given)
            given.clear()
            retrieval.create_embeddings(["a"], real("cust-1", "voyage", "voyage-4"))
            self.assertEqual(given, [math.inf])

    async def test_a_leg_of_the_search_bar_that_runs_out_of_time_is_no_failed_leg(self):
        for where in ("query", "search"):
            def refused_late(*args, **kwargs):
                self.release.wait(5)
                raise RuntimeError("the vector DB gave up")

            self.release.clear()
            with self.subTest(where), _collections(**{where: refused_late}), \
                    patch.object(search_route, "_SEARCH_SECONDS", 0.1), patch.object(search_route, "count") as count, \
                    self.assertNoLogs(search_route.logger, "ERROR"):
                with self.assertRaises(HTTPException) as refused:
                    await _ask()
                self.release.set()
                while off_loop._running:
                    await asyncio.sleep(0.005)
                self.assertEqual(refused.exception.status_code, 504)
                count.assert_not_called()

    async def test_the_search_bar_makes_no_further_call_out_of_time(self):
        for where in ("describe_collection", "query"):
            waited = MagicMock(side_effect=lambda *_, **__: self.release.wait(5))
            with self.subTest(where), _collections(**{where: waited}) as calls:
                self.release.clear()
                with patch.object(search_route, "_SEARCH_SECONDS", 0.2), self.assertRaises(HTTPException):
                    await _ask()
                self.release.set()
                while off_loop._running:
                    await asyncio.sleep(0.005)
                waited.assert_called_once()
                calls["create_embeddings"].assert_not_called()
                calls["search"].assert_not_called()

    async def test_a_host_whose_name_is_not_found_in_time_is_refused(self):
        with patch.object(safe_client.socket, "getaddrinfo", self.never), \
                patch.object(safe_client, "_LOOKUP_SECONDS", 0.05), \
                patch.object(safe_client, "pinned_transport") as transport, \
                self.assertRaises(safe_client.UnsafeRequestError):
            await safe_client.request("GET", "https://slow.example.com/x", customer_id="cust-1")
        transport.assert_not_called()

    async def _over(self, seconds):
        """A search that waits in its first call, its client, and what says that its thread ended."""
        entered, ended = threading.Event(), threading.Event()
        client = MagicMock(describe=lambda **_: (entered.set(), self.never()))

        def work():
            try:
                off_loop.limited(client).describe()
                off_loop.limited(client).search()
            finally:
                ended.set()

        task = asyncio.create_task(off_loop.search("cust-1", seconds, work))
        self.assertTrue(await asyncio.to_thread(entered.wait, 5))
        return task, client, ended

    async def test_a_search_out_of_time_makes_no_further_call(self):
        task, client, ended = await self._over(0.2)
        with self.assertRaises(off_loop.SearchOutOfTime):
            await task
        self.release.set()
        self.assertTrue(await asyncio.to_thread(ended.wait, 5))
        client.search.assert_not_called()

    async def test_a_cancelled_reply_ends_after_its_search_which_makes_no_further_call(self):
        task, client, ended = await self._over(30)
        with patch.object(off_loop, "_CANCEL_WAIT_SEC", 5):
            task.cancel()
            asyncio.get_running_loop().call_later(0.05, self.release.set)
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(ended.is_set())
        client.search.assert_not_called()

    async def test_a_cancelled_reply_does_not_wait_for_a_vendor_that_never_answers(self):
        task, _, ended = await self._over(30)
        with patch.object(off_loop, "_CANCEL_WAIT_SEC", 0.05):
            task.cancel()
            done, _ = await asyncio.wait({task}, timeout=2)
        self.assertEqual(done, {task})
        self.assertFalse(ended.is_set())

    async def test_each_call_to_the_vector_db_has_the_time_that_is_left(self):
        client = MagicMock()

        def work():
            off_loop.limited(client).search(data=[1])
            time.sleep(0.05)
            off_loop.limited(client).search(data=[1])

        await off_loop.search("cust-1", 10, work)
        first, second = (call.kwargs["timeout"] for call in client.search.call_args_list)
        self.assertLessEqual(first, 10)
        self.assertLess(second, first - 0.04)

    async def _library(self, seconds, client_class, platform=False):
        """A search out of time, up to its thread's end, on a client that the library made and repeats."""
        from encoding_library.utils import vector_db

        for name in ("_own_client", "_cached_milvus_client", "retry_call"):
            self.addCleanup(setattr, vector_db, name, getattr(vector_db, name))
        vector_db_endpoints.install()

        def work():
            if platform:
                cluster = SimpleNamespace(cluster_id="c1", endpoint="https://ours.example.com", token="t")
                client = vector_db._platform_client("cust-1", cluster, False)
            else:
                client = vector_db._own_client("cust-1", "https://db.example.com", "t", False)
            client.search(collection_name="memory_voyage_4", data=[1], filter=vector_db.customer_filter("cust-1"))

        with patch.object(vector_db_endpoints, "check_endpoint"), patch("pymilvus.MilvusClient", client_class), \
                patch.object(vector_db, "_milvus_cache", OrderedDict()), patch.object(vector_db, "_record_cluster_op"):
            with self.assertRaises(off_loop.SearchOutOfTime):
                await off_loop.search("cust-1", seconds, work)
            while off_loop._running:
                await asyncio.sleep(0.005)

    async def test_the_library_repeats_no_call_after_the_searchs_time(self):
        def until_its_timeout(timeout=None, **_):
            time.sleep(min(timeout, 3))
            raise ConnectionError("no answer")

        never_answers = MagicMock(side_effect=until_its_timeout)
        for where, client_class in {"the search": MagicMock(return_value=MagicMock(search=never_answers)),
                                    "the connection": never_answers}.items():
            for platform in (False, True):
                with self.subTest(where, platform=platform):
                    never_answers.reset_mock()
                    await self._library(0.3, client_class, platform)
                    never_answers.assert_called_once()
                    self.assertLessEqual(never_answers.call_args.kwargs["timeout"], 0.3)

    async def test_a_repeated_call_has_the_time_that_is_left(self):
        refused = MagicMock(side_effect=ConnectionError("refused"))
        await self._library(0.7, MagicMock(return_value=MagicMock(search=refused)))
        first, second = (call.kwargs["timeout"] for call in refused.call_args_list)
        self.assertLess(second, first - 0.2)

    async def test_a_collections_model_that_was_not_read_in_time_is_not_kept(self):
        import encoding_library.utils.vector_db  # noqa: F401  (its first import takes longer than the search may)

        describe = MagicMock(side_effect=self.never)
        client = MagicMock(list_collections=lambda **_: ["memory_voyage_4", "conversation_voyage_4"], describe_collection=describe)
        for discover in (lambda: memory_mod._memory_collections(off_loop.limited(client), "cust-1", (None, None)),
                         lambda: retrieval._discover_collections(off_loop.limited(client), (None, None))):
            with self.assertRaises(off_loop.SearchOutOfTime):
                await off_loop.search("cust-1", 0.2, discover)
        self.assertEqual(describe.call_count, 2)
        self.release.set()
        while off_loop._running:
            await asyncio.sleep(0.005)
        self.assertIsNone(memory_mod._collection_cache.get("cust-1"))

    async def test_outside_a_search_a_client_is_called_as_it_is(self):
        client = MagicMock()
        off_loop.limited(client).search(data=[1])
        client.search.assert_called_once_with(data=[1])


class SlotTests(_Case):
    async def test_one_customer_leaves_threads_to_the_others(self):
        release, started = threading.Event(), []
        self.addCleanup(release.set)

        def stuck():
            started.append(1)
            release.wait(5)

        mine = [asyncio.create_task(off_loop.search("cust-1", 5, stuck)) for _ in range(off_loop.THREADS * 2)]
        while len(started) < off_loop.PER_CUSTOMER:
            await asyncio.sleep(0.005)
        self.assertEqual(await off_loop.search("cust-2", 5, lambda: "found"), "found")
        self.assertEqual(len(started), off_loop.PER_CUSTOMER)
        release.set()
        await asyncio.gather(*mine)

    async def test_a_search_whose_time_ran_out_in_the_queue_never_starts(self):
        release, late = threading.Event(), MagicMock()
        self.addCleanup(release.set)
        stuck = [asyncio.create_task(off_loop.search("cust-1", 5, release.wait, 5)) for _ in range(off_loop.PER_CUSTOMER)]
        await asyncio.sleep(0)
        with self.assertRaises(off_loop.SearchOutOfTime):
            await off_loop.search("cust-1", 0.05, late)
        release.set()
        await asyncio.gather(*stuck)
        await off_loop.search("cust-1", 5, lambda: None)
        late.assert_not_called()

    async def test_an_error_reaches_the_caller(self):
        with self.assertRaisesRegex(LookupError, "gone"):
            await off_loop.search("cust-1", 5, MagicMock(side_effect=LookupError("gone")))


class FirstClientTests(unittest.TestCase):
    def test_threads_make_their_first_aws_clients_one_after_the_other(self):
        inside, most = [], []

        def make(*args, **kwargs):
            inside.append(1)
            most.append(len(inside))
            time.sleep(0.01)
            inside.pop()

        with patch("boto3.client", make), patch("boto3.resource", make):
            threads = [threading.Thread(target=which, args=("kms",)) for which in (lazy.boto3.client, lazy.boto3.resource) * 4]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
        self.assertEqual((len(most), max(most)), (8, 1))


if __name__ == "__main__":
    unittest.main()


class LookupTests(unittest.IsolatedAsyncioTestCase):
    """The names a customer chose, which their DNS may answer slowly or never."""

    def setUp(self):
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        self.looked_up = []

        def getaddrinfo(host, port, **_):
            self.looked_up.append(host)
            if host.startswith("slow"):
                self.release.wait(5)
            return [(2, 1, 6, "", ("93.184.216.34", port))]

        for patcher in (patch.object(safe_client.socket, "getaddrinfo", getaddrinfo),
                        patch.object(safe_client, "_LOOKUP_SECONDS", 0.3)):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def asyncTearDown(self):
        self.release.set()
        while safe_client._looking_up:
            await asyncio.sleep(0.005)

    def _slow_names(self, customer_id, number):
        return [asyncio.create_task(safe_client.beside_the_loop(
            safe_client.validate_url, f"https://slow{i}.example.com/x", customer_id=customer_id)) for i in range(number)]

    async def test_one_customers_slow_names_leave_threads_to_the_others(self):
        mine = self._slow_names("cust-1", 9)
        while len(self.looked_up) < safe_client.LOOKUPS_PER_CUSTOMER:
            await asyncio.sleep(0.005)
        self.assertEqual(await safe_client.beside_the_loop(
            safe_client.validate_url, "https://good.example.com/x", customer_id="cust-2"), ("good.example.com", 443))
        codes = [error.code for error in await asyncio.gather(*mine, return_exceptions=True)]
        self.assertEqual(codes, ["UNSAFE_REQUEST_HOST_UNRESOLVED"] * 2 + ["UNSAFE_REQUEST_LOOKUPS_BUSY"] * 7)

    async def test_a_name_that_no_thread_was_free_for_is_not_called_unknown(self):
        others = [task for i in range(4) for task in self._slow_names(f"cust-{i}", 2)]
        while len(self.looked_up) < 8:
            await asyncio.sleep(0.005)
        with self.assertRaises(safe_client.UnsafeRequestError) as refused:
            await safe_client.beside_the_loop(safe_client.validate_url, "https://good.example.com/x", customer_id="cust-9")
        self.assertEqual(refused.exception.code, "UNSAFE_REQUEST_LOOKUPS_BUSY")
        self.release.set()
        await asyncio.gather(*others, return_exceptions=True)
        while safe_client._looking_up:
            await asyncio.sleep(0.005)
        self.assertNotIn("good.example.com", self.looked_up)

    async def test_a_name_has_its_whole_time_after_the_wait_for_a_thread(self):
        mine = self._slow_names("cust-1", 3)
        asyncio.get_running_loop().call_later(0.2, self.release.set)
        self.assertEqual([host for host, _ in await asyncio.gather(*mine)], [f"slow{i}.example.com" for i in range(3)])
