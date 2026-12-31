"""A change to what the cloud already has reaches it (UA-848), whatever happened there meanwhile, and
costs neither side a change of its own: a chat's pin, project and title, and an instruction whose part
changed too. The fake cloud drops what isn't later than its own, as the proxy does. The whole module runs
in the sidecar's sandbox. Run with `python -m unittest hosts.mac.tests.test_sync_changes`."""
import contextlib
import json
import unittest

from hosts.mac.sync import rows
from hosts.mac.sync.engine import DEBOUNCE_MS
from hosts.mac.sync.rows import CLOUD_COPY
from hosts.mac.tests import sandbox
from hosts.mac.tests.fake_sync_server import iso
from hosts.mac.tests.test_sync import P
from hosts.mac.tests.test_sync_edits import PULL, PUSH, Harness
from hosts.mac.tests.test_sync_items import part_block, text

load_tests = sandbox.whole_module(__name__)

HOUR = 3600
SPACES = ("chat", "build")


class ChangesHarness(Harness):
    """One of the account's Macs, with the page's own actions on a chat."""

    def __init__(self, test, **kw):
        super().__init__(test, **kw)
        from turn_semantics import turn

        real = turn.now_iso
        turn.now_iso = lambda: iso(self.clock.now)
        test.addCleanup(setattr, turn, "now_iso", real)

    def project(self, name: str = "Site", *, space: str = "chat") -> str:
        from items import projects

        return projects.create(self.storage, P, {"name": name, "space": space})["projectId"]

    def of(self, space: str, title, **extra) -> str:
        return self.conversation(title, **({"space": "build"} if space == "build" else {}), **extra)

    def pin(self, chat: str) -> None:
        self._conversations().pin(self.storage, P, chat)

    def unpin(self, chat: str) -> None:
        self._conversations().unpin(self.storage, P, chat)

    def move(self, chat: str, project) -> None:
        if project is None:
            self._conversations().unassign_project(self.storage, P, chat)
        else:
            self._conversations().assign_project(self.storage, P, chat, project)

    def title(self, chat: str, title: str) -> None:
        self._conversations().title(self.storage, P, {"conversationId": chat, "prompt": title})

    def open(self, chat: str) -> None:
        self._conversations().mark_read(self.storage, P, chat)

    def turn(self, chat: str, prompt: str, reply: str) -> None:
        from turn_semantics.turn import PortTurnStore

        turns = PortTurnStore(self.storage)
        asked = self.message(chat, "user", prompt, sequence=len(self.messages(chat)) + 1)
        turns.touch_conversation(P, chat, set(), replied=False)
        self.message(chat, "assistant", reply, previous=asked, sequence=len(self.messages(chat)) + 1)
        turns.touch_conversation(P, chat, set(), replied=True)
        self.open(chat)

    @staticmethod
    def _conversations():
        from items import conversations

        return conversations

    def listed(self, space: str) -> list[str]:
        """The titles as the page lists them here."""
        return [c["title"] for c in self._conversations().listing(self.storage, P, space=space)["conversations"]]

    def listed_there(self, space: str) -> list[str]:
        """And as the website does: by what last happened in them."""
        chats = [r for r in self.server.conversations.values() if r["space"] == space and not r.get("deletedAt")]
        return [r["title"] for r in sorted(chats, key=lambda r: (r["activityAt"], r["id"]), reverse=True)]

    def there(self, chat: str) -> dict:
        return self.server.conversations[chat]

    def unread_there(self, chat: str) -> bool:
        return self._conversations().is_unread(self.there(chat))

    def said_there(self, chat: str) -> list[str]:
        return [m["text"] for m in self.server.messages.values() if m["conversationId"] == chat]

    def versions_there(self, instruction: str) -> list[str]:
        return [v["instruction"] for v in self.server.instructions[instruction]["versions"]]


