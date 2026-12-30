"""Search on the Mac in-process (UA-620, UA-777): the index over
encoding_library, the indexer fed by the storage port, the routes' shapes and
the engine's search port. test_search_live runs a real sidecar with granite."""
import asyncio
import json
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

import ports
from encoding_library.core.embed.protocol import EmbedderUnavailable
from encoding_library.core.types import ChunkRef
from hosts.mac import awake, cleanup, search
from hosts.mac.db import ERASE_DUE, index_due
from hosts.mac.rag import ACCOUNT_KINDS, AGENT_DATA, GRANITE
from hosts.mac.routes import search as routes
from hosts.mac.tests.search_case import SearchCase


class IndexTest(SearchCase):
    def test_an_exchange_is_found_after_its_reply_is_saved_and_is_gone_with_it(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "what about the quarterly budget review", "It moved to Thursday afternoon")
        self.settle()
        hits, mode, _ = self.index.find("budget review", "local", kinds=["conversation"], top_n=5)
        self.assertEqual((mode, [h.ref.key for h in hits]), ("hybrid", ["R1"]))
        self.assertEqual(self.rag.vectors.count("local", self.rag.spec(GRANITE)), 1)
        self.store.delete_item("local", "Message", {"messageId": "R1"})
        self.settle()
        self.assertEqual(self.found("budget review"), ["Q1"], "the question alone is still there")
        self.store.delete_item("local", "Message", {"messageId": "Q1"})
        self.settle()
        self.assertEqual((self.found("budget review"), self.held("local")), ([], {}))

    def test_a_question_is_found_until_its_reply_is_there_and_then_once(self):
        self.conversation("local", "C1")
        self.question("local", "C1", "Q1", "which ferry goes to the islands")
        self.settle()
        self.assertEqual(self.found("ferry"), ["Q1"])
        self.reply("local", "C1", "R1", "The morning one from the harbour", "Q1")
        self.settle()
        self.assertEqual(self.found("ferry"), ["R1"])

    def test_a_crash_between_an_exchange_and_its_questions_removal_is_put_right_at_the_next_start(self):
        self.conversation("local", "C1")
        self.question("local", "C1", "Q1", "which ferry goes to the islands")
        self.settle()
        self.reply("local", "C1", "R1", "The morning one from the harbour", "Q1")
        with mock.patch.object(self.rag, "delete", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.indexer.apply("local", "Message", "R1")
        self.assertEqual(sorted(self.found("ferry")), ["Q1", "R1"])
        self.restart()
        self.settle()
        self.assertEqual(self.found("ferry"), ["R1"])

    def test_a_short_exchange_is_found_by_its_words_and_never_embedded(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "thanks", "Bitte!")
        self.settle()
        self.assertEqual(self.found("bitte"), ["R1"])
        self.assertEqual((self.rag.vectors.count("local", self.rag.spec(GRANITE)), self.rag.pending.counts()), (0, {}))

    def test_a_folders_document_is_skipped_by_its_rev_and_replaced_by_a_new_one(self):
        self.assertTrue(self.note("a.md", "alpha beta", rev="1"))
        self.assertFalse(self.note("a.md", "alpha beta", rev="1"))
        self.assertTrue(self.note("a.md", "gamma delta", rev="2"))
        self.assertEqual(self.index.agent_revs("note"), {"a.md": "2"})
        self.assertEqual(self.found("alpha", AGENT_DATA, ["note"]), [])
        self.assertEqual(self.found("gamma", AGENT_DATA, ["note"]), ["a.md"])
        self.assertTrue(self.note("b.md", "epsilon"))
        self.assertEqual(self.index.keep_agent_documents("note", ["b.md"]), 1)
        self.assertEqual(self.index.agent_revs("note"), {"b.md": "1"})

    def test_a_part_of_an_identifier_is_found(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is it", "call useVersionedDraft from the editor")
        self.settle()
        for query in ("VersionedDr", "useVersioned"):
            self.assertEqual(self.found(query), ["R1"], query)

    def test_accounts_stay_apart(self):
        for account, n in (("local", 1), ("cust-2", 2)):
            self.conversation(account, f"C{n}")
            self.exchange(account, f"C{n}", n, "what is the secret plan", f"The secret plan is number {n}")
            self.store.put_item(account, "CustomerMemory", {"memoryId": f"MEM#{n}", "text": f"has the secret plan {n}"})
        self.settle()
        self.assertEqual((self.found("secret plan"), self.found("secret plan", "cust-2")), (["R1"], ["R2"]))
        self.assertEqual(self.found("secret plan", "cust-3"), [])
        self.assertEqual([r["entity"]["message_key"] for r in self.port.knowledge("cust-2", "secret plan", top_n=5, min_score=0)],
                         ["R2"])
        self.assertEqual(self.port.memories("cust-2", "secret plan", top_k=5, min_score=0, among={"MEM#1"}), [],
                         "the id of another account's memory finds nothing")
        self.assertEqual(routes.unified("cust-3", "secret plan", ["conversation", "memory"], "chat", 5)[0], [])

    def test_without_the_model_search_goes_by_words_and_the_vectors_are_made_once_it_is_there(self):
        self.vendor.online = False
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "garden", "garden tomatoes in august")
        with self.assertLogs(search.logger, "INFO") as log:
            self.settle()
            self.settle()
        self.assertEqual(len(log.output), 1, "it is said once")
        hits, mode, _ = self.index.find("tomatoes", "local", kinds=["conversation"], top_n=5)
        self.assertEqual((mode, len(hits), search.model_ready()), ("keyword_only", 1, False))
        self.vendor.online = True
        self.settle()
        self.assertEqual((self.index.find("tomatoes", "local", kinds=["conversation"], top_n=5)[1], search.model_ready()),
                         ("hybrid", True))

    def test_a_pause_holds_the_vectors_and_the_words_are_found(self):
        self.indexer.pause(["battery"])
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch", "lunch is with the design team")
        self.settle()
        self.assertEqual((self.index.waiting_in_all(), self.indexer.phase), (1, "paused"))
        self.assertEqual(self.found("design"), ["R1"])
        self.indexer.pause([])
        self.settle()
        self.assertEqual((self.index.waiting_in_all(), self.indexer.phase), (0, "idle"))

    def test_a_run_holds_the_vectors(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch", "lunch is with the design team")
        with mock.patch.object(awake, "active_runs", lambda: 1):
            self.settle()
        self.assertEqual(self.index.waiting_in_all(), 1)

    def test_a_vendor_that_fails_leaves_the_items_waiting(self):
        self.settle()
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch", "lunch is with the design team")
        with mock.patch.object(self.vendor, "embed", side_effect=EmbedderUnavailable("x")):
            self.settle()
        self.assertEqual((self.index.waiting_in_all(), self.found("design")), (1, ["R1"]))

    def test_the_status_counts_the_chunks_that_have_all_they_get(self):
        self.indexer.pause(["user"])
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch today", "lunch is with the design team")
        self.exchange("local", "C1", 2, "thanks", "Bitte!")
        self.settle()
        status = self.indexer.status()
        self.assertEqual((status["phase"], status["pausedBy"], status["chunks"]["byKind"]["message"]),
                         ("paused", ["user"], {"indexed": 0, "total": 2}))
        self.indexer.pause([])
        self.settle()
        status = self.indexer.status()
        self.assertEqual(status["chunks"]["byKind"]["message"], {"indexed": 2, "total": 2})
        self.assertEqual(status["model"], {"id": GRANITE, "dims": 256, "ready": True})
        self.assertEqual((status["progress"], bool(status["lastIndexedAt"])), (None, True))

    def test_reconcile_finds_rows_written_around_the_port_and_drops_gone_ones(self):
        self.conversation("local", "C1")
        self.question("local", "C1", "GONE", "left behind by a crash")
        self.settle()
        conn = self.database.conn()
        conn.execute("DELETE FROM items WHERE pk = 'GONE'")
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'Message', 'M7', ?)",
                     ('{"messageId": "M7", "conversationId": "C1", "role": "user", "text": "written around the port"}',))
        self.assertEqual(self.indexer.reconcile(), {"changed": 1, "removed": 1, "failed": 0})
        self.assertEqual((self.found("written"), self.found("crash")), (["M7"], []))

    def test_only_the_latest_version_of_an_instruction_is_found(self):
        for version, text in ((1, "speak like a pirate"), (2, "answer in haiku")):
            self.store.put_item("local", "Instructions", {"instructionKey": f"I1#{version}", "instructionId": "I1", "version": version,
                                                           "name": f"Name {version}", "instructions": text})
        self.settle()
        self.assertEqual((self.found("pirate", kinds=["instruction"]), self.found("haiku", kinds=["instruction"])), ([], ["I1"]))
        self.store.delete_item("local", "Instructions", {"instructionKey": "I1#2"})
        self.settle()
        self.assertEqual((self.found("pirate", kinds=["instruction"]), self.found("haiku", kinds=["instruction"])), (["I1"], []))

    def test_a_deleted_conversation_takes_its_exchanges_out_and_a_move_takes_them_along(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "holiday plans", "holiday plans for the coast")
        self.settle()
        self.assertEqual(self.found("holiday", scopes=["build", None]), [])
        self.store.update_item("local", "Conversation", {"conversationId": "C1"}, {"space": "build"})
        self.settle()
        self.assertEqual((self.found("holiday", scopes=["build", None]), self.found("holiday", scopes=["chat", None])), (["R1"], []))
        self.assertEqual(self.index.find("holiday plans", "local", kinds=["conversation"], scopes=["build", None], top_n=5)[0][0].vector_rank, 1)
        self.store.update_item("local", "Conversation", {"conversationId": "C1"}, {"is_delete": True})
        self.settle()
        self.assertEqual((self.found("holiday"), self.held("local")), ([], {}))

    def test_a_change_is_looked_up_by_an_index_and_not_in_every_row(self):
        conn = self.database.conn()
        asked = []
        conn.set_trace_callback(asked.append)
        self.addCleanup(conn.set_trace_callback, None)
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch today", "lunch is with the design team")
        self.settle()
        self.store.update_item("local", "Conversation", {"conversationId": "C1"}, {"title": "Lunch"})
        self.indexer._apply_queued()
        conn.set_trace_callback(None)
        plans = {sql: " ".join(r[3] for r in conn.execute(f"EXPLAIN QUERY PLAN {sql}")) for sql in set(asked)
                 if sql.startswith("SELECT") and "json_extract(" in sql and "$.previousMessageId" in sql or "$.conversationId" in sql}
        self.assertEqual(len(plans) >= 3, True, plans)
        for sql, plan in plans.items():
            self.assertRegex(plan, "items_by_(conversation|previous_message)", sql)

    def test_what_was_deleted_is_found_nowhere_before_the_indexer_has_seen_it(self):
        def everywhere():
            hits = self.index.find("garlic", "local", kinds=list(ACCOUNT_KINDS), top_n=50)[0]
            page = routes.unified("local", "garlic", ["conversation", "memory"], "chat", 50)[0]
            told = self.port.knowledge("local", "garlic", top_n=50, min_score=0.0)
            recalled = [*self.port.memories("local", "garlic", top_k=50, min_score=0.0),
                        *self.port.memories("local", "garlic", top_k=50, min_score=0.0, among=["MEM#1"])]
            return ({hit.ref.key for hit in hits}, {row["key"] for row in page},
                    {row["entity"]["message_key"] for row in told} & {"R1", "Q3"}, {key for key, _ in recalled})

        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "when do I plant garlic", "garlic goes in the ground in October")
        self.exchange("local", "C1", 2, "and the lettuce", "lettuce likes the spring")
        self.question("local", "C1", "Q3", "garlic without a reply")
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "grows garlic"})
        self.store.put_item("local", "Instructions", {"instructionKey": "I1#1", "instructionId": "I1", "version": 1, "name": "Cook",
                                                       "instructions": "speak of garlic"})
        self.store.put_item("local", "Parts", {"partKey": "P1#1", "partId": "P1", "version": 1, "name": "Tone", "text": "garlic, warmly"})
        self.settle()
        self.assertEqual(everywhere(), ({"R1", "Q3", "MEM#1", "I1", "P1"}, {"C1", "MEM#1"}, {"R1"}, {"MEM#1"}))
        for message in ("Q1", "R1", "Q3"):
            self.store.update_item("local", "Message", {"messageId": message}, {"is_delete": True})
        self.store.delete_item("local", "CustomerMemory", {"memoryId": "MEM#1"})
        self.store.delete_item("local", "Instructions", {"instructionKey": "I1#1"})
        self.store.delete_item("local", "Parts", {"partKey": "P1#1"})
        self.assertEqual(everywhere(), (set(), set(), set(), set()), "the chat itself is still there")

    def test_an_error_is_logged_without_its_text(self):
        self.conversation("local", "C1")
        self.question("local", "C1", "Q1", "quittenmus")
        with mock.patch.object(self.rag.records, "load", side_effect=RuntimeError("quittenmus")), \
                self.assertLogs("hosts.mac.indexer", "WARNING") as log:
            self.indexer._apply_queued()
        self.assertNotIn("quittenmus", "".join(log.output))
        self.assertIn("RuntimeError", "".join(log.output))


