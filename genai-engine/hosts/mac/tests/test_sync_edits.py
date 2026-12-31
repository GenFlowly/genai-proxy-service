"""What a person writes while a sync is under way stays and goes up (UA-844): during the push that
carries the row and during the pull, for each kind of row, with a clock that stands still too, and with
an answer that gives the row a time of the cloud's; and an edit goes up although this Mac's clock is behind
the cloud's, or ahead of it. The fake cloud stamps parts, instructions and agents with its own time and
drops a push that isn't later, as the proxy does. The whole module runs in the sidecar's sandbox. Run with `python -m unittest hosts.mac.tests.test_sync_edits`."""
import asyncio
import contextlib
import threading
import time
import unittest
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Callable, Optional
from unittest import mock

from hosts.mac import memory
from hosts.mac.sync import only_here
from hosts.mac.sync import state as sync_state
from hosts.mac.sync.engine import DEBOUNCE_MS, SyncClient
from hosts.mac.sync.rows import build_batch
from hosts.mac.tests import sandbox
from hosts.mac.sync.state import iso
from hosts.mac.tests.test_sync import NOW, P, THEIRS, new_id
from hosts.mac.tests.test_sync_items import ItemsHarness, text
from hosts.mac.tests.test_sync_settings import SPEC, SettingsHarness, operation
from ports.storage import TABLE_KEYS

load_tests = sandbox.whole_module(__name__)

PUSH, PULL = "POST /api/v1/sync/build", "GET /api/v1/sync/build"
MCP = "https://mcp.example/mcp"


class Harness(ItemsHarness, SettingsHarness):
    """The items' and the settings' rows on one Mac."""

    async def during(self, call: str, *work: Callable[[], object], wait: float = 1.0) -> None:
        """One sync, with each of `work` done while its next `call` is on its way, a moment apart; the cloud answers a moment later."""
        started, go_on = self.cloud.hold(P, call)
        run = asyncio.ensure_future(self.client.sync_now())
        assert await asyncio.to_thread(started.wait, 15)
        for step in work:
            self.clock.now += wait
            step()
        self.clock.now += wait
        go_on.set()
        await run
        await self.settle()

    async def started_again(self) -> None:
        """The app quits and opens on the same file."""
        await self.client.stop()
        self.client = SyncClient(storage=self.storage, state=self.state, app=self.sink, clock=self.clock, scheduler=self.timers)
        self.storage._markers[:] = [self.client.changed]
        self.sign_in()
        await self.synced()

    async def synced_now(self) -> None:
        await self.client.sync_now()
        await self.settle()

    def by_client_id(self, rows: dict, item_id: str) -> dict:
        return next((r for r in rows.values() if item_id in (r["id"], r.get("clientId"))), {})


def marks_by(clock: Callable[[], float]):
    """The marks go by this clock instead of the Mac's."""
    return mock.patch.object(sync_state, "time", SimpleNamespace(time=clock))


@dataclass
class Kind:
    """One kind of row, as the page writes it: `edit(h, id, value)` changes what `here` and `there` read of it."""
    make: Callable[[Harness, str], str]
    edit: Callable[[Harness, str, str], object]
    here: Callable[[Harness, str], Optional[str]]
    there: Callable[[Harness, str], Optional[str]]
    delete: Callable[[Harness, str], object]


def _items(module: str):
    import importlib

    return importlib.import_module(f"items.{module}")


def _commit(type_: str, table: str, snapshot: Callable[[str], dict]):
    def edit(h: Harness, item_id: str, value: str):
        _items("versions").commit(h.storage, P, type_, _here_id(h, item_id, table), snapshot(value), author_id=P, reason="COMMITTED")
    return edit


def _here_id(h: Harness, item_id: str, table: str) -> str:
    """The id the item has on this Mac now: its own, or the server's once it took that."""
    store = {"Parts": h.server.parts, "Instructions": h.server.instructions, "CustomerGraphs": h.server.agents}[table]
    held = [r for r in h.storage.query(P, table) if (r.get("partId") or r.get("instructionId") or r.get("graphId")) == item_id]
    return item_id if held else h.by_client_id(store, item_id).get("id", item_id)


def _latest(module: str, table: str, field: str):
    def here(h: Harness, item_id: str):
        return (_items(module).latest_row(h.storage, P, _here_id(h, item_id, table)) or {}).get(field)
    return here


def _version_there(store: str, value: Callable[[dict], str]):
    def there(h: Harness, item_id: str):
        item = h.by_client_id(getattr(h.server, store), item_id)
        return value(item["versions"][-1]) if item and not item.get("deletedAt") else None
    return there


