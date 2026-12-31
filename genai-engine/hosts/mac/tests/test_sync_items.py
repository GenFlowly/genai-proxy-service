"""Parts, instructions and agents in the sync client (UA-630), behaviour by
behaviour as desktop-app/src/sync/items.test.ts had them: pushed in
dependency order with their id maps applied before anything naming them goes,
last writer wins both ways, tombstones, SYNC_UNKNOWN_PART requeued after the
next pull, the pinned clamp, SYNC_FORBIDDEN and PART_IN_USE, read-only parts
never pushed, the server's numbering after a sync, and the counts."""
import unittest
from unittest import mock

from hosts.mac.sync import items as sync_items
from hosts.mac.sync.engine import BACKOFF_MS
from hosts.mac.sync.state import iso
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, Harness

load_tests = sandbox.whole_module(__name__)

CODING = '{"agent":"codex","workspace":"repo","input_template":"{original_query}","output_key":"generated_response"}'
LIBRARY = "PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b"


def text(t: str) -> dict:
    return {"type": "text", "text": t}


def part_block(part_id: str, version=None) -> dict:
    return {"type": "part", "partId": part_id, "version": version}


class ItemsHarness(Harness):
    def __init__(self, test, **kw):
        super().__init__(test, **kw)
        # The item modules stamp rows with the wall clock; here they follow the test's clock, as the server does.
        from items import common

        real = common.now_iso
        common.now_iso = lambda: iso(self.clock.now)
        test.addCleanup(setattr, common, "now_iso", real)

    def part(self, name: str, part_text: str, partition: str = P) -> str:
        from items import parts

        return parts.create(self.storage, partition, {"name": name, "text": part_text})["id"]

    def instruction(self, name: str, blocks: list, partition: str = P) -> str:
        from items import instructions

        return instructions.create(self.storage, partition, {"instructionName": name, "blocks": blocks})["id"]

    def commit_part(self, part_id: str, part_text: str) -> int:
        from items import parts, versions

        return versions.commit(self.storage, P, "parts", part_id, {"name": parts.latest_row(self.storage, P, part_id)["name"], "text": part_text},
                               author_id=P, reason=versions.COMMITTED)["version"]

    def agent(self, name: str = "Fixer", partition: str = P) -> str:
        from items import agents

        body = {"name": name, "maxIterations": 3, "entryPoint": "a", "edges": '{"edges":[{"from":"a","to":"__end__"}]}',
                "nodes": [{"tempId": "a", "nodeType": "CODING_AGENT", "name": "Step", "config": CODING}]}
        return agents.create(self.storage, partition, body, author_id=partition)["graphId"]

    def delete_part_anyway(self, part_id: str) -> None:
        """The delete the page can't make (the part is placed, or someone else's): the rows go and the tombstone keeps a copy."""
        from items import common, parts, versions

        latest = parts.latest_row(self.storage, P, part_id)
        kept = {"row": latest, "followers": parts.followers_of(self.storage, P, part_id)}
        for r in parts.rows_of(self.storage, P, part_id):
            self.storage.delete_item(P, "Parts", {"partKey": r["partKey"]})
        versions.delete_all(self.storage, P, "parts", part_id)
        for f in kept["followers"]:
            parts.unplace(self.storage, P, part_id, f["instructionId"])
        common.tombstone(self.storage, P, "Parts", part_id, kept=kept)

    def latest_part(self, part_id: str):
        from items import parts

        return parts.latest_row(self.storage, P, part_id)

    def latest_instruction(self, instruction_id: str):
        from items import instructions

        return instructions.latest_row(self.storage, P, instruction_id)

    def part_ids(self) -> list[str]:
        return sorted({r["partId"] for r in self.storage.query(P, "Parts")})

    def instruction_ids(self) -> list[str]:
        return sorted({r["instructionId"] for r in self.storage.query(P, "Instructions")})

    def followers(self, part_id: str) -> list[str]:
        from items import parts

        return [f["instructionId"] for f in parts.followers_of(self.storage, P, part_id)]

    def part_versions(self, part_id: str) -> list[tuple]:
        from items import versions

        import json

        return sorted((int(v["version"]), v["reason"], json.loads(v["snapshot"])["text"]) for v in versions.versions_of(self.storage, P, "parts", part_id))

    def pushed_tables(self) -> list[list[str]]:
        return [sorted(p.keys()) for p in self.server.pushes]


class ItemsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = ItemsHarness(self)

    async def asyncTearDown(self):
        await self.h.client.stop()


