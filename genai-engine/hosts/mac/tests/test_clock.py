"""This Mac's clock may be wrong: what is written here is stamped in the cloud's time (hosts/mac/clock.py), so
the later of two changes stays whatever that clock says, also for one made offline. Against the fake sync
server and the harness's fake host, which says the difference as the app does. Run with
`python -m unittest hosts.mac.tests.test_clock`."""
import itertools
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import ports
from items import common

from hosts.mac import memory
from hosts.mac.clock import CloudClock, _steady
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import iso
from hosts.mac.sync import wire
from hosts.mac.tests.test_sync import P, Harness
from ports import clock

load_tests = sandbox.whole_module(__name__)

HOUR = 3600


class _Kept(dict):
    """The meta table."""

    def meta(self, key):
        return self.get(key)

    def set_meta(self, key, value):
        self[key] = value


class TheDifferenceTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.set_to, self.gone_by, self.kept = 1_000_000.0, 0.0, _Kept()
        self.clock = self.started()

    def started(self):
        return CloudClock(self.kept, wall=lambda: self.set_to + self.gone_by, steady=lambda: self.gone_by)

    async def test_the_last_difference_counts_until_another_is_heard_also_after_a_restart(self):
        self.assertEqual(self.clock.ahead_s(), 0)
        for off in (HOUR, -HOUR, 0):
            await self.clock.heard(off)
            self.gone_by += 86_400
            self.assertEqual((self.clock.ahead_s(), self.started().ahead_s()), (off, off))

    async def test_a_few_seconds_are_none_and_dont_move_one_that_is_known(self):
        for said, counts in ((3, 0), (-4, 0), (HOUR, HOUR), (HOUR + 3, HOUR), (HOUR - 4, HOUR), (6, 6), (2, 6), (0.5, 0), (4, 0)):
            await self.clock.heard(said)
            self.assertEqual(self.clock.ahead_s(), counts, said)

    async def test_a_clock_that_is_set_while_nothing_is_heard_changes_it_by_as_much(self):
        for off, set_by, counts in ((0, HOUR, -HOUR), (-HOUR, -HOUR, 0), (HOUR, 2, HOUR)):
            with self.subTest(off=off, set_by=set_by):
                await self.clock.heard(off)
                self.gone_by += 600
                self.set_to += set_by
                self.assertEqual(self.clock.ahead_s(), counts)
                await self.clock.heard(off - set_by)
                self.assertEqual(self.clock.ahead_s(), counts)

    async def test_one_that_cant_be_kept_counts_all_the_same(self):
        with patch.object(self.kept, "set_meta", side_effect=OSError):
            await self.clock.heard(HOUR)
        self.assertEqual(self.clock.ahead_s(), HOUR)

    def test_the_time_that_goes_by_is_read_in_the_sandbox(self):
        before = _steady()
        time.sleep(0.01)
        self.assertGreater(_steady(), before)

    async def test_a_clock_never_heard_is_not_known_and_a_right_one_heard_is_also_after_a_restart(self):
        self.assertFalse(self.clock.is_known())
        await self.clock.heard(0)
        self.assertTrue(self.clock.is_known() and self.started().is_known())

    def test_a_host_that_installs_none_goes_by_its_own_clock(self):
        self.assertIsNone(ports.installed("clock"))
        self.assertFalse(clock.is_the_clouds())
        self.assertAlmostEqual(clock.now().timestamp(), time.time(), delta=5)