def _agent_row(h: Harness, item_id: str) -> dict:
    return h.storage.get_item(P, "CustomerGraphs", {"graphId": _here_id(h, item_id, "CustomerGraphs")}) or {}


def _live(rows: dict, item_id: str) -> dict:
    row = rows.get(item_id) or {}
    return {} if row.get("deletedAt") else row


CHAT = Kind(make=lambda h, value: h.conversation(value),
            edit=lambda h, i, value: h.edit(i, title=value),
            here=lambda h, i: (h.row(i) or {}).get("title"),
            there=lambda h, i: _live(h.server.conversations, i).get("title"),
            delete=lambda h, i: h.delete(i))
PROJECT = Kind(make=lambda h, value: h.project(value),
               edit=lambda h, i, value: _items("projects").rename(h.storage, P, i, {"name": value}),
               here=lambda h, i: (h.storage.get_item(P, "CustomerProjects", {"projectId": i}) or {}).get("name"),
               there=lambda h, i: _live(h.server.projects, i).get("name"),
               delete=lambda h, i: _items("projects").delete(h.storage, P, i))
PART = Kind(make=lambda h, value: h.part("Citations", value),
            edit=_commit("parts", "Parts", lambda value: {"name": "Citations", "text": value}),
            here=_latest("parts", "Parts", "text"),
            there=_version_there("parts", lambda version: version["text"]),
            delete=lambda h, i: _items("parts").delete(h.storage, P, _here_id(h, i, "Parts")))
INSTRUCTION = Kind(make=lambda h, value: h.instruction("Analyst", [text(value)]),
                   edit=_commit("instructions", "Instructions", lambda value: {"name": "Analyst", "blocks": [text(value)]}),
                   here=_latest("instructions", "Instructions", "instructions"),
                   there=_version_there("instructions", lambda version: version["instruction"]),
                   delete=lambda h, i: _items("instructions").delete(h.storage, P, _here_id(h, i, "Instructions")))
AGENT = Kind(make=lambda h, value: h.agent(value),
             edit=lambda h, i, value: _items("agents").update_agent(h.storage, P, _here_id(h, i, "CustomerGraphs"), {"name": value}, author_id=P),
             here=lambda h, i: _agent_row(h, i).get("name"),
             there=lambda h, i: (h.by_client_id(h.server.agents, i).get("spec") or {}).get("name"),
             delete=lambda h, i: _items("agents").delete_agent(h.storage, P, _here_id(h, i, "CustomerGraphs")))
CONNECTOR = Kind(make=lambda h, value: h.mcp("tracker", MCP, label=value)["id"],
                 edit=lambda h, i, value: h.mcp("tracker", MCP, label=value),
                 here=lambda h, i: (h.connector(i) or {}).get("label"),
                 there=lambda h, i: (h.server.tools.get(i) or {}).get("label"),
                 delete=lambda h, i: _items("connectors").delete(h.storage, P, i))
SERVER = Kind(make=lambda h, value: h.mac_server(name=value)["id"],
              edit=lambda h, i, value: _items("mcp_servers").update(h.storage, P, i, {"name": value, "command": "npx", "args": ["@playwright/mcp"], "secretNames": ["TOKEN"]}),
              here=lambda h, i: (h.local_server(i) or {}).get("name"),
              there=lambda h, i: (h.server.local_servers.get(i) or {}).get("name"),
              delete=lambda h, i: _items("mcp_servers").delete(h.storage, P, i))


def _preference(level: str) -> str:
    return {"one": "read", "two": "edit", "three": "edit_and_run"}[level]


def _make_preference(h: Harness, value: str) -> str:
    project = h.project()
    h.preference("project", project, _preference(value))
    return project


PREFERENCE = Kind(make=_make_preference,
                  edit=lambda h, i, value: h.preference("project", i, _preference(value)),
                  here=lambda h, i: next((k for k in ("one", "two", "three") if (h.saved("project", i) or {}).get("level") == _preference(k)), None),
                  there=lambda h, i: next((k for k in ("one", "two", "three") if (h.server.preferences.get(f"project#{i}") or {}).get("level") == _preference(k)), None),
                  delete=lambda h, i: _items("coding_preferences").clear(h.storage, P, "project", i))

def _import(h: Harness, _item_id: str, value: str) -> str:
    """An API's connector, whose one operation says `value`."""
    return _items("connectors").import_openapi(h.storage, P, {"specUrl": SPEC, "operations": [{**operation(), "description": value}]})["connector"]["id"]