class PartsAndInstructions(ItemsTest):
    async def test_pushes_parts_alone_then_instructions_alone_with_the_servers_part_ids_then_the_rest_with_the_servers_instruction_id(self):
        h = self.h
        cite = h.part("Citations", "Cite sources.")
        ins = h.instruction("Analyst", [text("You are an analyst."), part_block(cite)])
        conversation = h.conversation("With it")
        message = h.message(conversation, "user", "q", instructionId=ins, instructionVersion="1")
        h.sign_in()
        await h.synced()

        self.assertEqual(h.pushed_tables()[:2], [["parts"], ["instructions"]])
        first, second, third = h.server.pushes[:3]
        self.assertEqual(first["parts"], [{"id": cite, "updatedAt": first["parts"][0]["updatedAt"], "name": "Citations",
                                           "snapshot": {"name": "Citations", "text": "Cite sources."}}])
        server_part = next(iter(h.server.parts))
        self.assertTrue(server_part.startswith("PRT-"))
        self.assertEqual(second["instructions"][0]["snapshot"],
                         {"name": "Analyst", "instruction": "You are an analyst.\n\nCite sources.", "blocks": [text("You are an analyst."), part_block(server_part)],
                          "frozen": {server_part: {"name": "Citations", "version": 1, "text": "Cite sources."}}})
        server_instruction = next(iter(h.server.instructions))
        self.assertTrue(server_instruction.startswith("INS-"))
        self.assertEqual(h.server.instructions[server_instruction]["clientId"], ins)
        self.assertEqual(h.server.text_of(server_instruction), "You are an analyst.\n\nCite sources.")
        self.assertEqual((third["messages"][0]["instructionId"], third["messages"][0]["instructionVersion"]), (server_instruction, "1"))

        self.assertIsNone(h.latest_part(cite))
        self.assertEqual((h.latest_part(server_part)["name"], h.latest_part(server_part)["version"]), ("Citations", 1))
        self.assertEqual((h.latest_instruction(server_instruction)["name"], h.latest_instruction(server_instruction)["version"]), ("Analyst", 1))
        self.assertEqual(h.followers(server_part), [server_instruction])
        self.assertEqual(h.storage.get_item(P, "Message", {"messageId": message})["instructionId"], server_instruction)
        self.assertEqual(h.part_versions(server_part), [(1, "CREATED", "Cite sources.")])
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_a_lost_reply_to_the_parts_push_re_pushes_without_a_duplicate(self):
        h = self.h
        cite = h.part("Citations", "Cite sources.")
        h.instruction("Analyst", [text("Intro."), part_block(cite)])
        h.server.lose_replies = 1
        h.sign_in()
        await h.synced()
        self.assertEqual(h.status()["phase"], "offline")
        self.assertIsNotNone(h.latest_part(cite))
        await h.timers.advance(BACKOFF_MS[0])

        self.assertEqual((len(h.server.parts), len(h.server.instructions)), (1, 1))
        self.assertEqual(h.part_ids(), [next(iter(h.server.parts))])
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_last_writer_wins_both_ways_and_a_server_part_change_reaches_the_followers_text(self):
        h = self.h
        cite = h.part("Citations", "Cite sources.")
        h.instruction("Analyst", [text("Intro."), part_block(cite)])
        h.sign_in()
        await h.synced()
        server_part = next(iter(h.server.parts))
        server_instruction = next(iter(h.server.instructions))

        h.clock.now += 60
        h.server.put_part(id=server_part, name="Citations", text="Cite every source with a link.")
        await h.client.sync_now()
        row = h.latest_part(server_part)
        self.assertEqual((row["version"], row["creator"]), (2, P))
        self.assertEqual(h.server.text_of(server_instruction), "Intro.\n\nCite every source with a link.")
        pulled = h.latest_instruction(server_instruction)
        self.assertEqual((pulled["version"], pulled["instructions"]), (2, "Intro.\n\nCite every source with a link."))
        self.assertEqual(h.state.pending_count(P), 0)

        h.clock.now += 60
        self.assertEqual(h.commit_part(server_part, "Cite every source, with its date."), 3)
        await h.client.sync_now()
        self.assertEqual(h.server.parts[server_part]["versions"][-1]["text"], "Cite every source, with its date.")
        self.assertEqual(h.server.text_of(server_instruction), "Intro.\n\nCite every source, with its date.")
        self.assertEqual(h.latest_instruction(server_instruction)["instructions"], "Intro.\n\nCite every source, with its date.")
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_a_tombstone_wins_either_way_and_a_refused_one_restores_the_item_while_forbidden_changes_let_their_mark_go(self):
        from items import parts
        from items.common import Refused

        h = self.h
        unused = h.part("Unused", "u")
        ins = h.instruction("Doomed", [text("x")])
        h.sign_in()
        await h.synced()
        server_part = next(p["id"] for p in h.server.parts.values() if p["clientId"] == unused)
        server_instruction = next(i["id"] for i in h.server.instructions.values() if i["clientId"] == ins)

        parts.delete(h.storage, P, server_part)
        await h.client.sync_now()
        self.assertTrue(h.server.parts[server_part]["deletedAt"])
        self.assertEqual([(t["table"], t["id"]) for t in h.server.pushes[-1]["tombstones"]], [("parts", server_part)])

        h.server.delete_item("instructions", server_instruction)
        h.clock.now += 60
        await h.client.sync_now()
        self.assertIsNone(h.latest_instruction(server_instruction))

        # Someone else's part, shared to edit: deleting it here is refused there, and the account's copy comes back here.
        theirs = h.server.put_part(name="Shared with me", text="t", creator="someone-else", role="EDIT", creator_name="maria")
        await h.client.sync_now()
        row = h.latest_part(theirs["id"])
        self.assertEqual((row["role"], row["creatorName"], parts.role_of(row, P)), ("EDIT", "maria", "EDIT"))
        with self.assertRaises(Refused):
            parts.delete(h.storage, P, theirs["id"])
        h.delete_part_anyway(theirs["id"])
        with self.assertLogs("hosts.mac.sync.rows", level="INFO") as logs:
            await h.client.sync_now()
        self.assertIsNone(h.server.parts[theirs["id"]]["deletedAt"])
        self.assertTrue(any("tombstone refused table=Parts code=SYNC_FORBIDDEN" in line for line in logs.output))
        self.assertEqual((h.latest_part(theirs["id"])["name"], h.latest_part(theirs["id"])["role"]), ("Shared with me", "EDIT"))
        self.assertIsNone(h.storage.get_item(P, "ItemTombstones", {"tombstoneKey": f"Parts#{theirs['id']}"}))
        self.assertEqual(h.state.pending_count(P), 0)

        # A pushed change to an instruction this account may only read is refused, and its mark goes.
        read_only = h.server.put_instruction(name="Read only", blocks=[text("Theirs.")], creator="someone-else", role="VIEW")
        await h.client.sync_now()
        pulled = h.latest_instruction(read_only["id"])
        self.assertEqual(pulled["role"], "VIEW")
        h.storage.put_item(P, "Instructions", {**pulled, "role": "EDIT", "instructions": "Mine.", "version": 2,
                                                "instructionKey": f"{read_only['id']}#{2:010d}", "updatedAt": h.stamp(1)})
        with self.assertLogs("hosts.mac.sync.rows", level="INFO") as logs:
            await h.client.sync_now()
        self.assertTrue(any("sync row forbidden table=instructions code=SYNC_FORBIDDEN" in line for line in logs.output))
        self.assertEqual(h.server.text_of(read_only["id"]), "Theirs.")
        self.assertEqual(h.state.pending_count(P), 0)

    # How our API says it, now (UA-858) and before.
    OVERTAKEN = ("SYNC_UNKNOWN_PARENT", "VERSION_DRAFT_CHANGED")

    def _overtaken(self, table: str, item_id: str, times: int, code: str = "VERSION_DRAFT_CHANGED") -> list:
        """The server's answer when other commits overtake this item's `times` times; the tries it saw."""
        h, tries = self.h, []
        take = type(h.server)._apply_push.__get__(h.server)

        def push(body, *args):
            h.server.refuse.pop((table, item_id), None)
            if any(row.get("id") == item_id for row in body.get(table) or []):
                tries.append(h.clock.now)
                if len(tries) <= times:
                    h.server.refuse[(table, item_id)] = code
            return take(body, *args)

        h.server._apply_push = push
        return tries

    async def _both(self) -> tuple[str, str]:
        h = self.h
        cite = h.part("Citations", "Cite sources.")
        h.instruction("Analyst", [text("Intro."), part_block(cite)])
        h.sign_in()
        await h.synced()
        h.clock.now += 60
        return next(iter(h.server.parts)), next(iter(h.server.instructions))

    async def test_what_other_commits_overtook_in_the_cloud_goes_up_again_after_the_pull(self):
        from items import versions

        h = self.h
        part, instruction = await self._both()
        for code in self.OVERTAKEN:
            with self.subTest(code):
                tries = self._overtaken("parts", part, 1, code)
                h.commit_part(part, f"Cite every source: {code}.")
                await h.client.sync_now()
                self.assertEqual((len(tries), h.server.parts[part]["versions"][-1]["text"], h.state.marked(P)), (2, f"Cite every source: {code}.", {}))

                h.clock.now += 60
                tries = self._overtaken("instructions", instruction, 1, code)
                versions.commit(h.storage, P, "instructions", instruction, {"name": "Analyst", "blocks": [text(f"Mine: {code}.")]}, author_id=P, reason=versions.COMMITTED)
                for _ in range(2):
                    await h.client.sync_now()
                self.assertEqual((len(tries), h.server.text_of(instruction), h.state.marked(P)), (2, f"Mine: {code}.", {}))
                h.clock.now += 60

    async def test_what_is_overtaken_every_time_stops_after_a_few_and_counts_as_only_here_until_it_changes(self):
        from hosts.mac.sync import only_here
        from hosts.mac.sync.state import MAX_OVERTAKEN

        h = self.h
        part, _ = await self._both()
        for code in self.OVERTAKEN:
            with self.subTest(code):
                tries = self._overtaken("parts", part, 1000, code)
                h.commit_part(part, f"Cite every source: {code}.")
                for run in range(8):
                    await h.client.sync_now()
                    self.assertEqual((h.client.status()["phase"], h.latest_part(part)["text"], only_here.count(h.storage, P)), ("idle", f"Cite every source: {code}.", 1), run)
                    if len(tries) <= MAX_OVERTAKEN:
                        self.assertEqual(h.state.pending_count(P), 1, "shown as waiting")
                    h.clock.now += 60
                self.assertEqual((len(tries), h.state.pending_count(P)), (MAX_OVERTAKEN + 1, 0))

                tries = self._overtaken("parts", part, 1, code)
                h.commit_part(part, f"Cite all of them: {code}.")
                await h.client.sync_now()
                self.assertEqual(len(tries), 2, "a change of its own, with tries of its own")
                self.assertEqual((h.server.parts[part]["versions"][-1]["text"], h.state.marked(P), only_here.count(h.storage, P)), (f"Cite all of them: {code}.", {}, 0))
                h.clock.now += 60

    async def test_a_deletion_other_commits_overtook_goes_up_again_and_brings_nothing_back(self):
        h = self.h
        part, instruction = await self._both()
        tries = self._overtaken("tombstones", part, 1)
        h.delete_part_anyway(part)
        await h.client.sync_now()
        self.assertEqual((len(tries), h.latest_part(part), bool(h.server.parts[part]["deletedAt"])), (2, None, True))
        self.assertEqual((h.server.text_of(instruction), h.state.marked(P)), ("Intro.\n\nCite sources.", {}))

    async def test_a_deletion_overtaken_every_time_is_never_undone_and_waits_until_the_cloud_takes_it(self):
        from hosts.mac.sync import only_here
        from hosts.mac.sync.state import MAX_OVERTAKEN

        h = self.h
        part, _ = await self._both()
        tries = self._overtaken("tombstones", part, 3 * MAX_OVERTAKEN)
        h.delete_part_anyway(part)
        runs = 0
        while len(tries) <= 3 * MAX_OVERTAKEN:
            before = len(tries)
            await h.client.sync_now()
            runs += 1
            self.assertIn(len(tries) - before, (1, 2), "before and after the pull of a run, no more")
            self.assertEqual((h.client.status()["phase"], h.latest_part(part)), ("idle", None), runs)
            if len(tries) <= 3 * MAX_OVERTAKEN:
                self.assertEqual((h.state.pending_count(P), only_here.count(h.storage, P), h.server.parts[part]["deletedAt"]), (1, 1, None), "shown as waiting")
            h.clock.now += 60
        self.assertGreater(runs, MAX_OVERTAKEN)
        self.assertEqual((h.state.marked(P), only_here.count(h.storage, P), bool(h.server.parts[part]["deletedAt"])), ({}, 0, True))

    async def test_part_in_use_restores_the_part_here_and_the_creators_own_instructions_get_its_text(self):
        h = self.h
        cite = h.part("Citations", "Cite sources.")
        mine = h.instruction("Mine", [text("Intro."), part_block(cite)])
        h.sign_in()
        await h.synced()
        server_part = next(iter(h.server.parts))
        server_mine = next(i["id"] for i in h.server.instructions.values() if i["clientId"] == mine)
        h.server.put_instruction(name="Theirs", blocks=[part_block(server_part)], creator="someone-else", role="VIEW")
        await h.client.sync_now()

        h.delete_part_anyway(server_part)
        with self.assertLogs("hosts.mac.sync.rows", level="INFO") as logs:
            await h.client.sync_now()
        self.assertTrue(any("tombstone refused table=Parts code=PART_IN_USE" in line for line in logs.output))
        self.assertIsNone(h.server.parts[server_part]["deletedAt"])
        self.assertEqual(h.latest_part(server_part)["name"], "Citations")
        self.assertEqual(h.state.pending_count(P), 0)

        alone = h.part("Alone", "Only mine.")
        own = h.instruction("Own", [text("Intro."), part_block(alone)])
        await h.client.sync_now()
        server_alone = next(p["id"] for p in h.server.parts.values() if p["clientId"] == alone)
        server_own = next(i["id"] for i in h.server.instructions.values() if i["clientId"] == own)
        h.delete_part_anyway(server_alone)
        await h.client.sync_now()
        self.assertTrue(h.server.parts[server_alone]["deletedAt"])
        self.assertEqual(h.server.text_of(server_own), "Intro.\n\nOnly mine.")
        self.assertEqual(h.server.text_of(server_mine), "Intro.\n\nCite sources.")

    async def test_a_pulled_item_whose_client_id_is_a_local_row_is_that_row_under_its_server_id(self):
        h = self.h
        cite = h.part("Citations", "Cite sources.")
        ins = h.instruction("Analyst", [text("Intro."), part_block(cite)])
        server_part, server_instruction = LIBRARY, "INS-1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b"
        sync_items.apply_page(h.storage, h.state, P, {
            "parts": [{"id": server_part, "clientId": cite, "name": "Citations", "version": 1, "role": "OWNER", "creatorName": None,
                       "updatedAt": h.stamp(60), "snapshot": {"name": "Citations", "text": "Cite sources."}}],
            "instructions": [{"id": server_instruction, "clientId": ins, "name": "Analyst", "version": 1, "role": "OWNER", "creatorName": None,
                              "updatedAt": h.stamp(60),
                              "snapshot": {"name": "Analyst", "instruction": "Intro.\n\nCite sources.", "blocks": [text("Intro."), part_block(server_part)], "frozen": {}}}],
        }, h.state.begin())
        self.assertEqual(h.part_ids(), [server_part])
        self.assertEqual(h.instruction_ids(), [server_instruction])
        self.assertEqual(h.followers(server_part), [server_instruction])
        self.assertEqual([v[0] for v in h.part_versions(server_part)], [1])
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_an_item_that_waits_to_go_up_keeps_this_macs_id_when_a_pull_names_it(self):
        h = self.h
        waiting = {"parts": h.part("Citations", "Cite sources, as it is now."), "agents": h.agent("As it is now")}
        spec = {"name": "As it was", "steps": []}
        sync_items.apply_page(h.storage, h.state, P, {
            "parts": [{"id": LIBRARY, "clientId": waiting["parts"], "name": "Citations", "version": 1, "role": "OWNER", "creatorName": None,
                       "updatedAt": h.stamp(-60), "snapshot": {"name": "Citations", "text": "Cite sources."}}],
            "agents": [{"id": "GRP0123456789AB", "clientId": waiting["agents"], "updatedAt": h.stamp(-60), "spec": spec}]}, h.state.begin())
        self.assertEqual((h.part_ids(), h.latest_part(waiting["parts"])["text"]), ([waiting["parts"]], "Cite sources, as it is now."))
        self.assertEqual([a["graphId"] for a in h.storage.query(P, "CustomerGraphs")], [waiting["agents"]])
        self.assertEqual((h.pending("Parts"), h.pending("CustomerGraphs")), ([waiting["parts"]], [waiting["agents"]]))

    async def test_an_instruction_whose_part_the_server_lacks_goes_up_once_a_pull_brings_the_part_and_not_before(self):
        h = self.h
        h.storage.put_item(P, "Parts", {"partKey": f"{LIBRARY}#{1:010d}", "partId": LIBRARY, "version": 1, "creator": "cus_9", "role": "VIEW",
                                        "visibility": "public", "creatorName": "maria", "name": "Library", "text": "Public.",
                                        "createdAt": h.stamp(), "updatedAt": h.stamp()})
        h.state.unmark(P, [("Parts", LIBRARY)])
        ins = h.instruction("Uses the Library", [text("Intro."), part_block(LIBRARY, 1)])
        h.sign_in()
        await h.synced()
        self.assertEqual(len(h.server.instructions), 0)
        self.assertIsNotNone(h.latest_instruction(ins))
        await h.client.sync_now()
        self.assertEqual(h.state.refused(P), {("Instructions", ins): "SYNC_UNKNOWN_PART"})
        self.assertEqual(sum(1 for p in h.server.pushes if "instructions" in p), 2, "once before the first pull and once after")

        h.server.put_part(id=LIBRARY, name="Library", text="Public.", creator="cus_9", role="VIEW", visibility="public")
        await h.client.sync_now()
        self.assertEqual(len(h.server.instructions), 1)
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertFalse(any("parts" in p for p in h.server.pushes), "a read-only part never goes up")

    async def test_a_change_others_keep_overtaking_stays_pending_while_the_rest_goes_and_is_pushed_again(self):
        from items import versions

        h = self.h
        h.part("Citations", "Cite sources.")
        h.instruction("Analyst", [text("Hi.")])
        h.sign_in()
        await h.synced()
        part, instruction = next(iter(h.server.parts)), next(iter(h.server.instructions))

        h.server.overtaken = {part, instruction}
        h.clock.now += 60
        h.commit_part(part, "Cite every source.")
        versions.commit(h.storage, P, "instructions", instruction, {"name": "Analyst", "blocks": [text("Hello.")]}, author_id=P, reason=versions.COMMITTED)
        conversation = h.conversation("Goes on")
        await h.client.sync_now()
        self.assertIn(conversation, h.server.conversations)
        self.assertEqual([h.state.is_pending(P, "Parts", part), h.state.is_pending(P, "Instructions", instruction)], [True, True])
        self.assertEqual(h.client.status()["phase"], "idle")

        h.server.overtaken = set()
        await h.client.sync_now()
        self.assertEqual((h.server.parts[part]["versions"][-1]["text"], h.server.text_of(instruction)), ("Cite every source.", "Hello."))
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_after_a_sync_the_servers_numbering_is_the_truth(self):
        h = self.h
        cite = h.part("Citations", "one")
        h.sign_in()
        await h.synced()
        server_part = next(iter(h.server.parts))
        self.assertEqual(h.part_versions(server_part), [(1, "CREATED", "one")])
        self.assertNotEqual(cite, server_part)

        h.sign_in(mode="local", partition="local")
        h.clock.now += 60
        self.assertEqual(h.commit_part(server_part, "two"), 2)
        self.assertEqual(h.commit_part(server_part, "three"), 3)
        h.clock.now += 1
        h.sign_in()
        await h.synced()
        await h.client.sync_now()
        self.assertEqual(len(h.server.parts[server_part]["versions"]), 2)
        self.assertEqual(h.latest_part(server_part)["version"], 2)
        self.assertEqual([(v[0], v[2]) for v in h.part_versions(server_part)], [(1, "one"), (2, "three")])
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertEqual(h.commit_part(server_part, "four"), 3)
        self.assertEqual([(v[0], v[2]) for v in h.part_versions(server_part)], [(1, "one"), (2, "three"), (3, "four")])

    async def test_takes_the_servers_pinned_clamp_through_the_next_pull(self):
        h = self.h
        h.part("Citations", "one")
        h.sign_in()
        await h.synced()
        server_part = next(iter(h.server.parts))
        h.sign_in(mode="local", partition="local")
        self.assertEqual(h.commit_part(server_part, "two"), 2)
        h.state.unmark(P, [("Parts", server_part)])
        ins = h.instruction("Pinned to two", [text("Intro."), part_block(server_part, 2)])
        h.sign_in()
        await h.synced()
        await h.client.sync_now()

        server_instruction = next(iter(h.server.instructions))
        from items import instructions

        row = instructions.snapshot_of(h.latest_instruction(server_instruction))
        self.assertEqual(row["blocks"], [text("Intro."), part_block(server_part, 1)])
        self.assertEqual(row["instruction"], "Intro.\n\none")
        self.assertEqual(h.pending("Instructions"), [])
        self.assertIsNone(h.latest_instruction(ins))

    async def test_never_pushes_a_read_only_pulled_part_nor_a_draft(self):
        from items import instructions, parts

        h = self.h
        h.server.put_part(id=LIBRARY, name="Library", text="Public.", creator="cus_9", role="VIEW", creator_name="maria", visibility="public")
        h.sign_in()
        await h.synced()
        row = h.latest_part(LIBRARY)
        self.assertEqual((parts.role_of(row, P), parts.visibility_of(row, P), row["creatorName"]), ("VIEW", "shared", "maria"))
        h.state.mark(P, "Parts", LIBRARY)
        parts.start_draft(h.storage, P, {"name": "Draft only", "text": "later"})
        instructions.start_draft(h.storage, P, {"name": "Draft only", "blocks": [text("later")]})
        pushes = len(h.server.pushes)
        await h.client.sync_now()
        self.assertEqual(len(h.server.pushes), pushes)
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertEqual(len(h.server.parts), 1)

    async def test_counts_this_macs_instructions_and_parts_and_attaches_them(self):
        h = self.h
        cite = h.part("Citations", "Cite sources.", partition="local")
        h.instruction("Mine", [part_block(cite)], partition="local")
        self.assertEqual(h.status()["local"], {"conversations": 0, "projects": 0, "agents": 0, "jobs": 0, "instructions": 1, "parts": 1, "connectors": 0})
        h.sign_in()
        await h.synced()
        self.assertEqual(h.storage.attach_partition("local", P)["sync_marks"], 2, "one mark per item, not per version row")
        h.client.run("attach")
        await h.synced()
        self.assertEqual((len(h.server.parts), len(h.server.instructions)), (1, 1))
        self.assertEqual(h.state.pending_count(P), 0)


