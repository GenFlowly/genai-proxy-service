"""The instruction renderer and the part -> instruction re-render cascade
(engine/items/instructions.py, parts.py, UA-612). The renderer runs the
proxy's shared fixtures (render-fixtures/cases.json, copied to
tests/fixtures/instruction_render_cases.json and held to the proxy's copy when
it is there); the cascade cases are the proxy's PartRenderCascadeTest and
InstructionBlocksTest on one partition.

Run with `python -m unittest tests.test_items_render_cascade`.
"""
import json
import os
import unittest

from items import instructions, parts, versions
from items.common import Refused
from tests.items_support import MemoryStorage

ME = "local"
HERE = os.path.dirname(__file__)
FIXTURE = os.path.join(HERE, "fixtures", "instruction_render_cases.json")
PROXY_FIXTURE = os.path.join(HERE, "..", "..", "genai-proxy-server", "src", "test", "resources", "render-fixtures",
                             "cases.json")


def text(value):
    return {"type": "text", "text": value}


def part(part_id, version=None):
    return {"type": "part", "partId": part_id, "version": version}


class RendererFixtureTest(unittest.TestCase):
    def cases(self):
        with open(FIXTURE, encoding="utf-8") as f:
            return json.load(f)

    def test_the_copy_is_the_proxys(self):
        if not os.path.exists(PROXY_FIXTURE):
            self.skipTest("the proxy's fixture is not in this checkout")
        with open(PROXY_FIXTURE, encoding="utf-8") as f:
            self.assertEqual(json.load(f), self.cases())

    def test_the_renderer_gives_every_shared_fixtures_expected_text(self):
        cases = self.cases()
        self.assertGreaterEqual(len(cases), 10)
        for case in cases:
            blocks = instructions.blocks_of(case["blocks"])
            self.assertIsNotNone(blocks, case["name"])

            def part_text(block, case=case):
                if block["partId"] in case.get("unreadable", []):
                    return None
                found = (case.get("parts") or {}).get(block["partId"])
                return None if found is None else found["versions"].get(str(block["version"] or found["latest"]))

            rendered = instructions.render(blocks, instructions.frozen_of(case.get("frozen")), part_text)
            self.assertEqual(case["expected"], rendered, case["name"])

    def test_only_spaces_tabs_cr_and_lf_are_trimmed_from_a_segment(self):
        self.assertEqual("\u00a0x\u00a0", instructions.trim_segment(" \t\r\n\u00a0x\u00a0\n"))

    def test_a_part_turned_into_text_joins_the_text_beside_it_and_reads_the_same(self):
        frozen = {"PRT-2": {"name": "Other", "version": 1, "text": "Other part."}}
        before = [text("Be brief.\n\n"), part("PRT-1"), text("  More.  "), part("PRT-2"), text("\n"), text("Last.")]
        after = instructions.part_as_text(before, "PRT-1", "Cite sources.\n")
        self.assertEqual([text("Be brief.\n\nCite sources.\n\nMore."), part("PRT-2"), text("Last.")], after)
        texts = {"PRT-1": "Cite sources.\n"}
        self.assertEqual(instructions.render(before, frozen, lambda b: texts.get(b["partId"])),
                         instructions.render(after, frozen))
        self.assertEqual([text("Only.")], instructions.part_as_text([part("PRT-1")], "PRT-1", "Only."))
        self.assertEqual([text(" Kept as typed ")], instructions.part_as_text([text(" Kept as typed ")], "PRT-1", "x"))

    def test_blocks_are_read_leniently_and_anything_else_is_refused(self):
        self.assertEqual([text(""), part("P", None), {"type": "newpart", "name": "", "text": ""}],
                         instructions.blocks_of([{"type": "text"}, {"type": "part", "partId": "P"}, {"type": "newpart"}]))
        self.assertIsNone(instructions.blocks_of([{"type": "image"}]))
        self.assertIsNone(instructions.blocks_of([{"type": "part", "partId": "P", "version": "2"}]))


