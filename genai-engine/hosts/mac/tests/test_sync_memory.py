"""Memories cross as operations (UA-632): one learned here and one made in the
cloud both show on both sides; the history is pulled before the first push;
edits that crossed keep the later text and both texts in the history; a delete
crosses either way; This Mac's memories never go. Against the fake sync server.
Run with `python -m unittest hosts.mac.tests.test_sync_memory`."""
import time
import unittest

from hosts.mac import memory
from hosts.mac.sync.engine import DEBOUNCE_MS
from hosts.mac.sync.state import iso
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, SyncTest

load_tests = sandbox.whole_module(__name__)


def real(offset_s: float = 0) -> str:
    """A stamp on the wall clock the Mac's operations carry (the fake server's clock runs ahead of it), `offset_s` from now."""
    return iso(time.time() + offset_s)


class MemorySyncTest(SyncTest):
    def setUp(self):
        super().setUp()
        self.service = memory.install(self.h.storage)
        self.addCleanup(memory.reset)
        memory.register_projects(lambda account, project: True)
        self.addCleanup(setattr, memory, "_projects", None)

    def ops(self, partition: str = P) -> list[dict]:
        return self.h.storage.query(partition, memory.TABLE, prefix=memory.OP)

    def texts(self, partition: str = P) -> list[str]:
        return sorted(m["text"] for m in self.service.list(partition))

    def memory_pushes(self) -> list[dict]:
        return [p for p in self.h.server.pushes if "memoryOps" in p]

    async def test_a_memory_made_here_and_one_made_in_the_cloud_both_show_on_both_sides(self):
        h = self.h
        theirs = h.server.put_memory("Likes tea.", at=real(-3600))
        mine = self.service.create(P, {"text": "Prefers short answers", "kind": "CORE"})

        h.sign_in()
        await h.synced()

        self.assertEqual(h.server.pulls[0]["kinds"], "memoryOps", "every pull asks for the memory operations")
        pushes = self.memory_pushes()
        self.assertEqual(len(pushes), 1, "the operations wait for the history pull, then go in the same run")
        self.assertEqual([(o["op"], o["target"], o["text"], o["type"]) for o in pushes[0]["memoryOps"]],
                         [("CREATE", mine["memoryId"], "Prefers short answers", "ADDED_BY_YOU")])
        self.assertEqual(h.server.memories[mine["memoryId"]]["text"], "Prefers short answers")
        self.assertEqual(self.texts(), ["Likes tea.", "Prefers short answers"])
        pulled = h.storage.get_item(P, memory.TABLE, {"memoryId": theirs})
        self.assertEqual((pulled["syncOrigin"], pulled["kind"], pulled["version"]), ("cloud", "CORE", 1))
        self.assertTrue(all(o.get("syncPushed") for o in self.ops() if o["target"] == mine["memoryId"]), "the server took it")
        self.assertEqual([o.get("syncOrigin") for o in self.ops() if o["target"] == theirs], ["cloud"])
        self.assertTrue(h.state.get(P)["memory_history_pulled"])
        self.assertEqual(h.status()["phase"], "idle")

        await h.client.sync_now()
        await h.synced()
        self.assertEqual(len(self.memory_pushes()), 1, "a taken operation never goes again")
        self.assertEqual(len(self.ops()), 2, "our own operation echoed by the feed is not applied twice")
        self.assertEqual(self.texts(), ["Likes tea.", "Prefers short answers"])

    async def test_a_memory_learned_after_sign_in_goes_up_after_the_debounce(self):
        h = self.h
        h.sign_in()
        await h.synced()

        made = self.service.create(P, {"text": "Works in Lisbon", "kind": "EPISODIC"})
        await h.settle()
        self.assertIn(DEBOUNCE_MS, h.timers.pending(), "a memory operation makes a sync due like any write")
        await h.timers.advance(DEBOUNCE_MS)
        await h.synced()

        self.assertEqual(h.server.memories[made["memoryId"]]["text"], "Works in Lisbon")
        self.assertEqual(h.server.memories[made["memoryId"]]["placements"], [{"projectId": None, "kind": "EPISODIC"}])

    async def test_edits_that_crossed_keep_the_later_text_and_both_texts_in_the_history(self):
        h = self.h
        theirs = h.server.put_memory("Report due Friday.", at=real(-7200))
        h.sign_in()
        await h.synced()

        current = self.service.list(P)[0]
        self.service.edit(P, theirs, {"text": "Report due Monday.", "baseVersion": current["version"]})
        h.server.edit_memory(theirs, "Report due Tuesday.", at=real(60))
        await h.client.sync_now()
        await h.synced()

        self.assertEqual(h.server.memories[theirs]["text"], "Report due Tuesday.", "the cloud's later edit stands there")
        self.assertEqual(self.texts(), ["Report due Tuesday."], "and here")
        self.assertLessEqual({"Report due Monday.", "Report due Tuesday."},
                             {c["text"] for c in self.service.detail(P, theirs)["changes"]}, "both texts in the history here")
        self.assertLessEqual({"Report due Monday.", "Report due Tuesday."},
                             {o.get("text") for o in h.server.memory_history(theirs)}, "and in the cloud's")

        current = self.service.list(P)[0]
        h.server.edit_memory(theirs, "Report due Wednesday.", at=real(-60))
        self.service.edit(P, theirs, {"text": "Report due Thursday.", "baseVersion": current["version"]})
        await h.client.sync_now()
        await h.synced()

        self.assertEqual(h.server.memories[theirs]["text"], "Report due Thursday.", "our later edit stands in the cloud")
        self.assertEqual(self.texts(), ["Report due Thursday."], "the beaten cloud edit changes nothing here")
        self.assertIn("Report due Wednesday.", {c["text"] for c in self.service.detail(P, theirs)["changes"]}, "but it is in the history")
        self.assertEqual(h.status()["phase"], "idle")

    async def test_a_place_changed_here_before_a_later_edit_in_the_cloud_ends_as_the_cloud_has_it(self):
        h = self.h
        theirs = h.server.put_memory("Report due Friday.", at=real(-7200))
        h.sign_in()
        await h.synced()

        self.service.move(P, theirs, {"toProjectId": "PROJ-1", "kind": "CORE"})
        h.server.edit_memory(theirs, "Report due Tuesday.", at=real(60))
        await h.client.sync_now()
        await h.synced()

        there, here = h.server.memories[theirs], self.service.list(P)
        self.assertEqual((there["text"], there["placements"]), ("Report due Tuesday.", [{"projectId": None, "kind": "CORE"}]))
        self.assertEqual({(m["text"], str(m["placements"])) for m in here}, {(there["text"], str(there["placements"]))})
        self.assertIn("MOVED", {c["type"] for c in self.service.detail(P, theirs)["changes"]}, "the beaten move stays in the history")

    async def test_a_delete_crosses_either_way_and_an_edit_of_a_memory_the_cloud_deleted_is_dropped(self):
        h = self.h
        gone_here = h.server.put_memory("A", at=real(-7200))
        gone_there = h.server.put_memory("B", at=real(-7100))
        edited_late = h.server.put_memory("C", at=real(-7000))
        h.sign_in()
        await h.synced()
        self.assertEqual(self.texts(), ["A", "B", "C"])

        self.service.delete(P, gone_here)
        h.server.delete_memory(gone_there, at=real(60))
        self.service.edit(P, edited_late, {"text": "C, edited here", "baseVersion": 1})
        h.server.delete_memory(edited_late, at=real(120))
        with self.assertLogs("hosts.mac.sync.rows", level="INFO") as logs:
            await h.client.sync_now()
            await h.synced()

        self.assertEqual(sorted(h.server.memories), [], "the cloud lost A to our delete and B, C to its own")
        self.assertEqual(self.texts(), [], "B and C are gone here with the pulled deletes, A with ours")
        self.assertEqual([o["op"] for o in self.ops() if o["target"] == gone_here], ["DELETE"])
        self.assertEqual([(o["op"], o.get("syncOrigin")) for o in self.ops() if o["target"] == gone_there], [("DELETE", "cloud")])
        self.assertIn({"table": "memoryOps", "code": "SYNC_BAD_ROW"},
                      [{"table": r["table"], "code": r["code"]} for r in h.server.refusals], "the edit found no memory there")
        self.assertTrue(any("table=memoryOps code=SYNC_BAD_ROW" in line for line in logs.output))
        self.assertEqual(h.status()["phase"], "idle", "a refused operation is no failure of the run")

        await h.client.sync_now()
        await h.synced()
        self.assertEqual([r["code"] for r in h.server.refusals].count("SYNC_BAD_ROW"), 1, "the refused operation never goes again")

    async def test_this_macs_memories_never_go(self):
        h = self.h
        self.service.create("local", {"text": "Only here", "kind": "CORE"})
        h.sign_in()
        await h.synced()
        await h.client.sync_now()
        await h.synced()

        self.assertEqual(self.memory_pushes(), [])
        self.assertEqual(h.server.memories, {})
        self.assertEqual(self.texts("local"), ["Only here"])


if __name__ == "__main__":
    unittest.main()