FIELDS = ("title", "projectId", "pinnedAt")
# What a person does to a chat here: (what it was like before, the action, the fields it changes to what).
ACTIONS = {
    "pin": (lambda h, project: {}, lambda h, chat, project: h.pin(chat), lambda h, project: {"pinnedAt": h.stamp()}),
    "unpin": (lambda h, project: {"pinnedAt": h.stamp()}, lambda h, chat, project: h.unpin(chat), lambda h, project: {"pinnedAt": None}),
    "into a project": (lambda h, project: {}, lambda h, chat, project: h.move(chat, project), lambda h, project: {"projectId": project}),
    "out of its project": (lambda h, project: {"projectId": project}, lambda h, chat, project: h.move(chat, None), lambda h, project: {"projectId": None}),
    "title": (lambda h, project: {"title": None}, lambda h, chat, project: h.title(chat, "A title"), lambda h, project: {"title": "A title"}),
}


class ChangesTest(unittest.IsolatedAsyncioTestCase):
    @contextlib.asynccontextmanager
    async def mac(self, **kw):
        h = ChangesHarness(self, **kw)
        try:
            h.sign_in()
            await h.synced()
            yield h
        finally:
            await h.client.stop()

    async def settled(self, *macs: Harness) -> None:
        """Nothing is left to go up, and two more syncs of each Mac bring nothing up."""
        for h in macs:
            self.assertEqual(h.state.pending_count(P), 0)
        pushes = len(macs[0].server.pushes)
        for _ in range(2):
            for h in macs:
                await h.synced_now()
        self.assertEqual([sorted(p) for p in macs[0].server.pushes[pushes:]], [])

    def same(self, h: ChangesHarness, chat: str, **fields) -> None:
        """Here and in the cloud: these, and for the rest what is on either side."""
        here, there = ({name: row.get(name) for name in FIELDS} for row in (h.row(chat), h.there(chat)))
        self.assertEqual(here, there)
        self.assertEqual({name: here[name] for name in fields}, fields)

    async def each(self, check) -> None:
        for space in SPACES:
            for name, action in ACTIONS.items():
                with self.subTest(name, space=space):
                    async with self.mac() as h:
                        project = h.project(space=space)
                        before, act, expected = action
                        chat = h.of(space, **{"title": "Mine", **before(h, project)})
                        await h.synced_now()
                        h.clock.now += HOUR
                        await check(h, space, chat, name, lambda: act(h, chat, project), lambda: expected(h, project))