class SharedAgain(ItemsTest):
    """A deletion the cloud has gives way to what it sends later; one that is only here doesn't."""

    async def asyncSetUp(self):
        self.h.agent("Mine")
        self.h.sign_in()
        await self.h.synced()
        self.spec = next(iter(self.h.server.agents.values()))["spec"]
        self.made = self.h.stamp()

    def deletions(self) -> list[str]:
        return sorted(t["itemId"] for t in self.h.storage.query(P, "ItemTombstones"))

    def there_again(self, table: str, item_id: str) -> None:
        """As it was, its time too: sharing isn't an edit."""
        getattr(self.h.server, table)[item_id].update({"deletedAt": None, "updatedAt": self.made})
        self.h.server._record(table, item_id)

    def kinds(self) -> dict:
        """By table: what makes the item there, what takes it from the account, and what of it is here."""
        h = self.h

        def agent_name(item_id):
            return (h.storage.get_item(P, "CustomerGraphs", {"graphId": item_id}) or {}).get("name")

        return {
            "parts": (lambda: h.server.put_part(name="Tone", text="Kind", role="VIEW", creator="someone-else", creator_name="maria"),
                      lambda i: h.server.delete_item("parts", i), lambda i: (h.latest_part(i) or {}).get("name"), "Tone"),
            "instructions": (lambda: h.server.put_instruction(name="Analyst", blocks=[text("Look twice.")], role="VIEW", creator="someone-else"),
                             lambda i: h.server.delete_item("instructions", i), lambda i: (h.latest_instruction(i) or {}).get("name"), "Analyst"),
            "agents": (lambda: h.server.put_agent({"spec": {**self.spec, "name": "Theirs"}, "updatedAt": self.made}),
                       h.server.delete_agent, agent_name, "Theirs"),
        }

    async def test_what_is_shared_again_comes_back_each_time(self):
        h = self.h
        for table, (make, take_away, here, name) in self.kinds().items():
            with self.subTest(table):
                item = make()["id"]
                await h.client.sync_now()
                self.assertEqual(here(item), name)
                for _ in range(2):
                    h.clock.now += 60
                    take_away(item)
                    await h.client.sync_now()
                    self.assertEqual((here(item), self.deletions()), (None, [item]))
                    h.clock.now += 60
                    self.there_again(table, item)
                    await h.client.sync_now()
                    self.assertEqual((here(item), self.deletions()), (name, []))
                self.assertEqual(h.state.marked(P), {})

    async def test_what_is_shared_again_comes_back_with_a_pull_from_the_start(self):
        h = self.h
        for table, (make, take_away, here, name) in self.kinds().items():
            with self.subTest(table):
                item, other = make()["id"], make()["id"]
                await h.client.sync_now()
                take_away(item)
                take_away(other)
                await h.client.sync_now()
                self.there_again(table, item)
                h.state.set(P, cursor=None)
                await h.client.sync_now()
                self.assertEqual((here(item), here(other), self.deletions().count(other)), (name, None, 1))

    async def test_a_page_that_comes_again_changes_nothing(self):
        h = self.h
        for table, (make, take_away, here, name) in self.kinds().items():
            with self.subTest(table):
                item = make()["id"]
                await h.client.sync_now()
                before = h.state.get(P)["cursor"]
                take_away(item)
                for _ in range(2):
                    h.state.set(P, cursor=before)
                    await h.client.sync_now()
                    self.assertEqual((here(item), self.deletions()), (None, [item]))
                self.there_again(table, item)
                for _ in range(2):
                    h.state.set(P, cursor=before)
                    await h.client.sync_now()
                    self.assertEqual((here(item), self.deletions()), (name, []))

    async def test_a_deletion_made_here_offline_holds_against_a_later_copy_until_the_cloud_has_it(self):
        from items import instructions, parts

        h = self.h
        for table, delete in (("parts", parts.delete), ("instructions", instructions.delete)):
            with self.subTest(table):
                here = self.kinds()[table][2]
                item = (h.server.put_part(name="Tone", text="Kind") if table == "parts" else h.server.put_instruction(name="Analyst", blocks=[text("x")]))["id"]
                await h.client.sync_now()
                delete(h.storage, P, item)
                h.clock.now += 60
                rows = getattr(h.server, table)
                rows[item]["updatedAt"] = h.stamp()
                h.server._record(table, item)
                h.server.refuse[("tombstones", item)] = "VERSION_DRAFT_CHANGED"
                await h.client.sync_now()
                self.assertEqual((here(item), h.state.pending_count(P)), (None, 1), "a later copy came, and the deletion waits")
                h.server.refuse.clear()
                await h.client.sync_now()
                self.assertEqual((here(item), bool(rows[item]["deletedAt"]), h.state.pending_count(P)), (None, True, 0))
                self.there_again(table, item)
                await h.client.sync_now()
                self.assertIsNotNone(here(item), "there again after the cloud had the deletion")

    async def test_an_agent_deleted_here_stays_deleted_until_the_cloud_deletes_it_too(self):
        from items import agents

        h = self.h
        make, take_away, here, name = self.kinds()["agents"]
        item = make()["id"]
        await h.client.sync_now()
        agents.delete_agent(h.storage, P, item)
        for cursor in ({}, {"cursor": None}):
            h.clock.now += 60
            h.server.agents[item]["updatedAt"] = h.stamp()
            h.server._record("agents", item)
            h.state.set(P, **cursor)
            await h.client.sync_now()
            self.assertIsNone(here(item))
        take_away(item)
        await h.client.sync_now()
        self.assertIsNone(here(item))
        self.there_again("agents", item)
        await h.client.sync_now()
        self.assertEqual(here(item), name)

    async def test_a_copy_kept_from_before_a_deletion_doesnt_bring_the_item_back(self):
        from items import parts

        h = self.h
        part = h.server.put_part(name="Tone", text="Kind")["id"]
        await h.client.sync_now()
        for from_the_start in (False, True):
            with self.subTest(from_the_start=from_the_start):
                h.clock.now += 60
                h.server.put_part(id=part, name="Tone", text="Kinder")
                with mock.patch.object(sync_items, "_apply_item", side_effect=ValueError):
                    await h.client.sync_now()
                self.assertEqual(h.state.gaps.count(P), 1)
                parts.delete(h.storage, P, part)
                if from_the_start:
                    h.state.pull_from_the_start(P)
                await h.client.sync_now()
                await h.client.sync_now()
                self.assertEqual((h.latest_part(part), h.state.gaps.count(P), bool(h.server.parts[part]["deletedAt"])), (None, 0, True))
                self.there_again("parts", part)
                await h.client.sync_now()
                self.assertIsNotNone(h.latest_part(part))