class CascadeTest(unittest.TestCase):
    def setUp(self):
        self.storage = MemoryStorage()
        self.cite = parts.create(self.storage, ME, {"name": "Cite", "text": "Cite sources."})["id"]
        self.format = parts.create(self.storage, ME, {"name": "Format", "text": "Use bullet points."})["id"]

    def instruction(self, *blocks, name="Analyst"):
        return instructions.create(self.storage, ME, {"instructionName": name, "blocks": list(blocks)})["id"]

    def commit_part(self, part_id, new_text):
        published = versions.draft(self.storage, ME, parts.TYPE, part_id)["publishedVersion"]
        saved = versions.save_draft(self.storage, ME, parts.TYPE, part_id,
                                    {"baseVersion": published, "snapshot": {"name": "Cite", "text": new_text}})
        return versions.commit_draft(self.storage, ME, parts.TYPE, part_id, {"rev": saved["draft"]["rev"]})["version"]

    def latest(self, instruction_id):
        return instructions.latest_row(self.storage, ME, instruction_id)

    def test_a_commit_renders_a_following_part_and_a_pinned_one_into_the_row_every_reader_uses(self):
        self.commit_part(self.format, "Use bullet points.\n")
        ins = self.instruction(text("You are an analyst.\n"), part(self.cite), part(self.format, 1))
        row = self.latest(ins)
        self.assertEqual("You are an analyst.\n\nCite sources.\n\nUse bullet points.", row["instructions"])
        self.assertEqual({self.cite: 1, self.format: 1},
                         {k: v["version"] for k, v in instructions.frozen_of(row["frozen"]).items()})

    def test_a_parts_commit_rerenders_the_instructions_that_follow_it_and_leaves_pinned_ones_alone(self):
        following = self.instruction(text("A."), part(self.cite))
        pinned = self.instruction(text("B."), part(self.cite, 1), name="Pinned")
        self.assertEqual(2, self.commit_part(self.cite, "Cite every source with a link."))
        row = self.latest(following)
        self.assertEqual((2, "A.\n\nCite every source with a link."), (row["version"], row["instructions"]))
        [v2, _] = versions.history(self.storage, ME, instructions.TYPE, following)["versions"]
        self.assertEqual(("PART_UPDATED", {"partId": self.cite, "from": "1", "to": "2", "by": ME}),
                         (v2["reason"], v2["details"]))
        self.assertEqual(1, self.latest(pinned)["version"])
        self.assertEqual("B.\n\nCite sources.", self.latest(pinned)["instructions"])

    def test_the_turn_reads_the_rerendered_text_through_the_rows(self):
        ins = self.instruction(text("A."), part(self.cite))
        self.commit_part(self.cite, "New.")
        rows = {r["version"]: r["instructions"] for r in instructions.rows_of(self.storage, ME, ins)}
        self.assertEqual({1: "A.\n\nCite sources.", 2: "A.\n\nNew."}, rows)

    def test_the_index_keeps_when_a_placement_was_made_drops_a_removed_part_and_records_a_pin(self):
        ins = self.instruction(text("A."), part(self.cite), part(self.format))
        first = {f["partId"]: f for f in self.storage.query(ME, parts.FOLLOWERS)}
        instructions.create(self.storage, ME, {"existingInstructionId": ins, "instructionName": "Analyst",
                                               "blocks": [text("A."), part(self.cite, 1)]})
        index = {f["partId"]: f for f in self.storage.query(ME, parts.FOLLOWERS)}
        self.assertEqual([self.cite], list(index))
        self.assertEqual(("pinned", 1), (index[self.cite]["mode"], index[self.cite]["pinnedVersion"]))
        self.assertEqual(first[self.cite]["createdAt"], index[self.cite]["createdAt"])

    def test_a_refused_rerender_keeps_its_text_and_shows_its_code_until_a_clean_one(self):
        ins = self.instruction(part(self.cite))
        row = self.latest(ins)
        broken = {**row, "blocks": json.dumps([part(self.cite), part(self.cite)])}
        self.storage.put_item(ME, instructions.TABLE, broken)
        self.commit_part(self.cite, "Two.")
        self.assertEqual(1, self.latest(ins)["version"])
        failed = parts.followers(self.storage, ME, self.cite)["failed"]
        self.assertEqual([{"instructionId": ins, "name": "Analyst", "code": "INSTRUCTION_PART_DUPLICATE"}], failed)
        self.storage.put_item(ME, instructions.TABLE, row)
        self.commit_part(self.cite, "Three.")
        self.assertEqual(2, self.latest(ins)["version"])
        self.assertEqual([], parts.followers(self.storage, ME, self.cite)["failed"])

    def test_a_draft_from_before_automatic_versions_commits_onto_the_latest_and_one_before_a_persons_is_refused(self):
        ins = self.instruction(text("Mine."), part(self.cite))
        saved = versions.save_draft(self.storage, ME, instructions.TYPE, ins, {"baseVersion": 1, "snapshot": {
            "name": "Analyst", "instruction": "", "blocks": [text("Edited."), part(self.cite)]}})
        self.commit_part(self.cite, "Two.")
        self.assertTrue(versions.draft(self.storage, ME, instructions.TYPE, ins)["rebaseable"])
        self.assertEqual({"version": 3}, versions.commit_draft(self.storage, ME, instructions.TYPE, ins,
                                                               {"rev": saved["draft"]["rev"]}))
        self.assertEqual("Edited.\n\nTwo.", self.latest(ins)["instructions"])
        stale = versions.save_draft(self.storage, ME, instructions.TYPE, ins, {"baseVersion": 2, "snapshot": {
            "name": "Analyst", "instruction": "", "blocks": [text("Old."), part(self.cite)]}})
        with self.assertRaises(Refused) as caught:
            versions.commit_draft(self.storage, ME, instructions.TYPE, ins, {"rev": stale["draft"]["rev"]})
        self.assertEqual(("VERSION_CHANGED_SINCE_DRAFT", {"base": "2", "current": "3"}),
                         (caught.exception.code, caught.exception.params))

    def test_deleting_a_part_its_instructions_use_turns_each_box_into_its_text(self):
        ins = self.instruction(text("Be brief.\n\n"), part(self.cite), text("More."))
        with self.assertRaises(Refused) as caught:
            parts.delete(self.storage, ME, self.cite)
        self.assertEqual((409, "PART_IN_USE", {"names": "Analyst", "count": "1", "blocking": "0"}),
                         (caught.exception.status, caught.exception.code, caught.exception.params))
        parts.delete(self.storage, ME, self.cite, freeze_own=True)
        row = self.latest(ins)
        self.assertEqual((2, "Be brief.\n\nCite sources.\n\nMore."), (row["version"], row["instructions"]))
        self.assertEqual([text("Be brief.\n\nCite sources.\n\nMore.")], instructions.snapshot_of(row)["blocks"])
        self.assertEqual("PART_REMOVED", versions.history(self.storage, ME, instructions.TYPE, ins)["versions"][0]["reason"])
        self.assertIsNone(parts.latest_row(self.storage, ME, self.cite))
        self.assertEqual([], parts.followers_of(self.storage, ME, self.cite))

    def test_deleting_a_part_an_instruction_this_partition_only_reads_uses_is_refused(self):
        ins = self.instruction(part(self.cite))
        row = self.latest(ins)
        self.storage.put_item(ME, instructions.TABLE, {**row, "creator": "someone", "role": "VIEW"})
        with self.assertRaises(Refused) as caught:
            parts.delete(self.storage, ME, self.cite, freeze_own=True)
        self.assertEqual({"names": "Analyst", "count": "1", "blocking": "1"}, caught.exception.params)


if __name__ == "__main__":
    unittest.main()