class Chats(ChangesTest):
    async def test_each_change_reaches_the_cloud(self):
        async def check(h, space, chat, name, act, expected):
            act()
            changed = expected()
            await h.synced_now()
            self.same(h, chat, **changed)
            await self.settled(h)

        await self.each(check)

    async def test_and_neither_it_nor_the_turn_is_lost_when_the_chat_had_a_turn_on_the_website_since(self):
        async def check(h, space, chat, name, act, expected):
            act()
            changed = expected()
            h.clock.now += 60
            h.server.web_turn(chat, "asked there", "answered there")
            h.clock.now += 60
            await h.synced_now()
            self.same(h, chat, **changed)
            self.assertEqual((h.messages(chat), h.said_there(chat)), (["asked there", "answered there"],) * 2)
            self.assertEqual((h._conversations().is_unread(h.row(chat)), h.unread_there(chat)), (False, False))
            await self.settled(h)

        await self.each(check)

    async def test_it_moves_the_chat_in_the_lists_only_where_the_website_does_and_so_it_does_on_another_mac(self):
        moves = {("chat", "pin"), ("chat", "unpin"), ("chat", "title"), ("chat", "into a project"), ("build", "into a project")}

        async def check(h, space, chat, name, act, expected):
            for title in ("Later", "Latest"):
                h.of(space, title)
                await h.synced_now()
                h.clock.now += HOUR
            mine = "A title" if name == "title" else "Mine"
            moved, left = [mine, "Latest", "Later"], ["Latest", "Later", mine]
            act()
            self.assertEqual(h.listed(space), moved if (space, name) in moves else left)
            await h.synced_now()
            self.assertEqual(h.listed(space), moved if (space, name) in moves else left)
            # The proxy moves a Chat conversation up for whatever a Mac pushes of it, and a Build one for none of it.
            self.assertEqual(h.listed_there(space), moved if space == "chat" else left)
            async with self.mac(beside=h) as other:
                self.same(other, chat, **{k: v for k, v in h.row(chat).items() if k in FIELDS})
                self.assertEqual(other.listed(space), h.listed_there(space))

        await self.each(check)

    async def test_each_change_made_while_a_push_or_a_pull_is_under_way(self):
        async def check(h, space, chat, name, act, expected):
            for call in (PUSH, PULL):
                h.message(chat, "user", "on its way")
                done = {}

                def work():
                    act()
                    done.update(expected())

                await h.during(call, work)
                await h.timers.advance(DEBOUNCE_MS)
                self.same(h, chat, **done)
                await self.settled(h)

        await self.each(check)

    async def test_each_change_after_a_push_that_got_no_answer(self):
        async def check(h, space, chat, name, act, expected):
            new = h.of(space, "New", pinnedAt=h.stamp(), projectId=h.row(chat).get("projectId"))
            h.message(chat, "user", "on its way")
            h.server.lose_replies = 1
            await h.synced_now()
            self.assertEqual(h.status()["phase"], "offline")
            act()
            changed = expected()
            h.unpin(new)
            await h.synced_now()
            self.same(h, chat, **changed)
            self.same(h, new, pinnedAt=None)
            await self.settled(h)

        await self.each(check)

    async def test_each_change_with_a_clock_that_is_far_ahead(self):
        async def check(h, space, chat, name, act, expected):
            h.clock.now += HOUR
            act()
            changed = expected()
            h.clock.now -= HOUR
            real, h.client._clock = h.client._clock, lambda: h.clock.now + HOUR
            await h.synced_now()
            h.client._clock = real
            there = h.there(chat)
            self.assertEqual({k: v for k, v in there.items() if k in changed and k != "pinnedAt"}, {k: v for k, v in changed.items() if k != "pinnedAt"})
            self.assertEqual(bool(there["pinnedAt"]), bool(h.row(chat).get("pinnedAt")))
            h.clock.now += 60
            h.server.web_title(chat, "From the website")
            h.server.web_pin(chat, not there["pinnedAt"])
            await h.synced_now()
            self.same(h, chat, title="From the website")
            await self.settled(h)

        await self.each(check)

    async def test_a_turn_here_leaves_what_the_website_changed_and_is_read_there(self):
        for space in SPACES:
            with self.subTest(space):
                async with self.mac() as h:
                    chat, project = h.of(space, "Mine"), h.project(space=space)
                    await h.synced_now()
                    h.clock.now += HOUR
                    h.server.web_title(chat, "Renamed")
                    h.server.web_project(chat, project)
                    h.server.web_pin(chat)
                    pinned = h.stamp()
                    h.clock.now += HOUR
                    h.turn(chat, "asked here", "answered here")
                    then = h.stamp()
                    h.clock.now += 1
                    await h.synced_now()
                    self.same(h, chat, title="Renamed", projectId=project, pinnedAt=pinned)
                    self.assertEqual(h.said_there(chat), ["asked here", "answered here"])
                    self.assertFalse(h.unread_there(chat))
                    self.assertEqual([h.row(chat)["lastReplyAt"], h.row(chat)["lastReadAt"], h.there(chat)["lastReadAt"]], [then] * 3)
                    await self.settled(h)

    async def test_changes_to_different_things_on_both_sides_all_stay(self):
        for space in SPACES:
            with self.subTest(space):
                async with self.mac() as h:
                    first, second = h.project("One", space=space), h.project("Two", space=space)
                    chat, pinned = h.of(space, None, projectId=first), h.of(space, "Pinned", pinnedAt=h.stamp())
                    await h.synced_now()
                    h.clock.now += HOUR
                    h.title(chat, "A title")
                    h.move(pinned, second)
                    h.clock.now += HOUR
                    h.server.web_pin(chat)
                    at = h.stamp()
                    h.server.web_project(chat, second)
                    h.server.web_pin(pinned, False)
                    h.server.web_title(pinned, "Not pinned")
                    h.clock.now += HOUR
                    await h.synced_now()
                    self.same(h, chat, title="A title", projectId=second, pinnedAt=at)
                    self.same(h, pinned, title="Not pinned", projectId=second, pinnedAt=None)
                    await self.settled(h)

    async def test_of_two_changes_to_the_same_thing_the_later_stays(self):
        for space in SPACES:
            for here_last in (True, False):
                with self.subTest(space, here_last=here_last):
                    async with self.mac() as h:
                        first, second = h.project("One", space=space), h.project("Two", space=space)
                        chat, pinned = h.of(space, "Mine"), h.of(space, "Pinned", pinnedAt=h.stamp())
                        await h.synced_now()

                        def here():
                            h.move(chat, first)
                            h.unpin(pinned)
                            h.pin(pinned)

                        def on_the_website():
                            h.server.web_project(chat, second)
                            h.server.web_pin(pinned, False)

                        for change in (on_the_website, here) if here_last else (here, on_the_website):
                            h.clock.now += HOUR
                            change()
                        at = h.stamp()
                        h.clock.now += HOUR
                        await h.synced_now()
                        self.same(h, chat, projectId=first if here_last else second)
                        self.same(h, pinned, pinnedAt=at if here_last else None)
                        await self.settled(h)

    async def test_opening_a_chat_on_either_side_moves_it_on_neither(self):
        for space in SPACES:
            with self.subTest(space):
                async with self.mac() as h:
                    chat = h.of(space, "Mine")
                    await h.synced_now()
                    h.clock.now += 60
                    h.of(space, "Latest")
                    await h.synced_now()
                    h.clock.now += HOUR
                    h.open(chat)
                    pushes = len(h.server.pushes)
                    await h.synced_now()
                    self.assertEqual((len(h.server.pushes), h.state.pending_count(P)), (pushes, 0))
                    h.clock.now += HOUR
                    h.server.web_read(chat)
                    await h.synced_now()
                    self.assertEqual((h.listed(space), h.listed_there(space)), (["Latest", "Mine"],) * 2)
                    self.assertEqual(h.row(chat)["lastReadAt"], h.stamp())

    async def test_a_copy_of_the_chat_from_before_a_change_changes_nothing_when_it_comes_late(self):
        """The proxy reads a pull's Chat conversations from an index that may lag behind the last push."""
        async def check(h, space, chat, name, act, expected):
            before = dict(h.there(chat))
            act()
            changed = expected()
            await h.synced_now()
            late = {"conversations": [before], "pins": [{"id": chat, "space": space, "pinnedAt": before["pinnedAt"], "updatedAt": before["pinUpdatedAt"]}]}
            self.assertEqual(rows.apply_page(h.storage, h.state, P, late, h.state.begin())["conversations"], 0)
            self.same(h, chat, **changed)

        await self.each(check)

    async def test_a_new_chat_goes_up_at_the_time_it_has_here_and_a_changed_one_at_the_time_of_the_push(self):
        async with self.mac() as h:
            chat = h.of("build", "Old", at=-30 * 24 * HOUR, pinnedAt=h.stamp(-HOUR))
            at = h.row(chat)["updatedAt"]
            await h.synced_now()
            self.assertEqual((h.there(chat)["updatedAt"], h.there(chat)["pinUpdatedAt"], h.there(chat)["activityAt"]), (at, at, at))
            h.unpin(chat)
            h.clock.now += HOUR
            await h.synced_now()
            self.assertEqual((h.there(chat)["updatedAt"], h.there(chat)["pinUpdatedAt"], h.there(chat)["activityAt"]), (at, h.stamp(), at))
            self.assertEqual([sorted(p) for p in h.server.pushes[-1:]], [["pins"]], "only what differs")

    async def test_a_project_the_cloud_doesnt_have_isnt_sent_again_and_again(self):
        for space in SPACES:
            with self.subTest(space):
                async with self.mac() as h:
                    chat, project = h.of(space, "Mine"), h.project(space=space)
                    await h.synced_now()
                    h.clock.now += HOUR
                    h.server.projects[project]["deletedAt"] = h.stamp()
                    h.move(chat, project)
                    await h.synced_now()
                    self.assertIsNone(h.there(chat)["projectId"])
                    await self.settled(h)

    async def test_a_chat_refused_with_a_change_takes_what_the_website_changes_and_goes_up_once_it_changes_here(self):
        async with self.mac() as h:
            chat, project = h.of("build", None), h.project(space="build")
            await h.synced_now()
            h.clock.now += HOUR
            h.server.refuse[("conversations", chat)] = "SYNC_BAD_ROW"
            h.title(chat, "A title")
            await h.synced_now()
            h.clock.now += HOUR
            h.server.web_project(chat, project)
            await h.synced_now()
            self.assertEqual((h.row(chat)["title"], h.row(chat)["projectId"], h.there(chat)["title"]), ("A title", project, None))
            h.server.refuse.clear()
            h.pin(chat)
            await h.synced_now()
            self.same(h, chat, title="A title", projectId=project, pinnedAt=h.stamp())
            await self.settled(h)

    async def test_a_refused_change_the_website_makes_too_is_none_any_more(self):
        async with self.mac() as h:
            chat = h.of("build", None)
            await h.synced_now()
            h.clock.now += HOUR
            h.server.refuse[("conversations", chat)] = "SYNC_BAD_ROW"
            h.title(chat, "A title")
            await h.synced_now()
            self.assertEqual(list(h.state.marked(P)), [("Conversation", chat)])
            h.clock.now += HOUR
            h.server.web_title(chat, "A title")
            await h.synced_now()
            self.assertEqual(h.state.marked(P), {})

    async def test_what_the_cloud_has_of_a_chat_stays_out_of_what_the_page_and_a_fork_get(self):
        async with self.mac() as h:
            chat = h.of("build", "Mine")
            message = h.message(chat, "user", "hello")
            await h.synced_now()
            self.assertIn(CLOUD_COPY, h.row(chat))
            page = h._conversations()
            self.assertNotIn(CLOUD_COPY, str([page.listing(h.storage, P, space="build"), page.history(h.storage, P, chat)]))
            fork = page.fork(h.storage, P, chat, message)["conversationId"]
            self.assertNotIn(CLOUD_COPY, h.row(fork))
            await h.synced_now()
            self.same(h, fork, title="Forked Mine")