class Agents(ItemsTest):
    async def test_pushes_a_local_code_agent_with_its_spec_and_takes_the_servers_id_everywhere(self):
        h = self.h
        graph_id = h.agent()
        conversation = h.conversation("Run it", agentId=graph_id, space="build")
        h.sign_in()
        await h.synced()

        self.assertIn(["agents"], h.pushed_tables())
        push = next(p for p in h.server.pushes if "agents" in p)
        self.assertEqual(push["agents"][0]["id"], graph_id)
        self.assertEqual(push["agents"][0]["spec"]["name"], "Fixer")
        server_id = next(iter(h.server.agents))
        self.assertEqual(h.server.agents[server_id]["clientId"], graph_id)
        self.assertEqual(h.server.conversations[conversation]["agentId"], server_id)
        self.assertIsNone(h.storage.get_item(P, "CustomerGraphs", {"graphId": graph_id}))
        self.assertEqual(h.storage.get_item(P, "CustomerGraphs", {"graphId": server_id})["name"], "Fixer")
        self.assertEqual(h.row(conversation)["agentId"], server_id)
        self.assertEqual(h.state.pending_count(P), 0)

    async def test_a_pulled_agent_lands_as_the_clouds_and_never_goes_back_while_a_deleted_or_bundled_one_never_goes(self):
        from items import agents

        h = self.h
        gone = h.agent("Gone")
        agents.delete_agent(h.storage, P, gone)
        h.state.mark(P, "CustomerGraphs", "bundled:codex")
        h.sign_in()
        await h.synced()
        self.assertFalse(any("agents" in p for p in h.server.pushes))
        self.assertEqual(h.state.pending_count(P), 0)

        mine = h.agent("Mine")
        await h.client.sync_now()
        server_id = next(iter(h.server.agents))
        spec = h.server.agents[server_id]["spec"]
        theirs = h.server.put_agent({"spec": {**spec, "name": "From the web"}, "updatedAt": h.stamp(60)})
        await h.client.sync_now()
        row = h.storage.get_item(P, "CustomerGraphs", {"graphId": theirs["id"]})
        self.assertEqual((row["name"], row["syncOrigin"]), ("From the web", "cloud"))
        self.assertEqual(h.status()["local"]["agents"], 0)
        pushes = len(h.server.pushes)
        agents.update_agent(h.storage, P, theirs["id"], {"name": "Renamed here"}, author_id=P)
        await h.client.sync_now()
        self.assertEqual(h.server.agents[theirs["id"]]["spec"]["name"], "From the web", "an account-origin agent is never pushed")
        self.assertEqual(h.state.pending_count(P), 0)
        self.assertIsNotNone(h.storage.get_item(P, "CustomerGraphs", {"graphId": server_id}), mine)

        h.server.delete_agent(theirs["id"])
        await h.client.sync_now()
        self.assertIsNone(agents.find(h.storage, P, theirs["id"]))


if __name__ == "__main__":
    unittest.main()