API = Kind(make=lambda h, value: _import(h, "", value),
           edit=_import,
           here=lambda h, i: next((r["description"] for r in h.storage.query(P, "CustomerTools") if r["name"] == "list_issues"), None),
           there=lambda h, i: (h.server.tools.get("list_issues") or {}).get("description"),
           delete=lambda h, i: _items("connectors").delete(h.storage, P, i))

KINDS = {"chat": CHAT, "project": PROJECT, "part": PART, "instruction": INSTRUCTION, "agent": AGENT,
         "connector": CONNECTOR, "Mac-run server": SERVER, "coding preference": PREFERENCE}
# An agent goes up once: after that it is the account's, which this Mac doesn't push.
CHANGED_AGAIN = {name: kind for name, kind in KINDS.items() if name != "agent"}


def website(h: Harness, kind: Kind, item_id: str) -> None:
    """The website changes the row now, by the cloud's clock."""
    at = h.server.now_iso()
    if kind is CHAT:
        h.server.put_conversation({**h.server.conversations[item_id], "title": "website", "updatedAt": at})
    elif kind is PROJECT:
        h.server.put_project({**h.server.projects[item_id], "name": "website", "updatedAt": at})
    elif kind is PART:
        h.server.put_part(id=h.by_client_id(h.server.parts, item_id)["id"], name="Citations", text="website")
    elif kind is INSTRUCTION:
        h.server.put_instruction(id=h.by_client_id(h.server.instructions, item_id)["id"], name="Analyst", blocks=[text("website")])
    elif kind is API:
        h.server.tools["list_issues"].update({"description": "website", "updatedAt": at})
    elif kind is CONNECTOR:
        h.server.put_mcp_connector(name=item_id, url=MCP, label="website", tools=[])
    elif kind is SERVER:
        h.server.put_local_server({**h.server.local_servers[item_id], "name": "website", "updatedAt": at})
    else:
        h.server.preferences[f"project#{item_id}"].update({"level": "edit_and_run", "updatedAt": at, "setAt": at})


class EditsTest(unittest.IsolatedAsyncioTestCase):
    async def each(self, kinds: dict, check, ahead: float = 0) -> None:
        """`check` for each kind, with the cloud's clock `ahead` of this Mac's by so many seconds."""
        for name, kind in kinds.items():
            with self.subTest(name, ahead=ahead):
                h = Harness(self)
                h.server.clock = lambda: h.clock.now + ahead
                try:
                    h.sign_in()
                    await h.synced()
                    await check(h, kind)
                finally:
                    await h.client.stop()

    async def on_both_sides(self, h: Harness, kind: Kind, item_id: str, value: Optional[str]) -> None:
        """Here and in the cloud, with nothing left to go up; and still so after two more syncs."""
        for _ in range(3):
            self.assertEqual((kind.here(h, item_id), kind.there(h, item_id)), (value, value))
            self.assertEqual(h.state.pending_count(P), 0)
            await h.synced_now()