class Instructions(ChangesTest):
    async def shared(self, h: ChangesHarness, instructions: int = 1) -> tuple:
        """A part and the instructions that follow it, in the cloud: their ids there."""
        part = h.part("Style", "Be brief.")
        for number in range(instructions):
            h.instruction(f"Writer {number}", [text("Write."), part_block(part)])
        await h.synced_now()
        h.clock.now += HOUR
        return (h.part_ids()[0], *sorted(h.instruction_ids(), key=lambda i: h.latest_instruction(i)["name"]))

    def edit(self, h: ChangesHarness, instruction: str, words: str, part=None) -> None:
        from items import versions

        versions.commit(h.storage, P, "instructions", instruction, {
            "name": h.latest_instruction(instruction)["name"], "blocks": [text(words), *([part_block(part)] if part else [])]}, author_id=P, reason=versions.COMMITTED)

    def both(self, h: ChangesHarness, instruction: str) -> str:
        """What it says, here and in the cloud."""
        here, there = h.latest_instruction(instruction)["instructions"], h.server.text_of(instruction)
        self.assertEqual(here, there)
        return there

    async def test_a_part_and_its_instruction_both_edited_here_both_reach_the_cloud(self):
        for part_first in (True, False):
            with self.subTest(part_first=part_first):
                async with self.mac() as h:
                    part, instruction, other = await self.shared(h, 2)
                    steps = [lambda: h.commit_part(part, "Be kind."), lambda: self.edit(h, instruction, "Rewrite.", part)]
                    for step in steps if part_first else steps[::-1]:
                        step()
                        h.clock.now += 1
                    await h.synced_now()
                    self.assertEqual(self.both(h, instruction).split(), "Rewrite. Be kind.".split())
                    self.assertEqual(self.both(h, other).split(), "Write. Be kind.".split())
                    self.assertEqual([len(h.versions_there(i)) for i in (instruction, other)], [3, 2], "the part's rendering of each, and the edit")
                    await self.settled(h)
                    self.assertEqual([len(h.versions_there(i)) for i in (instruction, other)], [3, 2])

    async def test_a_changed_part_alone_sends_no_instruction(self):
        async with self.mac() as h:
            part, *instructions = await self.shared(h, 3)
            pushes = len(h.server.pushes)
            h.commit_part(part, "Be kind.")
            await h.synced_now()
            self.assertEqual([sorted(p) for p in h.server.pushes[pushes:]], [["parts"]])
            for instruction in instructions:
                self.assertEqual(self.both(h, instruction).split(), "Write. Be kind.".split())
                self.assertEqual(len(h.versions_there(instruction)), 2)
                self.assertEqual(h.latest_instruction(instruction)["version"], 2)
            await self.settled(h)

    async def test_an_instruction_edited_here_before_its_part_changed_on_the_website(self):
        async with self.mac() as h:
            part, instruction = await self.shared(h)
            self.edit(h, instruction, "Rewrite.", part)
            h.clock.now += HOUR
            h.server.put_part(id=part, name="Style", text="Be kind.")
            h.clock.now += HOUR
            await h.synced_now()
            self.assertEqual(self.both(h, instruction).split(), "Rewrite. Be kind.".split())
            self.assertEqual(len(h.versions_there(instruction)), 3)
            await self.settled(h)

    async def test_of_two_edits_of_the_instruction_the_later_stays_and_a_part_changed_here_counts_for_neither(self):
        for here_last in (True, False, None):
            with self.subTest(here_last=here_last):
                async with self.mac() as h:
                    part, instruction = await self.shared(h)
                    steps = [lambda: h.server.put_instruction(id=instruction, name="Writer 0", blocks=[text("From the website."), part_block(part)])]
                    if here_last is not None:
                        steps.insert(0 if here_last is False else 1, lambda: self.edit(h, instruction, "From here.", part))
                    for step in steps:
                        step()
                        h.clock.now += HOUR
                    h.commit_part(part, "Be kind.")
                    if here_last is False:
                        # The part's rendering here is later than the website's edit, and is no edit.
                        self.assertGreater(h.latest_instruction(instruction)["updatedAt"], h.server.instructions[instruction]["updatedAt"])
                    h.clock.now += 1
                    await h.synced_now()
                    self.assertEqual(self.both(h, instruction).split(), ("From here." if here_last else "From the website.").split() + ["Be", "kind."])
                    await self.settled(h)

    async def test_an_edit_on_the_website_counts_from_when_it_was_made_and_not_from_its_parts_change(self):
        for here_last in (True, False):
            with self.subTest(here_last=here_last):
                async with self.mac() as h:
                    part, instruction = await self.shared(h)
                    steps = [lambda: h.server.put_instruction(id=instruction, name="Writer 0", blocks=[text("From the website."), part_block(part)]),
                             lambda: self.edit(h, instruction, "From here.", part)]
                    for step in steps if here_last else steps[::-1]:
                        step()
                        h.clock.now += HOUR
                    h.server.put_part(id=part, name="Style", text="Be kind.")
                    h.clock.now += HOUR
                    await h.synced_now()
                    self.assertEqual(self.both(h, instruction).split(), ("From here." if here_last else "From the website.").split() + ["Be", "kind."])
                    await self.settled(h)

    async def test_an_edit_made_here_outlives_the_deletion_of_its_part_on_the_website(self):
        for here_last in (True, False):
            with self.subTest(here_last=here_last):
                async with self.mac() as h:
                    part, instruction = await self.shared(h)
                    steps = [lambda: self.edit(h, instruction, "From here.", part), lambda: h.server.web_delete_part(part)]
                    for step in steps[::-1] if here_last else steps:
                        step()
                        h.clock.now += HOUR
                    await h.synced_now()
                    h.clock.now += 60
                    await h.synced_now()
                    self.assertEqual(self.both(h, instruction).split(), "From here. Be brief.".split())
                    self.assertEqual((h.latest_part(part), [b["type"] for b in json.loads(h.latest_instruction(instruction)["blocks"])]), (None, ["text", "text"]))
                    await self.settled(h)

    async def test_an_edit_the_cloud_sends_back_stays_when_the_pull_brings_what_its_part_made_of_it(self):
        async with self.mac() as h:
            part, instruction = await self.shared(h)
            self.edit(h, instruction, "From here.", part)
            h.clock.now += HOUR
            push = h.server._apply_push

            def overtaken(body, *args):
                h.server.refuse[("instructions", instruction)] = "VERSION_DRAFT_CHANGED"
                reply = push(body, *args)
                h.server.put_part(id=part, name="Style", text="Be kind.")
                h.server.refuse.clear()
                h.server._apply_push = push
                h.clock.now += 1
                return reply

            h.server._apply_push = overtaken
            await h.synced_now()
            self.assertEqual([r["code"] for r in h.server.refusals], ["VERSION_DRAFT_CHANGED"])
            await h.synced_now()
            self.assertEqual(self.both(h, instruction).split(), "From here. Be kind.".split())
            await self.settled(h)

    async def test_an_edit_and_its_parts_change_written_while_a_push_is_under_way_go_up_with_a_time_the_cloud_takes(self):
        """The Mac's clock is behind the server's, which stamps what it takes with its own."""
        async with self.mac() as h:
            part, instruction = await self.shared(h)
            h.server.clock = lambda: h.clock.now + 60
            self.edit(h, instruction, "First.", part)
            push = h.server._apply_push

            def meanwhile(body, *args):
                reply = push(body, *args)
                h.server._apply_push = push
                h.clock.now += 1
                self.edit(h, instruction, "Second.", part)
                h.commit_part(part, "Be kind.")
                return reply

            h.server._apply_push = meanwhile
            await h.synced_now()
            h.clock.now += HOUR
            await h.synced_now()
            self.assertEqual(self.both(h, instruction).split(), "Second. Be kind.".split())
            await self.settled(h)

    async def test_two_macs_that_change_a_part_and_its_instruction_come_to_rest(self):
        # An item's time there is when the cloud took it: of edits that no sync parted, the first one up stays.
        for synced_between, stays in ((True, "From the second. Be quick."), (False, "From the first. Be kind.")):
            with self.subTest(synced_between=synced_between):
                async with self.mac() as h:
                    part, instruction = await self.shared(h)
                    async with self.mac(beside=h) as other:
                        self.assertEqual(other.latest_instruction(instruction)["instructions"], h.latest_instruction(instruction)["instructions"])
                        h.commit_part(part, "Be kind.")
                        self.edit(h, instruction, "From the first.", part)
                        h.clock.now += 60
                        if synced_between:
                            await h.synced_now()
                            h.clock.now += 60
                        other.commit_part(part, "Be quick.")
                        self.edit(other, instruction, "From the second.", part)
                        h.clock.now += 60
                        for mac in (h, other, h):
                            await mac.synced_now()
                        self.assertEqual((self.both(h, instruction).split(), self.both(other, instruction).split()), (stays.split(),) * 2)
                        versions = h.versions_there(instruction)
                        await self.settled(h, other)
                        self.assertEqual(h.versions_there(instruction), versions)

    async def test_a_part_goes_only_after_the_instruction_that_no_longer_places_it(self):
        from items import parts

        async with self.mac() as h:
            part, _ = await self.shared(h)
            theirs = h.server.put_instruction(name="Theirs", blocks=[text("Write."), part_block(part)], creator="someone", role="EDIT")["id"]
            await h.synced_now()
            h.clock.now += HOUR
            self.edit(h, theirs, "Without the part.")
            for own in h.instruction_ids():
                if own != theirs:
                    self.edit(h, own, "Without it too.")
            parts.delete(h.storage, P, part)
            await h.synced_now()
            self.assertEqual([r for r in h.server.refusals], [])
            self.assertTrue(h.server.parts[part].get("deletedAt"))
            self.assertEqual((self.both(h, theirs), h.latest_part(part)), ("Without the part.", None))
            await self.settled(h)

    async def test_an_edit_that_got_no_answer_and_the_part_after_it(self):
        async with self.mac() as h:
            part, instruction = await self.shared(h)
            self.edit(h, instruction, "First.", part)
            h.server.lose_replies = 1
            await h.synced_now()
            h.clock.now += 60
            h.commit_part(part, "Be kind.")
            self.edit(h, instruction, "Second.", part)
            h.clock.now += 60
            await h.synced_now()
            await h.synced_now()
            self.assertEqual(self.both(h, instruction).split(), "Second. Be kind.".split())
            await self.settled(h)