class LoopTest(SearchCase):
    def test_the_loop_indexes_what_is_written_while_it_runs_and_ends_when_told(self):
        async def run():
            await search.start()
            self.assertTrue(await self.indexer.idle())
            self.conversation("local", "C1")
            self.exchange("local", "C1", 1, "where is lunch", "lunch is with the design team")
            self.assertTrue(await self.indexer.idle())
            await search.stop()

        asyncio.run(run())
        self.assertEqual((self.found("design"), self.index.waiting_in_all()), (["R1"], 0))

    def test_a_row_that_raises_holds_up_no_other(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch today", "lunch is with the design team")
        self.exchange("local", "C1", 2, "and dinner", "dinner is at eight")
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "Prefers window seats"})
        for pk, body in (("BAD", {"messageId": "\ud83d", "conversationId": "C1", "role": "user", "text": "half an id"}),
                         ("LIST", {"messageId": [1], "conversationId": "C1", "role": "assistant", "text": "a list"})):
            self.database.conn().execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'Message', ?, ?)",
                                         (pk, json.dumps(body)))
        load = self.rag.records.load

        def failing(partition, kind, key):
            if key == "R2":
                raise RuntimeError("quittenmus")
            return load(partition, kind, key)

        self.indexer._queue.clear()
        with mock.patch.object(self.rag.records, "load", failing), self.assertLogs("hosts.mac.indexer", "INFO") as log:
            self.settle()
            self.assertEqual((self.found("design"), self.found("window", kinds=["memory"]), self.index.waiting_in_all()), (["R1"], ["MEM#1"], 0))
            status = self.indexer.status()
            self.assertEqual((status["lastError"], status["failed"] >= 2), ("SEARCH_INDEX_FAILED", True))
        self.assertNotIn("quittenmus", "".join(log.output))

    def test_the_wait_after_a_failure_grows_and_a_good_pass_ends_it(self):
        now = [1000.0]
        failing = mock.Mock(return_value={"changed": 0, "removed": 0, "failed": 1})
        with mock.patch("hosts.mac.indexer.time.monotonic", lambda: now[0]):
            waits = []
            with mock.patch.object(self.indexer, "reconcile", failing):
                for _ in range(12):
                    self.settle()
                    self.settle()
                    waits.append(self.indexer._compare_at - now[0])
                    now[0] = self.indexer._compare_at
            self.assertEqual((waits[:4], waits[-1], failing.call_count), ([5, 10, 20, 40], 3600, 12))
            self.settle()
            self.assertEqual((self.indexer._compare_at, self.indexer.failed, self.indexer.last_error), (None, 0, None))

    def test_half_an_emoji_at_the_end_of_a_text_is_indexed(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch \ud83d", "lunch is with the design team \ud83d")
        self.settle()
        self.assertEqual((self.found("design"), self.indexer.failed, self.index.waiting_in_all()), (["R1"], 0, 0))
        [held] = self.rag.text.get([ChunkRef("local", "conversation", "R1", 0)])
        self.assertEqual((held.text.count("\ufffd"), "\ud83d" in held.text), (2, False))

    def test_a_failed_pass_is_tried_again(self):
        reconcile, failures = self.indexer.reconcile, [RuntimeError("x")]

        def failing_once():
            if failures:
                raise failures.pop()
            return reconcile()

        async def run():
            with mock.patch("hosts.mac.indexer.FAILED_WAIT_SECONDS", 0), mock.patch.object(self.indexer, "reconcile", failing_once):
                await search.start()
                self.assertTrue(await self.indexer.idle())
                await search.stop()

        self.conversation("local", "C1")
        self.question("local", "C1", "Q1", "lunch with the team")
        self.indexer._queue.clear()
        asyncio.run(run())
        self.assertEqual((self.found("lunch"), self.indexer.last_error), (["Q1"], None))


class PartitionTest(SearchCase):
    def setUp(self):
        super().setUp()
        self.settle()
        for account in ("local", "cust-2"):
            self.conversation(account, "C1")
            self.exchange(account, "C1", 1, "a list for moving day", "moving day checklist: boxes and tape")
        self.settle()

    def remove(self, account):
        self.store.remove_partition(account, delete_workflows=lambda ids: None)

    def test_an_attach_takes_the_index_along_and_a_removal_empties_it(self):
        self.store.attach_partition("local", "cust-9")
        self.assertEqual((self.found("checklist"), self.held("local")), ([], {}))
        self.settle()
        self.assertEqual(self.found("checklist", "cust-9"), ["R1"])
        self.remove("cust-9")
        self.assertEqual((self.held("cust-9"), index_due(self.database)), ({}, []))
        self.assertEqual(self.found("checklist", "cust-2"), ["R1"], "another account keeps its own")

    def test_a_removal_that_was_cut_off_is_done_before_anything_else_at_the_next_start(self):
        with mock.patch.object(self.rag, "delete_partition", side_effect=RuntimeError("cut off")), self.assertRaises(RuntimeError):
            self.remove("local")
        self.assertTrue(self.held("local"))
        self.assertEqual(index_due(self.database), ["local"])
        with mock.patch.object(cleanup, "_database", lambda: self.database):
            self.assertFalse(asyncio.run(cleanup.erase()))
        self.assertTrue(self.database.meta(ERASE_DUE), "the file isn't erased while the index has the texts")
        self.restart()
        self.settle()
        self.assertEqual((self.held("local"), index_due(self.database)), ({}, []))

    def test_what_was_read_before_a_removal_isnt_indexed_after_it(self):
        put, load = self.rag.text.put, self.rag.records.load
        embed = self.vendor.embed

        def removed_before(call):
            def then(*args, **kwargs):
                self.remove("local")
                return call(*args, **kwargs)
            return then

        def removed_after(call):
            def then(*args, **kwargs):
                out = call(*args, **kwargs)
                self.remove("local")
                return out
            return then

        for owner, name, instead in ((self.rag.records, "load", removed_after(load)), (self.rag.text, "put", removed_before(put)),
                                     (self.rag.text, "put", removed_after(put)), (self.vendor, "embed", removed_after(embed))):
            with self.subTest(name):
                self.conversation("local", "C1")
                self.exchange("local", "C1", 1, "a list for moving day", "moving day checklist: boxes and tape")
                with mock.patch.object(owner, name, instead):
                    self.settle()
                self.assertEqual(self.held("local"), {})
        self.assertEqual(self.found("checklist", "cust-2"), ["R1"])


class AgentKindsTest(SearchCase):
    """Electron's routes reach the agents' folder, never an account's own kinds."""

    def test_an_accounts_kind_is_refused_and_nothing_is_touched(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "where is lunch today", "lunch is with the design team")
        self.settle()
        app = FastAPI()
        app.include_router(routes.router)
        client = TestClient(app)
        index = mock.Mock()
        for kind in (*ACCOUNT_KINDS, "message", "", None):
            calls = [("post", "query", {"json": {"q": "lunch", "kinds": [kind]}}),
                     ("post", "query", {"json": {"q": "lunch", "kinds": ["turn", kind]}}),
                     ("post", "documents", {"json": {"kind": kind, "documents": []}}),
                     ("post", "keep", {"json": {"kind": kind, "ids": []}}),
                     ("get", "revs", {"params": {"kind": kind or ""}})]
            for method, path, sent in calls:
                with self.subTest(kind=kind, path=path), mock.patch.object(search, "index", index):
                    answer = getattr(client, method)(f"/engine/search/{path}", **sent)
                    self.assertEqual((answer.status_code, "INVALID_BODY" in answer.text), (400, True))
        self.assertEqual(index.mock_calls, [])


class RoutesTest(SearchCase):
    def test_unified_search_groups_by_conversation_and_keeps_its_space(self):
        self.conversation("local", "C1", "chat", "Trip")
        self.conversation("local", "C2", "build", "Refactor")
        self.exchange("local", "C1", 1, "book the train", "I found a train to Lisbon")
        self.exchange("local", "C1", 2, "when does it leave", "the train leaves at nine")
        self.exchange("local", "C2", 3, "what is wrong here", "the train of thought in the parser")
        self.settle()
        chat = routes.unified("local", "train", ["conversation"], "chat", 10)[0]
        self.assertEqual([(r["type"], r["key"], r["title"], r["matchedChunks"]) for r in chat], [("conversation", "C1", "Trip", 2)])
        self.assertIn("train", chat[0]["snippet"])
        build = routes.unified("local", "train", ["conversation"], "build", 10)[0]
        self.assertEqual([r["key"] for r in build], ["C2"])
        # As close as its own words.
        best = routes.unified("local", "book the train I found a train to Lisbon", ["conversation"], "chat", 10)[0][0]
        self.assertEqual((best["match"], best["score"] > 0.6), ("semantic", True))

    def test_unified_search_covers_memories_and_never_a_folders_notes(self):
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "Prefers window seats",
                                                         "kind": "CORE", "category": "travel"})
        self.note("global/memory/seats.md", "window seats on trains")
        self.settle()
        for types in (["memory"], ["memory", "notes"], list(routes.SEARCH_TYPES)):
            results = routes.unified("local", "window seats", types, "chat", 10)[0]
            self.assertEqual([(r["type"], r["title"], r["snippet"]) for r in results],
                             [("memory", "Prefers window seats", "travel")])
        self.assertEqual(routes.unified("local", "window seats", ["notes"], "chat", 10)[0], [])
        self.assertEqual(self.found("window seats", AGENT_DATA, ["note"]), ["global/memory/seats.md"])

    def test_instruction_search_answers_list_rows_best_first_and_blank_lists_all(self):
        for iid, name, text in (("I1", "Pirate", "speak like a pirate"), ("I2", "Haiku", "answer in haiku form")):
            self.store.put_item("local", "Instructions", {"instructionKey": f"{iid}#1", "instructionId": iid,
                                                           "version": 1, "name": name, "instructions": text})
        self.settle()
        found = routes._ranked("instruction", "local", "haiku", 10)[0]
        self.assertEqual(found[0]["instructionId"], "I2")
        self.assertEqual(len(routes._ranked("instruction", "local", "", 10)[0]), 2)

    def test_a_registered_lister_shapes_the_answer(self):
        self.store.put_item("local", "Instructions", {"instructionKey": "I1#1", "instructionId": "I1", "version": 1,
                                                       "name": "Pirate", "instructions": "speak like a pirate"})
        self.settle()
        routes.register_lister("instruction", lambda account: [{"id": "I1", "name": "Pirate", "shaped": True}])
        self.addCleanup(routes._listers.pop, "instruction", None)
        self.assertEqual(routes._ranked("instruction", "local", "pirate", 10)[0], [{"id": "I1", "name": "Pirate", "shaped": True}])

    def test_part_search_by_meaning_and_words(self):
        from items.parts import row_key

        self.store.put_item("local", "Parts", {"partKey": row_key("P1", 1), "partId": "P1", "version": 1, "name": "Tone",
                                               "text": "Be warm and brief"})
        self.settle()
        self.assertEqual([p["partId"] for p in routes._ranked("part", "local", "warm", 10)[0]], ["P1"])