class TheLaterChangeStaysTest(unittest.IsolatedAsyncioTestCase):
    """The harness's clock is the cloud's and the right one; this Mac's is off by an hour."""

    def mac(self, off: int) -> Harness:
        h = Harness(self)
        self.addAsyncCleanup(h.client.stop)

        def wall():
            return h.clock.now + off

        for where in (clock, memory):
            patched = patch.object(where, "time", SimpleNamespace(time=wall))
            patched.start()
            self.addCleanup(patched.stop)
        h.client._clock = wall
        h.cloud.ahead_s = lambda: -off
        ports.install("clock", CloudClock(h.database, wall=wall, steady=h.clock))
        return h

    async def synced(self, h: Harness) -> None:
        for _ in range(2):
            await h.client.sync_now()
            await h.settle()

    def project(self, h: Harness):
        from items import projects

        made = projects.create(h.storage, P, {"name": "one", "space": "build"})["projectId"]
        return (lambda name: projects.rename(h.storage, P, made, {"name": name}),
                lambda name: h.server.put_project({**h.server.projects[made], "name": name, "updatedAt": h.server.now_iso()}),
                lambda: (h.storage.get_item(P, projects.TABLE, {"projectId": made})["name"], h.server.projects[made]["name"]))

    def memory(self, h: Harness):
        service = memory.install(h.storage)
        self.addCleanup(memory.reset)
        made = service.create(P, {"text": "one", "kind": "CORE"})["memoryId"]

        def here(new):
            service.edit(P, made, {"text": new, "baseVersion": service.rows.require(P, made)["version"]})

        return here, lambda new: h.server.edit_memory(made, new), lambda: (service.rows.get(P, made)["text"], h.server.memories[made]["text"])

    def chat(self, h: Harness):
        made = h.conversation("one")

        def here(new):
            h.storage.update_item(P, "Conversation", {"conversationId": made}, {"title": new, "updatedAt": common.now_iso()})

        return here, lambda new: h.server.web_title(made, new), lambda: (h.row(made)["title"], h.server.conversations[made]["title"])

    async def test_of_two_changes_made_apart_the_later_one_stays_on_both_sides(self):
        for kind, off, last in itertools.product((self.project, self.memory, self.chat), (HOUR, -HOUR), ("here", "there")):
            with self.subTest(kind.__name__, off=off, last=last):
                h = self.mac(off)
                h.sign_in()
                await self.synced(h)
                here, there, both = kind(h)
                await self.synced(h)
                for name in ("there", "here") if last == "here" else ("here", "there"):
                    h.clock.now += 600
                    {"here": here, "there": there}[name](name)
                await self.synced(h)
                self.assertEqual(both(), (last, last))

    def items(self, h: Harness, kind: str):
        """An item of the account that both this Mac and others change: (change it here, in another place, what both hold)."""
        from items import instructions, parts, versions

        module, table = (parts, h.server.parts) if kind == "part" else (instructions, h.server.instructions)
        put = h.server.put_part if kind == "part" else h.server.put_instruction

        def fields(new):
            return {"name": "n", "text": new} if kind == "part" else {"name": "n", "blocks": [{"type": "text", "text": new}]}

        made = put(**fields("one"))["id"]

        def here(new):
            versions.commit(h.storage, P, f"{kind}s", made, fields(new), author_id=P, reason=versions.COMMITTED)

        def text(row):
            return row["text"] if kind == "part" else row["instructions"]

        def both():
            theirs = table[made]["versions"][-1]
            return text(module.latest_row(h.storage, P, made)), theirs["text"] if kind == "part" else theirs["instruction"]

        return made, table, here, lambda new: put(id=made, **fields(new)), both

    def push_of_another_mac(self, h: Harness, kind: str, item_id: str, new: str, at: float, cloud_times: bool = True):
        snapshot = {"name": "n", "text": new} if kind == "part" else {"name": "n", "blocks": [{"type": "text", "text": new}]}
        row = {"id": item_id, "updatedAt": iso(at), "name": "n", "snapshot": snapshot}
        h.server._apply_push({f"{kind}s": [row], **({"cloudTimes": True} if cloud_times else {})})

    async def test_two_macs_and_the_web_in_every_order_of_edits_and_arrivals_end_with_the_last_edit(self):
        for kind, off, edits, late in itertools.product(("part", "instruction"), (HOUR, -HOUR),
                                                        itertools.permutations(("here", "web", "other")), (True, False)):
            with self.subTest(kind, off=off, edits=edits, other_arrives_last=late):
                h = self.mac(off)
                h.sign_in()
                item_id, table, here, web, both = self.items(h, kind)
                await self.synced(h)
                other_at = None
                for name in edits:
                    h.clock.now += 600
                    if name == "other":
                        other_at = h.clock.now
                    else:
                        {"here": here, "web": web}[name](name)
                h.clock.now += 600
                if not late:
                    self.push_of_another_mac(h, kind, item_id, "other", other_at)
                await self.synced(h)
                if late:
                    h.clock.now += 600
                    self.push_of_another_mac(h, kind, item_id, "other", other_at)
                await self.synced(h)
                self.assertEqual(both(), (edits[-1], edits[-1]))
                pushes, versions = len(h.server.pushes), len(table[item_id]["versions"])
                h.clock.now += 600
                await self.synced(h)
                self.assertEqual((len(h.server.pushes), len(table[item_id]["versions"])), (pushes, versions), "nothing goes back and forth")

    async def test_all_of_the_first_run_goes_up_as_times_of_a_clock_not_yet_heard(self):
        from items import projects

        h = self.mac(HOUR)
        for n in range(3):
            projects.create(h.storage, P, {"name": f"p{n}", "space": "build"})
        with patch.object(wire, "MAX_ROWS_PER_TABLE", 1):
            h.sign_in()
            await self.synced(h)
            first = [push.get("cloudTimes") for push in h.server.pushes]
            projects.create(h.storage, P, {"name": "later", "space": "build"})
            await self.synced(h)
        self.assertEqual((len(first) > 1, set(first)), (True, {None}))
        self.assertEqual({push.get("cloudTimes") for push in h.server.pushes[len(first):]}, {True})

    async def test_a_row_says_when_it_was_written_in_the_clouds_time_and_the_last_sync_goes_by_this_macs(self):
        from items import projects

        for off in (HOUR, -HOUR):
            with self.subTest(off=off):
                h = self.mac(off)
                h.sign_in()
                await self.synced(h)
                self.project(h)
                here, *_ = self.chat(h)
                await self.synced(h)
                h.clock.now += 600
                here("two")
                await self.synced(h)
                (project,), (chat,) = h.storage.query(P, projects.TABLE), h.server.conversations.values()
                times = project["updatedAt"], chat["updatedAt"], h.state.get(P)["last_pull_at"]
                self.assertEqual([at[:19] for at in times], [iso(at)[:19] for at in (h.clock.now - 600, h.clock.now, h.clock.now + off)])


if __name__ == "__main__":
    unittest.main()