class ByAClockThatIsWrong(EditsTest):
    """This Mac's clock three hours or five seconds behind the cloud's, or a minute ahead."""
    BEHIND = (3 * 3600, 5)

    async def test_an_edit_of_what_the_website_changed_goes_up(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            website(h, kind, item_id)
            await h.synced_now()
            h.clock.now += 1
            kind.edit(h, item_id, "two")
            self.assertEqual(only_here.count(h.storage, P), 1)
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "two")

        for ahead in self.BEHIND:
            await self.each(CHANGED_AGAIN, check, ahead)

    async def test_one_edit_after_the_other_goes_up(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            for value in ("two", "three", "one"):
                await h.synced_now()
                h.clock.now += 1
                kind.edit(h, item_id, value)
                await h.synced_now()
                await self.on_both_sides(h, kind, item_id, value)

        for ahead in self.BEHIND:
            await self.each(CHANGED_AGAIN, check, ahead)

    async def test_an_edit_goes_up_when_the_cloud_took_the_last_one_and_the_pull_after_it_failed(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            kind.edit(h, item_id, "two")
            await h.during(PULL, lambda: setattr(h.server, "failures", {"status": 503, "remaining": 1}))
            h.clock.now += 1
            kind.edit(h, item_id, "three")
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "three")

        for ahead in self.BEHIND:
            await self.each(CHANGED_AGAIN, check, ahead)

    async def test_an_edit_goes_up_when_the_answer_to_the_last_push_was_lost(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            kind.edit(h, item_id, "two")
            h.server.lose_replies = 1
            await h.synced_now()
            h.clock.now += 1
            kind.edit(h, item_id, "three")
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "three")

        for ahead in self.BEHIND:
            await self.each(CHANGED_AGAIN, check, ahead)

    async def test_a_connector_deleted_and_made_again_before_the_sync_goes_up(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            website(h, kind, item_id)
            await h.synced_now()
            h.clock.now += 1
            kind.delete(h, item_id)
            kind.edit(h, item_id, "two")
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "two")

        for ahead in self.BEHIND:
            await self.each({"connector": CONNECTOR, "connector of an API": API}, check, ahead)

    async def test_a_change_on_the_website_right_after_an_edit_here_comes_down(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            kind.edit(h, item_id, "two")
            await h.synced_now()
            h.clock.now += 1
            website(h, kind, item_id)
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "website")

        await self.each({"part": PART, "instruction": INSTRUCTION}, check, ahead=-60)

    async def test_no_kind_of_row_a_push_carries_goes_back_in_time(self):
        h = Harness(self)
        later, early = iso(NOW + 60), iso(NOW)
        for table in sync_state.PUSHED_TABLES:
            field = TABLE_KEYS[table]
            keys = (f"{table}-1#0000000001", f"{table}-1#0000000002") if table in sync_state.VERSIONED_TABLES else (f"{table}-1",) * 2
            for how, partition in (("put", P), ("updated", P), ("put by a pull", P), ("put", "System")):
                with self.subTest(table, how=how, partition=partition):
                    h.storage.put_item(partition, table, {field: keys[0], "updatedAt": later})
                    with sync_state.applying() if how == "put by a pull" else contextlib.nullcontext():
                        if how == "updated":
                            row = h.storage.update_item(partition, table, {field: keys[0]}, {"name": "two", "updatedAt": early})
                        else:
                            h.storage.put_item(partition, table, {field: keys[1], "name": "two", "updatedAt": early})
                            row = h.storage.get_item(partition, table, {field: keys[1]})
                    as_it_is = how == "put by a pull" or partition == "System"
                    self.assertEqual(row["updatedAt"], early if as_it_is else iso(NOW + 60.001))
                    for key in set(keys):
                        h.storage.delete_item(partition, table, {field: key})


class DuringThePush(EditsTest):
    async def test_an_edit_of_a_new_row_goes_up_too(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.during(PUSH, lambda: kind.edit(h, item_id, "two"))
            await self.on_both_sides(h, kind, item_id, "two")

        await self.each(KINDS, check)

    async def test_an_edit_of_a_row_the_cloud_has_goes_up_too_and_so_does_the_one_after(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            kind.edit(h, item_id, "two")
            await h.during(PUSH, lambda: kind.edit(h, item_id, "one"), lambda: kind.edit(h, item_id, "three"))
            # A chat or an instruction the cloud has goes up after the pull, so what is written during that push goes with the next run.
            await h.timers.advance(DEBOUNCE_MS)
            await self.on_both_sides(h, kind, item_id, "three")

        await self.each(CHANGED_AGAIN, check)

    async def test_an_edit_goes_up_when_no_time_passes(self):
        async def check(h, kind):
            with marks_by(h.clock):
                item_id = kind.make(h, "one")
                await h.during(PUSH, lambda: kind.edit(h, item_id, "two"), wait=0)
                await self.on_both_sides(h, kind, item_id, "two")

        await self.each(KINDS, check)

    async def test_an_edit_goes_up_when_the_clock_went_back(self):
        async def check(h, kind):
            with marks_by(h.clock):
                item_id = kind.make(h, "one")

                def edit():
                    h.clock.now -= 60
                    kind.edit(h, item_id, "two")
                    h.clock.now += 60

                await h.during(PUSH, edit)
                await self.on_both_sides(h, kind, item_id, "two")

        await self.each(KINDS, check)

    async def test_an_edit_stays_when_the_answer_gives_the_row_the_clouds_time(self):
        async def check(h, kind):
            respond = h.server.respond

            def later(*call):
                h.clock.now += 1
                return respond(*call)

            def an_hour_ahead(work):
                h.clock.now += 3600
                done = work()
                h.clock.now -= 3600
                return done

            h.server.respond = later
            item_id = an_hour_ahead(lambda: kind.make(h, "one"))
            await h.during(PUSH, lambda: an_hour_ahead(lambda: kind.edit(h, item_id, "two")))
            await self.on_both_sides(h, kind, item_id, "two")

        await self.each(KINDS, check)

    async def test_the_clouds_time_is_for_the_row_that_was_sent_not_for_one_written_again_since(self):
        """Seen before the pull, which fails here: the row has the time of its edit."""
        tables = {"chat": "Conversation", "project": "CustomerProjects", "connector": "CustomerTools",
                  "Mac-run server": "CustomerLocalMcpServers", "coding preference": "CodingPreferences"}

        async def check(h, kind):
            table = next(tables[name] for name, k in KINDS.items() if k is kind)

            def times():
                return [row["updatedAt"] for row in h.storage.query(P, table)]

            def edit():
                h.clock.now += 3600
                kind.edit(h, item_id, "two")
                h.clock.now -= 3600
                edited.append(times())

            edited, respond = [], h.server.respond
            h.server.respond = lambda method, *rest: (500, {"code": "INTERNAL"}) if method == "GET" else respond(method, *rest)
            h.clock.now += 3600
            item_id = kind.make(h, "one")
            h.clock.now -= 3600
            await h.during(PUSH, edit)
            self.assertEqual([times()], edited)

        await self.each({name: KINDS[name] for name in tables}, check)

    async def test_an_edit_goes_up_when_the_answer_to_the_push_is_lost(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            h.server.lose_replies = 1
            await h.during(PUSH, lambda: kind.edit(h, item_id, "two"))
            self.assertEqual((h.status()["phase"], h.state.pending_count(P) > 0), ("offline", True), "it still shows as waiting")
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "two")

        await self.each(KINDS, check)

    async def test_an_edit_waits_for_the_pull_across_a_failed_one_and_a_restart(self):
        async def check(h, kind):
            item_id, respond = kind.make(h, "one"), h.server.respond
            h.server.respond = lambda method, *rest: (500, {"code": "INTERNAL"}) if method == "GET" else respond(method, *rest)
            await h.during(PUSH, lambda: kind.edit(h, item_id, "two"))
            h.server.respond = respond
            self.assertEqual((h.status()["phase"], h.state.pending_count(P)), ("backoff", 1))
            self.assertEqual(kind.here(h, item_id), "two")
            kind.edit(h, item_id, "three")
            await h.started_again()
            await self.on_both_sides(h, kind, item_id, "three")

        await self.each(KINDS, check)

    async def test_a_row_deleted_meanwhile_is_deleted_in_the_cloud_too(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.during(PUSH, lambda: kind.delete(h, item_id))
            await self.on_both_sides(h, kind, item_id, None)

        await self.each(CHANGED_AGAIN, check)

    async def test_a_new_item_edited_during_its_push_and_deleted_during_the_pull_does_not_come_back(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            pulling, go_on = h.cloud.hold(P, PULL)
            pushed = asyncio.ensure_future(h.during(PUSH, lambda: kind.edit(h, item_id, "two")))
            self.assertTrue(await asyncio.to_thread(pulling.wait, 15))
            kind.delete(h, item_id)
            go_on.set()
            await pushed
            self.assertEqual((h.storage.query(P, "Parts"), h.storage.query(P, "Instructions"), h.storage.query(P, "CustomerGraphs")), ([], [], []))
            await h.synced_now()
            self.assertEqual((kind.here(h, item_id), h.state.pending_count(P)), (None, 0))
            if kind is not AGENT:
                self.assertIsNone(kind.there(h, item_id))

        await self.each({name: KINDS[name] for name in ("part", "instruction", "agent")}, check)

    async def test_an_agent_deleted_meanwhile_stays_away(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.during(PUSH, lambda: kind.delete(h, item_id))
            await h.synced_now()
            self.assertEqual((kind.here(h, item_id), h.state.pending_count(P)), (None, 0))

        await self.each({"agent": AGENT}, check)

    async def test_a_connector_the_cloud_renames_keeps_the_edit_and_the_deletion_made_meanwhile(self):
        for deleted in (False, True):
            with self.subTest(deleted=deleted):
                h = Harness(self)
                try:
                    h.server.put_mcp_connector(name="tracker", url="https://theirs.example/mcp", label="Theirs", tools=[])
                    kind = CONNECTOR
                    # Made before this Mac first heard of the account's own of that name.
                    kind.make(h, "one")
                    h.state.set(P, last_pull_at=h.stamp())
                    started, go_on = h.cloud.hold(P, PUSH)
                    h.sign_in()
                    self.assertTrue(await asyncio.to_thread(started.wait, 15))
                    h.clock.now += 1
                    kind.delete(h, "tracker") if deleted else kind.edit(h, "tracker", "two")
                    h.clock.now += 1
                    go_on.set()
                    await h.synced()
                    await h.synced_now()
                    self.assertEqual((h.server.tools["tracker"]["label"], h.connector("tracker")["label"]), ("Theirs", "Theirs"))
                    mine = None if deleted else "two"
                    self.assertEqual((kind.here(h, "tracker_2"), kind.there(h, "tracker_2")), (mine, mine))
                    self.assertEqual(h.state.pending_count(P), 0)
                finally:
                    await h.client.stop()


class DuringThePull(EditsTest):
    async def test_an_edit_stays_and_goes_up_whatever_the_cloud_says_meanwhile(self):
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            await h.during(PULL, lambda: kind.edit(h, item_id, "two"), lambda: website(h, kind, item_id))
            self.assertEqual(kind.here(h, item_id), "two")
            self.assertEqual(h.state.pending_count(P), 1, "it shows as waiting")
            await h.timers.advance(DEBOUNCE_MS)
            await self.on_both_sides(h, kind, item_id, "two")

        await self.each(CHANGED_AGAIN, check)

    async def test_an_edit_written_between_the_pulls_look_and_its_write_waits_for_it(self):
        """The pull compares a row and writes it in one write, so an edit is before all of it or after."""
        async def check(h, kind):
            item_id = kind.make(h, "one")
            await h.synced_now()
            h.clock.now += 1
            website(h, kind, item_id)
            h.clock.now += 1
            real, threads = h.storage.put_item, []
            # The edit comes from a thread with no loop of its own.
            h.timers.soon = lambda fn: None

            def put_item(account, table, item):
                if sync_state.is_applying() and not threads:
                    threads.append(threading.Thread(target=lambda: kind.edit(h, item_id, "two")))
                    threads[0].start()
                    threads[0].join(0.3)
                real(account, table, item)

            with mock.patch.object(h.storage, "put_item", put_item):
                await h.synced_now()
            threads[0].join()
            self.assertEqual((kind.here(h, item_id), h.state.pending_count(P)), ("two", 1))
            await h.synced_now()
            await self.on_both_sides(h, kind, item_id, "two")

        await self.each(CHANGED_AGAIN, check)

    async def test_a_pull_and_a_commit_do_not_wait_for_each_other(self):
        """A commit takes the item layer's lock and then the file; so does a pull that commits."""
        h = Harness(self)
        self.addAsyncCleanup(h.client.stop)
        h.sign_in()
        await h.synced()
        h.agent("one")
        await h.synced_now()
        h.server.put_agent({"spec": {**next(iter(h.server.agents.values()))["spec"], "name": "website"}})
        locked, begun = threading.Event(), threading.Event()
        real = h.database.write

        def commit():
            with _items("versions")._LOCK:
                locked.set()
                begun.wait(1)
                h.conversation("one")

        def write(fn):
            if sync_state.is_applying():
                begun.set()
            return real(fn)

        h.timers.soon = lambda fn: None
        person = threading.Thread(target=commit)
        person.start()
        locked.wait(5)
        with mock.patch.object(h.database, "write", write):
            before = time.monotonic()
            await h.synced_now()
            person.join()
        self.assertLess(time.monotonic() - before, 10)
        self.assertEqual(sorted(a["name"] for a in h.storage.query(P, "CustomerGraphs")), ["one", "website"])

    async def test_opening_a_chat_holds_nothing_against_what_another_device_changed(self):
        from items import conversations

        for call in (PUSH, PULL):
            with self.subTest(call):
                h = Harness(self)
                try:
                    h.sign_in()
                    await h.synced()
                    item_id, other = h.conversation("one"), h.conversation("other")
                    await h.synced_now()
                    h.clock.now += 1
                    h.edit(other, title="other two")
                    await h.during(call, lambda: h.server.put_conversation({**h.server.conversations[item_id], "title": "phone", "updatedAt": h.stamp()}),
                                   lambda: conversations.mark_read(h.storage, P, item_id))
                    await h.synced_now()
                    await self.on_both_sides(h, CHAT, item_id, "phone")
                finally:
                    await h.client.stop()


class Drafts(EditsTest):
    async def test_a_draft_saved_while_its_item_first_goes_up_or_comes_down_is_there_under_the_items_id(self):
        from items import versions

        kinds = {"parts": (PART, "Parts", "parts", {"name": "Citations", "text": "typing"}),
                 "instructions": (INSTRUCTION, "Instructions", "instructions", {"name": "Analyst", "blocks": [text("typing")]})}
        for type_, (kind, table, _store, snapshot) in kinds.items():
            for call in (PUSH, PULL):
                with self.subTest(type_, call=call):
                    h = Harness(self)
                    try:
                        h.sign_in()
                        await h.synced()
                        item_id = kind.make(h, "one")

                        def type_away():
                            versions.save_draft(h.storage, P, type_, _here_id(h, item_id, table), {"baseVersion": 1, "snapshot": snapshot})

                        await h.during(call, type_away)
                        await h.synced_now()
                        named = _here_id(h, item_id, table)
                        self.assertNotEqual(named, item_id, "the item has the server's id")
                        draft = versions.get_draft(h.storage, P, type_, named)
                        self.assertIn("typing", draft["snapshot"])
                        self.assertEqual(len([r for r in h.storage.query(P, versions.TABLE) if r["versionKey"].endswith("#DRAFT")]), 1)
                        self.assertEqual((kind.here(h, item_id), kind.there(h, item_id)), ("one", "one"), "a draft is no version yet")
                    finally:
                        await h.client.stop()


class Messages(EditsTest):
    async def test_a_message_written_again_meanwhile_is_pushed_again_and_one_added_goes_with_it(self):
        h = Harness(self)
        self.addAsyncCleanup(h.client.stop)
        h.sign_in()
        await h.synced()
        chat = h.conversation("Chat")
        first = h.message(chat, "user", "hi")
        row = h.storage.get_item(P, "Message", {"messageId": first})
        second = new_id()
        await h.during(PUSH, lambda: h.storage.put_item(P, "Message", {**row, "text": "hi there"}),
                       lambda: h.message(chat, "assistant", "hello", id=second, previous=first, sequence=1))
        sent = [m for push in h.server.pushes for m in push.get("messages", [])]
        self.assertEqual([(m["id"], m["text"]) for m in sent], [(first, "hi"), (first, "hi there"), (second, "hello")])
        self.assertEqual((h.state.pending_count(P), h.messages(chat)), (0, ["hi there", "hello"]))


class Memories(EditsTest):
    def setUp(self):
        self.h = Harness(self)
        self.service = memory.install(self.h.storage)
        self.addCleanup(memory.reset)
        self.addAsyncCleanup(self.h.client.stop)

    def edit(self, memory_id: str, new: str) -> None:
        row = self.service.rows.require(P, memory_id)
        self.service.edit(P, memory_id, {"text": new, "baseVersion": row["version"]})

    def texts(self, memory_id: str) -> tuple:
        return (self.service.rows.get(P, memory_id) or {}).get("text"), (self.h.server.memories.get(memory_id) or {}).get("text")

    async def test_an_edit_made_meanwhile_goes_up_when_no_time_passes_too(self):
        for call in (PUSH, PULL):
            for frozen in (False, True):
                with self.subTest(call, frozen=frozen):
                    h = self.h
                    h.sign_in()
                    await h.synced()
                    stamp = memory.now_iso()
                    with mock.patch.object(memory, "now_iso", (lambda: stamp) if frozen else memory.now_iso):
                        made = self.service.create(P, {"text": "one", "kind": "CORE"})["memoryId"]
                        await h.during(call, lambda: self.edit(made, "two"), lambda: self.edit(made, "three"))
                        await h.synced_now()
                        self.assertEqual(self.texts(made), ("three", "three"))
                        self.edit(made, "four")
                        await h.during(call, lambda: self.service.delete(P, made))
                        await h.synced_now()
                        self.assertEqual(self.texts(made), (None, None))


class Deletions(EditsTest):
    async def test_a_deletion_in_the_cloud_beats_an_edit_made_here_meanwhile(self):
        h = Harness(self)
        self.addAsyncCleanup(h.client.stop)
        h.sign_in()
        await h.synced()
        item_id = h.conversation("one")
        await h.synced_now()
        await h.during(PULL, lambda: h.edit(item_id, title="two"), lambda: h.server.delete_conversation(item_id))
        self.assertEqual((h.row(item_id), h.state.pending_count(P)), (None, 0))

    async def test_a_reply_that_ends_while_a_pulled_deletion_is_written_waits_for_all_of_it(self):
        """The chat and its messages go in one write: a reply is stored before it and goes too, or after it,
        when its chat is seen to be gone."""
        from turn_semantics.turn import PortTurnStore

        h = Harness(self)
        self.addAsyncCleanup(h.client.stop)
        h.sign_in()
        await h.synced()
        chat = h.conversation("one")
        h.message(chat, "user", "asked")
        await h.synced_now()
        h.server.delete_conversation(chat)
        h.timers.soon = lambda fn: None
        real, replies, meanwhile = h.storage.delete_item, [], []

        def reply():
            with contextlib.suppress(Exception):
                PortTurnStore(h.storage).put_message(P, {"messageId": new_id(), "conversationId": chat, "role": "assistant", "text": "answered", "sequence": 2})

        def delete_item(account, table, key):
            real(account, table, key)
            if table in ("Message", "Conversation"):
                if not replies:
                    replies.append(threading.Thread(target=reply))
                    replies[0].start()
                    replies[0].join(0.3)
                meanwhile.append((table, replies[0].is_alive()))

        with mock.patch.object(h.storage, "delete_item", delete_item):
            await h.client.sync_now()
        replies[0].join()
        self.assertEqual(meanwhile[:2], [("Message", True), ("Conversation", True)])
        self.assertEqual((h.row(chat), h.messages(chat)), (None, []))


class ARowMadeAnewAsTheBatchIsBuilt(EditsTest):
    async def test_keeps_its_mark(self):
        """The batch finds the row gone and is about to clear its mark; the row is back by then, with a mark of its own."""
        rows_of = {"chat": ("Conversation", lambda h: h.conversation("back", id=THEIRS), THEIRS),
                   "part": ("Parts", lambda h: h.storage.put_item(P, "Parts", {"partKey": f"{THEIRS}#0000000001", "partId": THEIRS, "version": 1}), THEIRS),
                   "Mac-run server": ("CustomerLocalMcpServers", lambda h: h.mac_server(THEIRS), THEIRS),
                   "coding preference": ("CodingPreferences", lambda h: h.preference("project", "p"), "project#p"),
                   "connector": ("CustomerTools", lambda h: h.mcp("tracker", MCP), "tracker")}
        for name, (table, again, pk) in rows_of.items():
            with self.subTest(name):
                h = Harness(self)
                if name == "coding preference":
                    h.storage.put_item(P, "CustomerProjects", {"projectId": "p", "name": "Site"})
                h.state.mark(P, table, pk)
                missing = []

                def once(real, nothing):
                    def read(account, of, *rest, **kw):
                        found = real(account, of, *rest, **kw)
                        if of == table and not found and not missing:
                            missing.append(of)
                            again(h)
                            return nothing
                        return found
                    return read

                h.timers.soon = lambda fn: None
                with mock.patch.object(h.storage, "get_item", once(h.storage.get_item, None)), \
                        mock.patch.object(h.storage, "query", once(h.storage.query, [])):
                    build_batch(h.storage, h.state, P, set(), 10 ** 6, 100, h.stamp(), False)
                self.assertEqual((missing, h.pending(table)), ([table], [pk]))


class Marks(unittest.TestCase):
    """The rule itself (state.py): a mark is cleared, refused or passed over only as the one that was read."""

    def setUp(self):
        self.h = Harness(self)
        self.state = self.h.state
        self.key = ("Conversation", THEIRS)

    def mark(self) -> int:
        self.state.mark(P, *self.key)
        return self.state.marked(P)[self.key]

    def test_every_mark_is_later_than_the_one_before_whatever_the_clock_says(self):
        for times in ([5e12] * 4, [5e12, 4e12, 3e12, 2e12]):
            clock = iter([t / 1000 for t in times])
            with marks_by(lambda: next(clock)):
                before, began, after = self.mark(), self.state.begin(), self.mark()
            self.assertTrue(before < began < after, times)

    def test_a_run_begins_after_the_marks_an_earlier_start_of_the_app_left(self):
        ahead = 9 * 10 ** 15
        self.state.mark(P, *self.key)
        self.h.database.conn().execute("UPDATE sync_marks SET marked_at = ?", (ahead,))
        began = self.state.begin()
        self.assertGreater(began, ahead)
        self.assertFalse(self.state.written_since(P, *self.key, began))
        self.mark()
        self.assertTrue(self.state.written_since(P, *self.key, began))

    def test_only_the_mark_that_was_read_is_cleared_or_refused(self):
        self.mark()
        read = self.state.marked(P)
        self.mark()
        self.state.unmark(P, [self.key], read)
        self.state.refuse(P, [self.key], "CODE", read)
        self.assertEqual(self.state.pending(P, "Conversation"), [THEIRS])
        self.state.unmark(P, [self.key], self.state.marked(P))
        self.state.refuse(P, [self.key], "CODE", read)
        self.assertEqual(self.state.marked(P), {}, "a mark that is gone isn't made again by a refusal")

    def test_a_row_and_its_mark_are_in_the_file_together_or_not_at_all(self):
        database, storage = self.h.database, self.h.storage
        heard = []
        storage.add_listener(lambda *change: heard.append(database.conn().in_transaction))

        def broken(_conn):
            self.h.conversation("lost", id=THEIRS)
            self.assertEqual(self.state.pending(P, "Conversation"), [THEIRS])
            raise RuntimeError("the write ends here")

        with self.assertRaises(RuntimeError):
            database.write(broken)
        self.assertEqual((self.h.row(THEIRS), self.state.marked(P), heard), (None, {}, []))
        self.h.conversation("kept", id=THEIRS)
        self.assertEqual((self.state.pending(P, "Conversation"), heard), ([THEIRS], [False]), "a listener hears it once others can read it")


if __name__ == "__main__":
    unittest.main()
