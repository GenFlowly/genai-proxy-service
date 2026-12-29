"""Memory on the Mac in-process (UA-619): the rows and their change log, the
proxy's route shapes, the turn gate and learning from a conversation with a
fake model. test_memory_live runs it in a real sidecar."""
import asyncio
import json
import os
import shutil
import tempfile
import threading
import unittest
from unittest import mock
from unittest.mock import patch

import ports
from hosts.mac import db, memory, search
from hosts.mac.storage import SqliteStorage
from hosts.mac.vectors import SqliteVectors

PROXY_PROMPTS = os.path.join(os.path.dirname(__file__), "..", "..", "..", "..", "genai-proxy-server", "src", "main",
                             "resources", "config", "prompts")


class _Memory(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="mem")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database, vectors=SqliteVectors(self.database))
        ports.install("storage", self.store)
        self.addCleanup(ports.uninstall, "storage")
        self.service = memory.install(self.store)
        self.addCleanup(memory.reset)
        for hook in ("_settings", "_consent", "_projects", "_model_picker"):
            self.addCleanup(setattr, memory, hook, None)

    def conversation(self, cid="C1", project=None):
        self.store.put_item("local", "Conversation", {"conversationId": cid, "title": "Trip",
                                                       **({"projectId": project} if project else {})})

    def message(self, mid, text, role="user", prev="", cid="C1", at="2026-12-20T10:00:00Z"):
        self.store.put_item("local", "Message", {
            "messageId": mid, "conversationId": cid, "text": text, "role": role, "previousMessageId": prev,
            "createdAt": at, "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}]})


class RowsTest(_Memory):
    def test_create_edit_move_delete_keep_their_shape_and_their_change_log(self):
        made = self.service.create("local", {"text": "  Prefers short answers ", "kind": "CORE", "projectId": None})
        self.assertEqual(made["text"], "Prefers short answers")
        self.assertEqual(made["placements"], [{"projectId": None, "kind": "CORE"}])
        self.assertEqual((made["version"], made["sourceType"], made["tracked"]), (1, "USER", True))
        row = self.store.get_item("local", "CustomerMemory", {"memoryId": made["memoryId"]})
        self.assertEqual(row["placements"], {"PROFILE": "CORE"})

        with self.assertRaises(memory.MemoryRefused) as stale:
            self.service.edit("local", made["memoryId"], {"text": "x", "baseVersion": 7})
        self.assertEqual((stale.exception.status, stale.exception.code, stale.exception.params),
                         (409, "MEMORY_VERSION_CONFLICT", {"version": "1"}))
        edited = self.service.edit("local", made["memoryId"], {"text": "Prefers very short answers", "baseVersion": 1})
        self.assertEqual(edited["version"], 2)
        memory.register_projects(lambda account, project: project == "P1")
        moved = self.service.move("local", made["memoryId"], {"fromProjectId": None, "toProjectId": "P1", "kind": "EPISODIC"})
        self.assertEqual(moved["placements"], [{"projectId": "P1", "kind": "EPISODIC"}])
        with self.assertRaises(memory.MemoryRefused) as gone:
            self.service.move("local", made["memoryId"], {"fromProjectId": None, "toProjectId": "P1", "kind": "CORE"})
        self.assertEqual(gone.exception.code, "MEMORY_NOT_APPLIED_THERE")

        detail = self.service.detail("local", made["memoryId"])
        self.assertEqual([c["type"] for c in detail["changes"]], ["MOVED", "EDITED_BY_YOU", "ADDED_BY_YOU"])
        self.assertEqual([v["version"] for v in detail["versions"]], [3, 2, 1])
        self.assertEqual(detail["changes"][1]["previousText"], "Prefers short answers")

        self.assertTrue(self.service.delete("local", made["memoryId"]))
        ops = self.service.rows.operations("local", made["memoryId"])
        self.assertEqual([o["op"] for o in ops], ["DELETE"])
        self.assertNotIn("text", ops[0])
        with self.assertRaises(memory.MemoryRefused):
            self.service.detail("local", made["memoryId"])

    def test_text_rules_and_projects(self):
        with self.assertRaises(memory.MemoryRefused) as blank:
            self.service.create("local", {"text": "  ", "kind": "CORE"})
        self.assertEqual(blank.exception.code, "MEMORY_TEXT_BLANK")
        with self.assertRaises(memory.MemoryRefused) as long:
            self.service.create("local", {"text": "x" * 501, "kind": "CORE"})
        self.assertEqual((long.exception.code, long.exception.params), ("MEMORY_TEXT_TOO_LONG", {"max": "500"}))
        memory.register_projects(lambda account, project: False)
        with self.assertRaises(memory.MemoryRefused) as missing:
            self.service.create("local", {"text": "x", "kind": "CORE", "projectId": "P9"})
        self.assertEqual(missing.exception.code, "MEMORY_PROJECT_NOT_FOUND")

    def test_a_memory_shared_by_projects_leaves_one_and_usage_pages(self):
        memory.register_projects(lambda account, project: True)
        made = self.service.create("local", {"text": "Uses pnpm", "kind": "EPISODIC", "projectId": "P1"})
        copied = self.service.copy("local", made["memoryId"], {"fromProjectId": "P1", "toProjectId": "P2", "kind": "CORE"})
        self.assertEqual(len(copied["placements"]), 2)
        self.assertFalse(self.service.delete("local", made["memoryId"], "P1"))
        self.assertEqual(self.service.list("local")[0]["placements"], [{"projectId": "P2", "kind": "CORE"}])
        self.conversation()
        for i in range(3):
            self.store.record_memory_usage("local", {"turn_started_at": f"2026-12-2{i}T00:00:00Z",
                                                     "response_message_id": f"R{i}", "conversation_id": "C1"},
                                           [(made["memoryId"], "core")])
        first = self.service.usage_page("local", made["memoryId"], 2, None)
        self.assertEqual((first["total"], len(first["items"]), first["items"][0]["messageId"]), (3, 2, "R2"))
        self.assertEqual(first["items"][0]["conversationTitle"], "Trip")
        rest = self.service.usage_page("local", made["memoryId"], 2, first["nextCursor"])
        self.assertEqual([i["messageId"] for i in rest["items"]], ["R0"])
        self.assertIsNone(rest["nextCursor"])

    def test_a_load_that_began_before_a_deletion_does_not_bring_the_memory_back(self):
        from graph.nodes import memory as node

        made = self.service.create("local", {"text": "Lives in Lisbon", "kind": "CORE"})
        node._memory_cache.clear()
        read, deleted, stored = threading.Event(), threading.Event(), self.store.memories

        def slow_memories(account_id):
            rows = stored(account_id)
            read.set()
            deleted.wait(5)
            return rows

        with patch.object(self.store, "memories", slow_memories):
            load = threading.Thread(target=node._get_cached_memories, args=("local",))
            load.start()
            self.assertTrue(read.wait(5))
            self.service.delete("local", made["memoryId"])
            deleted.set()
            load.join(5)
        self.assertEqual(node._get_cached_memories("local"), [])

    def test_the_memory_node_reads_the_rows_and_delete_all_empties_them(self):
        from graph.nodes import memory as node

        self.service.create("local", {"text": "Lives in Lisbon", "kind": "CORE"})
        node._memory_cache.clear()
        out = asyncio.run(node.memory()({"memory_enabled": True, "customer_id": "local", "original_query": "hi"}))
        self.assertIn("Lives in Lisbon", out["core_memories_block"])
        self.assertEqual(self.service.delete_all("local"), 1)
        self.assertEqual(self.service.list("local"), [])


class GateTest(_Memory):
    def test_memory_goes_into_a_turn_unless_switched_off(self):
        self.assertTrue(memory.turn_memory("local", {}))
        self.assertFalse(memory.turn_memory("local", {"useLearnedPreferences": False}))
        memory.register_settings(lambda account: {"useInReplies": False})
        self.assertFalse(memory.turn_memory("local", {}))
        memory.register_settings(lambda account: {})
        memory.register_consent(lambda account: False)
        self.assertFalse(memory.turn_memory("local", {}))
        memory.register_consent(lambda account: (_ for _ in ()).throw(RuntimeError("down")))
        self.assertFalse(memory.turn_memory("local", {}))

    def test_the_prompts_are_the_proxys(self):
        if not os.path.isdir(PROXY_PROMPTS):
            self.skipTest("the proxy's prompts are not in this tree")
        for name in ("memory-extraction.system.txt", "memory-extraction.user.txt"):
            with open(os.path.join(PROXY_PROMPTS, name), encoding="utf-8") as theirs:
                self.assertEqual(memory._prompt(name), theirs.read(), name)


class LearnTest(_Memory):
    def setUp(self):
        super().setUp()
        self.calls = []
        self.answer = {"operations": []}

        async def complete(account, provider, model, system, user):
            self.calls.append({"provider": provider, "model": model, "system": system, "user": user})
            return json.dumps(self.answer), {"input": 10, "output": 5}

        self.learner = memory.Learner(self.service, complete)

    def learn(self, reply, deferred=False, project=None):
        asyncio.run(self.learner.learn("local", "C1", reply, {"aiVendor": "OPENAI", "model": "gpt-test"}, project,
                                       deferred=deferred))

    def test_an_exchange_teaches_a_fact_that_the_reply_lists_and_the_run_explains(self):
        self.conversation()
        self.message("U1", "I just moved to Porto and I work as a nurse.")
        self.message("R1", "Welcome to Porto!", role="assistant", prev="U1")
        self.answer = {"operations": [{"op": "ADD", "text": "Lives in Porto.", "kind": "CORE", "category": "profile",
                                       "reason": "States where they live", "messageIndex": 1}]}
        self.learn("R1")
        self.assertEqual(self.calls[0]["provider"], "openai")
        self.assertIn("[1] User: I just moved to Porto", self.calls[0]["user"])
        self.assertIn("[2] Assistant: Welcome to Porto!", self.calls[0]["user"])
        listed = self.service.list("local")
        self.assertEqual([(m["text"], m["kind"], m["sourceType"], m["sourceId"]) for m in listed],
                         [("Lives in Porto.", "CORE", "CONVERSATION", "C1")])
        facts = self.service.learned_facts("local", "C1", "R1")
        self.assertEqual(facts["status"], "done")
        self.assertEqual([f["text"] for f in facts["facts"]], ["Lives in Porto."])
        change = self.service.detail("local", listed[0]["memoryId"])["changes"][0]
        self.assertEqual((change["type"], change["messageId"], change["youSaid"], change["conversationTitle"]),
                         ("LEARNED", "U1", "I just moved to Porto and I work as a nurse.", "Trip"))
        inference = self.service.inference("local", listed[0]["memoryId"], change["runId"])
        self.assertEqual([e["messageId"] for e in inference["excerpts"]], ["U1", "R1"])
        self.assertTrue(inference["excerpts"][0]["taken"])
        self.assertEqual(inference["run"]["operations"][0]["outcome"], "applied")

    def test_update_and_delete_touch_only_what_the_run_was_shown(self):
        memory.register_projects(lambda account, project: True)
        profile = self.service.create("local", {"text": "Lives in Porto.", "kind": "CORE"})
        elsewhere = self.service.create("local", {"text": "Other project fact.", "kind": "EPISODIC", "projectId": "P2"})
        self.conversation(project="P1")
        self.message("U1", "Actually I live in Braga now.")
        self.message("R1", "Noted.", role="assistant", prev="U1")
        self.answer = {"operations": [
            {"op": "UPDATE", "memoryId": profile["memoryId"], "text": "Lives in Braga.", "reason": "Moved"},
            {"op": "DELETE", "memoryId": elsewhere["memoryId"], "reason": "not shown"}]}
        self.learn("R1", project="P1")
        shown = json.loads(self.calls[0]["user"].split("text}):\n", 1)[1].split("\n\nNew content", 1)[0])
        self.assertEqual([m["memoryId"] for m in shown], [profile["memoryId"]])
        texts = {m["memoryId"]: m["text"] for m in self.service.list("local")}
        self.assertEqual(texts, {profile["memoryId"]: "Lives in Braga.", elsewhere["memoryId"]: "Other project fact."})

    def learn_while(self, work, operations, project=None):
        """Learns from an exchange, with `work` done while the model answers: the outcome of each operation."""
        self.conversation(project=project)
        self.message("U1", "Actually I live in Braga now.")
        self.message("R1", "Noted.", role="assistant", prev="U1")
        self.answer = {"operations": operations}
        complete = self.learner.complete

        async def slow(*args):
            answer = await complete(*args)
            await asyncio.to_thread(work)
            return answer

        with mock.patch.object(self.learner, "complete", slow):
            self.learn("R1", project=project)
        run = self.store.query("local", "CustomerMemory", prefix="MEMRUN#")[0]
        return [o["outcome"] for o in run["operations"]]

    def state(self, memory_id):
        """The memory as it stands, and the operations that made it so."""
        row = self.store.get_item("local", "CustomerMemory", {"memoryId": memory_id})
        return row, [(o["op"], o["type"]) for o in self.service.rows.operations("local", memory_id)]

    def test_what_a_person_did_to_a_memory_during_the_model_call_stays(self):
        memory.register_projects(lambda account, project: True)
        does = {
            "edited": lambda m: self.service.edit("local", m, {"text": "Lives in Lisbon.", "baseVersion": 1}),
            "edited back": lambda m: [self.service.edit("local", m, {"text": text, "baseVersion": v}) for text, v in (("x", 1), ("Lives in Porto.", 2))],
            "moved": lambda m: self.service.move("local", m, {"fromProjectId": "P1", "toProjectId": "P2", "kind": "CORE"}),
            "put in another project too": lambda m: self.service.copy("local", m, {"fromProjectId": "P1", "toProjectId": "P2"}),
            "deleted": lambda m: self.service.delete("local", m),
            "changed on another device": lambda m: self.service.rows.apply_remote_op("local", {
                "id": "MEMOP#0000000000001#1", "op": "SET_TEXT", "target": m, "text": "Lives in Lisbon.", "version": 2, "type": "EDITED_BY_YOU",
                "createdAt": "2099-01-01T00:00:00.000Z"}),
        }
        for what, work in does.items():
            for op in ({"op": "UPDATE", "text": "Lives in Braga."}, {"op": "DELETE"}):
                with self.subTest(what, op=op["op"]):
                    self.store.remove_partition("local", delete_workflows=lambda ids: None)
                    made = self.service.create("local", {"text": "Lives in Porto.", "kind": "CORE", "projectId": "P1"})["memoryId"]
                    left = []

                    def person():
                        work(made)
                        left.append(self.state(made))

                    self.assertEqual(self.learn_while(person, [{**op, "memoryId": made, "reason": "Moved"}], "P1"), ["noop"])
                    self.assertEqual([self.state(made)], left)

    def test_a_memory_used_or_left_alone_during_the_model_call_is_still_updated_and_deleted(self):
        used = self.service.create("local", {"text": "Lives in Porto.", "kind": "CORE"})["memoryId"]
        gone = self.service.create("local", {"text": "Has a dog.", "kind": "CORE"})["memoryId"]

        def used_in_a_reply():
            self.store.update_item("local", "CustomerMemory", {"memoryId": used}, {"hitCount": 3, "lastUsedAt": "2099-01-01T00:00:00Z"})

        self.assertEqual(self.learn_while(used_in_a_reply, [{"op": "UPDATE", "memoryId": used, "text": "Lives in Braga."},
                                                           {"op": "DELETE", "memoryId": gone}]), ["applied", "applied"])
        self.assertEqual((self.state(used)[0]["text"], self.state(used)[0]["hitCount"], self.state(gone)[0]), ("Lives in Braga.", 3, None))

    def test_a_run_may_change_one_memory_twice(self):
        made = self.service.create("local", {"text": "Lives in Porto.", "kind": "CORE"})["memoryId"]
        ops = [{"op": "UPDATE", "memoryId": made, "text": "Lives in Braga."}, {"op": "UPDATE", "memoryId": made, "text": "Lives in Braga, Portugal."}]
        self.assertEqual(self.learn_while(lambda: None, ops), ["applied", "applied"])
        self.assertEqual((self.state(made)[0]["text"], self.state(made)[0]["version"]), ("Lives in Braga, Portugal.", 3))

    def test_a_change_looks_at_the_memory_and_writes_it_in_one_write(self):
        """An edit from another thread falls before all of the model's change or after it, and so with a person's."""
        memory.register_projects(lambda account, project: True)
        changes = {
            "the model's update": lambda m: self.learner._apply("local", {"op": "UPDATE", "memoryId": m, "text": "Lives in Braga."},
                                                                {m: shown}, "C1", None, {}, "run", []),
            "the model's deletion": lambda m: self.learner._apply("local", {"op": "DELETE", "memoryId": m}, {m: shown}, "C1", None, {}, "run", []),
            "a move": lambda m: self.service.move("local", m, {"fromProjectId": "P1", "toProjectId": "P2"}),
            "a copy": lambda m: self.service.copy("local", m, {"fromProjectId": "P1", "toProjectId": "P2"}),
            "a removal": lambda m: self.service.delete("local", m),
            "an edit": lambda m: self.service.edit("local", m, {"text": "Lives in Faro.", "baseVersion": 1}),
        }
        for what, change in changes.items():
            with self.subTest(what):
                made = self.service.create("local", {"text": "Lives in Porto.", "kind": "CORE", "projectId": "P1"})["memoryId"]
                shown = self.service.rows.get("local", made)
                look, threads, refused = self.store.get_item, [], []

                def other():
                    try:
                        self.service.edit("local", made, {"text": "Lives in Lisbon.", "baseVersion": 1})
                    except memory.MemoryRefused as e:
                        refused.append(e.code)

                def looking(account, table, key):
                    row = look(account, table, key)
                    if threading.current_thread() is threading.main_thread() and not threads:
                        threads.append(threading.Thread(target=other))
                        threads[0].start()
                        threads[0].join(0.3)
                    return row

                with mock.patch.object(self.store, "get_item", looking):
                    change(made)
                threads[0].join()
                self.assertEqual(refused, ["MEMORY_NOT_FOUND" if what in ("the model's deletion", "a removal") else "MEMORY_VERSION_CONFLICT"])

    def test_a_turn_below_the_threshold_waits_and_is_learned_from_once(self):
        self.conversation()
        self.message("U1", "hello")
        self.message("R1", "hi", role="assistant", prev="U1")
        self.learn("R1")
        self.message("U2", "I like jazz.", prev="R1")
        self.message("R2", "Nice.", role="assistant", prev="U2")
        os.environ["MEMORY_FLUSH_DELAY_SEC"] = "0"
        self.addCleanup(os.environ.pop, "MEMORY_FLUSH_DELAY_SEC", None)

        async def turn():
            await self.learner.learn("local", "C1", "R2", {"aiVendor": "OPENAI", "model": "gpt-test"}, None, deferred=False)
            await self.learner.idle()

        asyncio.run(turn())
        self.assertEqual(len(self.calls), 2)
        self.assertIn("[3] User: I like jazz.", self.calls[1]["user"])
        self.learn("R2", deferred=True)
        self.assertEqual(len(self.calls), 2)

    def test_a_removal_of_the_account_ends_what_is_being_learned_and_nothing_of_it_is_written_afterwards(self):
        self.conversation()
        self.message("U1", "I am a chef.")
        self.message("R1", "Cool.", role="assistant", prev="U1")
        self.answer = {"operations": [{"op": "ADD", "text": "Is a chef.", "kind": "CORE"}]}
        os.environ["MEMORY_FLUSH_DELAY_SEC"] = "0.05"
        self.addCleanup(os.environ.pop, "MEMORY_FLUSH_DELAY_SEC", None)
        config = {"aiVendor": "OPENAI", "model": "gpt-test"}

        async def removed():
            asked, answered = asyncio.Event(), asyncio.Event()
            complete = self.learner.complete

            async def slow(*args):
                asked.set()
                await answered.wait()
                return await complete(*args)

            self.learner.complete = slow
            self.learner.after_turn("local", "C1", "R1", config, None)
            await asked.wait()
            # A turn that waits to be learned from, too.
            self.learner._defer("local", "C2", "R1", config, None)
            def going_on():
                return [len(self.learner._tasks), len([t for t in self.learner._flushes.values() if not t.done()])]

            await self.learner.leave("another")
            self.assertEqual(going_on(), [1, 1])
            await self.learner.leave("local")
            self.assertEqual(going_on(), [0, 0])
            self.store.remove_partition("local", delete_workflows=lambda ids: None)
            answered.set()
            await asyncio.sleep(0.2)

        asyncio.run(removed())
        self.assertEqual(self.database.conn().execute("SELECT tbl, pk FROM items WHERE account_id = 'local'").fetchall(), [])
        self.assertEqual(self.calls, [])

    def test_without_a_model_or_with_learning_off_nothing_is_learned(self):
        self.conversation()
        self.message("U1", "I am a chef.")
        self.message("R1", "Cool.", role="assistant", prev="U1")
        memory.register_settings(lambda account: {"learnFromChats": False})
        self.learn("R1")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.service.learned_facts("local", "C1", "R1"), {"status": "done", "facts": []})
        memory.register_settings(lambda account: {})
        memory.register_model_picker(lambda account, config: None)
        self.store.update_item("local", "Message", {"messageId": "R1"}, {"learnedFactsJson": None})
        self.learn("R1")
        self.assertEqual(self.calls, [])

    def test_a_failed_call_learns_nothing_and_says_so(self):
        async def failing(*args):
            raise RuntimeError("401 from the gateway: no key")

        self.learner.complete = failing
        self.conversation()
        self.message("U1", "I am a chef.")
        self.message("R1", "Cool.", role="assistant", prev="U1")
        self.learn("R1")
        self.assertEqual(self.service.list("local"), [])
        self.assertEqual(self.service.learned_facts("local", "C1", "R1")["facts"], [])

    def test_a_coding_turn_learns_with_the_newest_chat_model(self):
        self.conversation()
        self.message("U0", "older chat", cid="C0")
        self.store.put_item("local", "Message", {"messageId": "R0", "conversationId": "C0", "role": "assistant",
                                                  "text": "x", "createdAt": "2026-12-19T00:00:00Z",
                                                  "aiConfig": [{"aiVendor": "CLAUDE", "model": "claude-test"}]})
        self.assertEqual(memory.pick_model(self.store, "local", {"aiVendor": "CODING_AGENT", "model": "x"}),
                         ("anthropic", "claude-test"))

    def test_learned_memories_are_found_by_search(self):
        idx = search.install(self.database, SqliteVectors(self.database), self.store)
        self.addCleanup(search.reset)
        self.conversation()
        self.message("U1", "I am allergic to peanuts.")
        self.message("R1", "Noted.", role="assistant", prev="U1")
        self.answer = {"operations": [{"op": "ADD", "text": "Is allergic to peanuts.", "kind": "EPISODIC"}]}
        self.learn("R1")
        search.indexer()._apply_queued()
        self.assertEqual([h.doc_id.split(":", 1)[0] for h in idx.keyword("peanuts", ["local"], kinds=["memory"])],
                         ["memory"])


class HelpersTest(unittest.TestCase):
    def test_parse_and_fit(self):
        self.assertEqual(memory.parse_operations('```json\n{"operations": [{"op": "ADD", "text": "x"}]}\n```'),
                         [{"op": "ADD", "text": "x"}])
        with self.assertRaises(ValueError):
            memory.parse_operations("  ")
        self.assertLessEqual(len(memory.fit_text("word " * 200)), memory.MAX_MEMORY_CHARS)


if __name__ == "__main__":
    unittest.main()