class PortTest(SearchCase):
    def test_knowledge_leaves_out_the_exchanges_in_the_prompt(self):
        self.conversation("local", "C1", title="Garden")
        self.exchange("local", "C1", 1, "when to plant garlic", "plant garlic in october")
        self.exchange("local", "C1", 2, "how far apart do I plant garlic", "a hand's width")
        self.settle()
        found = self.port.knowledge("local", "plant garlic", top_n=5, min_score=0.0, exclude_message_ids={"R1"})
        self.assertEqual([r["entity"]["message_key"] for r in found], ["R2"])
        self.assertEqual((found[0]["conversation_title"], found[0]["entity"]["conversation_key"], found[0]["source_collection"]),
                         ("Garden", "C1", "conversation_local"))
        self.assertEqual(self.port.knowledge("local", "plant garlic", top_n=5, min_score=0.0, conversation_keys=[]), [])
        self.assertEqual(self.port.knowledge("local", "plant garlic", top_n=5, min_score=0.0, conversation_keys=["C2"]), [])

    def test_a_question_without_a_reply_is_no_source_and_the_search_page_still_finds_it(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "when to plant garlic", "plant garlic in october")
        self.question("local", "C1", "Q2", "when to plant garlic")
        self.settle()
        self.assertEqual(set(self.found("plant garlic")), {"R1", "Q2"})
        found = self.port.knowledge("local", "when to plant garlic", top_n=5, min_score=0.0)
        self.assertEqual([r["entity"]["message_key"] for r in found], ["R1"])

    def test_a_word_alone_brings_the_tool_nothing(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "when do I plant garlic", "Plant garlic in October, three weeks before the ground freezes.")
        self.settle()
        self.assertEqual(self.port.knowledge("local", "what does October cost in Rome", top_n=5, min_score=0.6), [])
        self.assertEqual(len(self.port.knowledge("local", "October garlic", top_n=5, min_score=0.6)), 1)

    def test_a_deleted_conversation_brings_the_tool_nothing_before_the_index_knows(self):
        self.conversation("local", "C1")
        self.exchange("local", "C1", 1, "when to plant garlic", "plant garlic in october")
        self.settle()
        self.store.update_item("local", "Conversation", {"conversationId": "C1"}, {"is_delete": True})
        self.assertEqual(self.port.knowledge("local", "plant garlic", top_n=5, min_score=0.0), [])

    def test_memories_among_the_recallable_with_the_score_they_have(self):
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "allergic to peanuts"})
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#2", "text": "likes jazz"})
        self.settle()
        both = {"MEM#1", "MEM#2"}
        [(key, score)] = self.port.memories("local", "allergic to peanuts", top_k=4, min_score=0.5, among=both)
        self.assertEqual((key, round(score, 3)), ("MEM#1", 1.0))
        self.assertEqual(self.port.memories("local", "allergic to peanuts", top_k=4, min_score=0.5, among={"MEM#2"}), [])
        self.assertEqual(self.port.memories("local", "allergic to peanuts", top_k=4, min_score=0.5, among=set()), [])
        by_words = "is anyone at the long table tonight allergic to walnuts or shellfish or peanuts or maybe sesame"
        self.assertEqual(self.port.memories("local", by_words, top_k=4, min_score=0.5, among=both), [("MEM#1", 0.5)])

    def test_the_memory_node_recalls_through_the_port(self):
        from graph.nodes import memory as node

        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "allergic to peanuts",
                                                         "kind": "EPISODIC", "updatedAt": "2026-12-20T00:00:00Z"})
        self.settle()
        ports.install("search", self.port)
        self.addCleanup(ports.uninstall, "search")
        node._memory_cache.clear()
        out = asyncio.run(node.memory()({"memory_enabled": True, "customer_id": "local",
                                         "original_query": "allergic to peanuts?"}))
        self.assertIn("allergic to peanuts", out["recalled_memories_block"])


if __name__ == "__main__":
    unittest.main()
