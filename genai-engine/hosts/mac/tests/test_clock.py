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

    def test_a_host_that_installs_none_goes_by_its_own_clock(self):
        self.assertIsNone(ports.installed("clock"))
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
