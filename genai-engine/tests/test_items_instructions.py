"""Instructions (engine/items/instructions.py, templates.py, UA-612) against
the storage port in memory. The cases are the proxy's InstructionVersionsTest,
InstructionBlocksTest, InstructionListTest and InstructionUsageServiceTest on
one partition.

Run with `python -m unittest tests.test_items_instructions`.
"""
import uuid
import unittest

from items import instructions, parts, templates, versions
from items.common import TOMBSTONES, Refused
from tests.items_support import MemoryStorage

ME = "local"
RESPONSE_KEYS = {"id", "version", "name", "instruction", "icon", "color", "tags", "category", "role", "createdAt",
                 "blocks", "parts", "draft", "usageCount", "lastUsedAt"}
PART_BOX_KEYS = {"partId", "name", "creatorName", "visibility", "role", "version", "renderedVersion", "latestVersion",
                 "unavailable", "text"}


def text(value):
    return {"type": "text", "text": value}


def part(part_id, version=None):
    return {"type": "part", "partId": part_id, "version": version}


class InstructionsTest(unittest.TestCase):
    def setUp(self):
        self.storage = MemoryStorage()

    def refused(self, fn, *args, **kwargs) -> Refused:
        with self.assertRaises(Refused) as caught:
            fn(*args, **kwargs)
        return caught.exception

    def create(self, **body):
        return instructions.create(self.storage, ME, body)

    def commit_draft(self, instruction_id, snapshot, base):
        saved = versions.save_draft(self.storage, ME, instructions.TYPE, instruction_id,
                                    {"baseVersion": base, "snapshot": snapshot})
        return versions.commit_draft(self.storage, ME, instructions.TYPE, instruction_id, {"rev": saved["draft"]["rev"]})

    def test_a_new_instruction_is_v1_created_in_the_proxys_shape(self):
        made = self.create(instruction="# Be a reviewer\nReview the diff.")
        self.assertEqual(uuid.UUID(made["id"]).version, 4)
        self.assertEqual(RESPONSE_KEYS, set(made))
        self.assertEqual((1, "Be a reviewer", "OWNER", [text("# Be a reviewer\nReview the diff.")]),
                         (made["version"], made["name"], made["role"], made["blocks"]))
        [v1] = versions.history(self.storage, ME, instructions.TYPE, made["id"])["versions"]
        self.assertEqual("CREATED", v1["reason"])

    def test_a_draft_commits_as_the_next_row_which_chats_and_agents_read(self):
        made = self.create(instruction="One.", instructionName="Mine")
        self.assertEqual({"version": 2}, self.commit_draft(made["id"], {"name": "Mine", "instruction": "Two."}, 1))
        rows = {r["version"]: r["instructions"] for r in instructions.rows_of(self.storage, ME, made["id"])}
        self.assertEqual({1: "One.", 2: "Two."}, rows)
        self.assertEqual("Two.", instructions.get_version(self.storage, ME, made["id"], "2")["instruction"])
        self.assertEqual("One.", instructions.get_version(self.storage, ME, made["id"], "1")["instruction"])

    def test_a_draft_with_no_text_cant_be_committed(self):
        made = self.create(instruction="One.")
        e = self.refused(self.commit_draft, made["id"], {"name": "", "instruction": "  "}, 1)
        self.assertEqual((400, "INSTRUCTION_TEXT_BLANK"), (e.status, e.code))

    def test_an_app_without_drafts_commits_directly_and_the_same_text_commits_nothing(self):
        made = self.create(instruction="One.", instructionName="Mine")
        again = self.create(instruction="One.", instructionName="Mine", existingInstructionId=made["id"])
        self.assertEqual(1, again["version"])
        changed = self.create(instruction="Two.", instructionName="", existingInstructionId=made["id"])
        self.assertEqual((2, "Mine", made["id"]), (changed["version"], changed["name"], changed["id"]))

    def test_a_readers_edit_becomes_their_own_copy(self):
        self.storage.put_item(ME, instructions.TABLE, {"instructionKey": instructions.row_key("INS-theirs", 3),
                                                       "instructionId": "INS-theirs", "creator": "other",
                                                       "role": "VIEW", "name": "Theirs", "instructions": "Hi.",
                                                       "version": 3})
        copy = self.create(instruction="Mine now.", existingInstructionId="INS-theirs")
        self.assertNotEqual("INS-theirs", copy["id"])
        [v1] = versions.history(self.storage, ME, instructions.TYPE, copy["id"])["versions"]
        self.assertEqual(("FORKED", {"forkedFrom": "INS-theirs", "forkedFromVersion": "3"}), (v1["reason"], v1["details"]))
        e = self.refused(versions.save_draft, self.storage, ME, instructions.TYPE, "INS-theirs",
                         {"baseVersion": 3, "snapshot": {"name": "x"}})
        self.assertEqual("VERSION_NOT_EDITABLE", e.code)
        self.assertEqual("INSTRUCTION_DELETE_FORBIDDEN", self.refused(instructions.delete, self.storage, ME,
                                                                      "INS-theirs").code)

    def test_an_unknown_existing_id_is_kept_for_the_new_one(self):
        self.assertEqual("INS-mac", self.create(instruction="Hi.", existingInstructionId="INS-mac")["id"])

    def test_the_response_lists_each_part_box_as_the_partition_sees_it(self):
        tone = parts.create(self.storage, ME, {"name": "Tone", "text": "Be kind."})["id"]
        made = self.create(instructionName="Rev", blocks=[text("Review."), part(tone)])
        self.assertEqual("Review.\n\nBe kind.", made["instruction"])
        [box] = made["parts"]
        self.assertEqual(PART_BOX_KEYS, set(box))
        self.assertEqual((tone, "Tone", "private", "OWNER", None, 1, 1, False, "Be kind."),
                         (box["partId"], box["name"], box["visibility"], box["role"], box["version"],
                          box["renderedVersion"], box["latestVersion"], box["unavailable"], box["text"]))

    def test_a_part_may_appear_once_and_a_new_part_box_needs_a_name_and_text(self):
        tone = parts.create(self.storage, ME, {"name": "Tone", "text": "Be kind."})["id"]
        self.assertEqual("INSTRUCTION_PART_DUPLICATE",
                         self.refused(self.create, blocks=[part(tone), part(tone, 1)]).code)
        self.assertEqual("INSTRUCTION_NEW_PART_EMPTY",
                         self.refused(self.create, blocks=[{"type": "newpart", "name": "x", "text": " "}]).code)

    def test_a_missing_part_or_pinned_version_is_refused(self):
        tone = parts.create(self.storage, ME, {"name": "Tone", "text": "Be kind."})["id"]
        e = self.refused(self.create, blocks=[part(tone, 4)])
        self.assertEqual(("PART_VERSION_NOT_FOUND", {"name": "Tone", "version": "4", "partId": tone}), (e.code, e.params))
        e = self.refused(self.create, blocks=[part("PRT-nope")])
        self.assertEqual(("PART_NOT_FOUND", {"name": "PRT-nope", "partId": "PRT-nope"}), (e.code, e.params))

    def test_a_new_part_box_becomes_a_part_the_instruction_follows(self):
        made = self.create(instructionName="Rev", blocks=[text("Hi."), {"type": "newpart", "name": " Tone ",
                                                                         "text": "Be kind."}])
        [block] = [b for b in made["blocks"] if b["type"] == "part"]
        self.assertEqual(uuid.UUID(block["partId"]).version, 4)
        self.assertIsNone(block["version"])
        created = parts.get(self.storage, ME, block["partId"])
        self.assertEqual(("Tone", 1), (created["name"], created["version"]))
        [v1] = versions.history(self.storage, ME, parts.TYPE, block["partId"])["versions"]
        self.assertEqual({"fromInstruction": made["id"]}, v1["details"])
        self.assertEqual("latest", parts.followers(self.storage, ME, block["partId"])["followers"][0]["mode"])

    def test_a_save_with_text_only_is_refused_on_an_instruction_with_parts(self):
        tone = parts.create(self.storage, ME, {"name": "Tone", "text": "Be kind."})["id"]
        made = self.create(instructionName="Rev", blocks=[text("Hi."), part(tone)])
        e = self.refused(self.create, instruction="Plain now.", existingInstructionId=made["id"])
        self.assertEqual((409, "INSTRUCTION_HAS_PARTS"), (e.status, e.code))
        plain = self.create(instruction="Plain.")
        self.assertEqual(2, self.create(instruction="Plainer.", existingInstructionId=plain["id"])["version"])

    def test_a_draft_whose_blocks_match_the_published_ones_has_nothing_to_commit(self):
        made = self.create(instruction="One.", instructionName="N")
        e = self.refused(self.commit_draft, made["id"], {"name": "N", "instruction": "stale", "blocks": [text("One.")]}, 1)
        self.assertEqual("VERSION_NOTHING_TO_COMMIT", e.code)

    def test_restoring_a_version_from_before_blocks_restores_its_text_as_one_text_block(self):
        made = self.create(instruction="One.", instructionName="N")
        self.commit_draft(made["id"], {"name": "N", "instruction": "Two."}, 1)
        restored = versions.restore(self.storage, ME, instructions.TYPE, made["id"], {"version": 1})
        self.assertEqual([text("One.")], restored["snapshot"]["blocks"])
        detail = versions.version(self.storage, ME, instructions.TYPE, made["id"], 1)
        self.assertEqual("N\n\nOne.", detail["text"])

    def test_a_new_instruction_is_its_authors_draft_alone_until_its_first_commit(self):
        started = instructions.start_draft(self.storage, ME, {"name": "Half done"})
        listed = instructions.listing(self.storage, ME)["instructions"]
        self.assertEqual([(started["id"], 0, "Half done")], [(i["id"], i["version"], i["name"]) for i in listed])
        self.assertEqual(0, listed[0]["draft"]["baseVersion"])
        self.assertEqual(RESPONSE_KEYS, set(listed[0]))
        draft = versions.draft(self.storage, ME, instructions.TYPE, started["id"])
        self.assertEqual(0, draft["publishedVersion"])
        saved = versions.save_draft(self.storage, ME, instructions.TYPE, started["id"],
                                    {"baseVersion": 0, "rev": draft["draft"]["rev"],
                                     "snapshot": {"name": "", "blocks": [text("Do it.")]}})
        self.assertEqual({"version": 1}, versions.commit_draft(self.storage, ME, instructions.TYPE, started["id"],
                                                               {"rev": saved["draft"]["rev"]}))
        row = instructions.latest_row(self.storage, ME, started["id"])
        self.assertEqual(("Do it.", "Do it."), (row["name"], row["instructions"]))
        self.assertEqual("CREATED", versions.history(self.storage, ME, instructions.TYPE,
                                                     started["id"])["versions"][0]["reason"])

    def test_discarding_a_new_instructions_draft_deletes_it(self):
        started = instructions.start_draft(self.storage, ME, {})
        rev = versions.draft(self.storage, ME, instructions.TYPE, started["id"])["draft"]["rev"]
        versions.discard_draft(self.storage, ME, instructions.TYPE, started["id"], str(rev))
        self.assertEqual([], instructions.listing(self.storage, ME)["instructions"])
        self.assertEqual(404, self.refused(versions.draft, self.storage, ME, instructions.TYPE, started["id"]).status)

    def test_deleting_an_instruction_deletes_its_versions_drafts_and_followers(self):
        tone = parts.create(self.storage, ME, {"name": "Tone", "text": "Be kind."})["id"]
        made = self.create(instructionName="Rev", blocks=[part(tone)])
        versions.save_draft(self.storage, ME, instructions.TYPE, made["id"], {"baseVersion": 1, "snapshot": {"name": "x"}})
        self.assertEqual({"status": "success"}, instructions.delete(self.storage, ME, made["id"]))
        self.assertEqual([], instructions.rows_of(self.storage, ME, made["id"]))
        self.assertEqual([], self.storage.query(ME, versions.TABLE, prefix=f"instructions#{made['id']}#"))
        self.assertEqual([], parts.followers_of(self.storage, ME, tone))
        self.assertIn(f"Instructions#{made['id']}", {r["tombstoneKey"] for r in self.storage.query(ME, TOMBSTONES)})
        self.assertEqual({"status": "success"}, instructions.delete(self.storage, ME, made["id"]))

    def test_the_list_is_the_latest_of_each_newest_first_with_use_and_draft(self):
        old = self.create(instruction="Old.")
        new = self.create(instruction="New.")
        self.commit_draft(old["id"], {"name": "", "instruction": "Old two."}, 1)
        versions.save_draft(self.storage, ME, instructions.TYPE, new["id"], {"baseVersion": 1, "snapshot": {"name": "d"}})
        self.storage.put_item(ME, "Message", {"messageId": "m1", "conversationId": "c1", "role": "user",
                                              "instructionId": new["id"], "createdAt": "2026-12-01T00:00:00Z"})
        listed = instructions.listing(self.storage, ME)["instructions"]
        self.assertEqual([(old["id"], 2), (new["id"], 1)], [(i["id"], i["version"]) for i in listed])
        self.assertEqual((1, "2026-12-01T00:00:00Z", 1), (listed[1]["usageCount"], listed[1]["lastUsedAt"],
                                                          listed[1]["draft"]["baseVersion"]))
        self.assertEqual((0, None, None), (listed[0]["usageCount"], listed[0]["lastUsedAt"], listed[0]["draft"]))
        every = instructions.listing(self.storage, ME, every_version=True)["instructions"]
        self.assertEqual([(new["id"], 1), (old["id"], 2), (old["id"], 1)] if new["id"] < old["id"]
                         else [(old["id"], 2), (old["id"], 1), (new["id"], 1)], [(i["id"], i["version"]) for i in every])

    def test_get_version_refuses_a_bad_request_and_an_unknown_version(self):
        made = self.create(instruction="One.")
        self.assertEqual("INSTRUCTION_ID_OR_VERSION_INVALID",
                         self.refused(instructions.get_version, self.storage, ME, made["id"], "x").code)
        e = self.refused(instructions.get_version, self.storage, ME, made["id"], "9")
        self.assertEqual((404, "INSTRUCTION_VERSION_NOT_FOUND"), (e.status, e.code))


class UsageTest(unittest.TestCase):
    def setUp(self):
        self.storage = MemoryStorage()
        self.ins = instructions.create(self.storage, ME, {"instruction": "Hi."})["id"]

    def conversation(self, cid, title, used_at=None, message=True):
        self.storage.put_item(ME, "Conversation", {"conversationId": cid, "title": title})
        if message:
            self.storage.put_item(ME, "Message", {"messageId": f"{cid}-u", "conversationId": cid, "role": "user",
                                                  "instructionId": self.ins, "createdAt": used_at})

    def test_lists_the_conversations_newest_first_ones_without_a_time_last(self):
        self.conversation("c1", "Old", "2026-11-01T00:00:00Z")
        self.conversation("c2", "New", "2026-12-01T00:00:00Z")
        self.conversation("c3", "Untimed", message=False)
        self.storage.put_item(ME, instructions.USAGE_SEEN, {"convInstKey": f"c3#{self.ins}"})
        used = instructions.usage(self.storage, ME, self.ins)
        self.assertEqual({"usageCount", "lastUsedAt", "conversations", "omitted"}, set(used))
        self.assertEqual(["c2", "c1", "c3"], [c["conversationId"] for c in used["conversations"]])
        self.assertEqual((3, "2026-12-01T00:00:00Z", 0), (used["usageCount"], used["lastUsedAt"], used["omitted"]))
        self.assertEqual({"conversationId": "c2", "title": "New", "firstUsedAt": "2026-12-01T00:00:00Z"},
                         used["conversations"][0])

    def test_a_conversation_that_is_gone_is_left_out_but_still_counted(self):
        instructions.record_use(self.storage, ME, "gone", self.ins)
        self.conversation("c1", "Here", "2026-11-01T00:00:00Z")
        used = instructions.usage(self.storage, ME, self.ins)
        self.assertEqual((2, ["c1"]), (used["usageCount"], [c["conversationId"] for c in used["conversations"]]))

    def test_past_the_limit_the_newest_are_listed_and_the_rest_counted(self):
        for n in range(instructions.MAX_USAGE_CONVERSATIONS + 3):
            self.conversation(f"c{n:03d}", "T", f"2026-11-01T00:00:{n:02d}Z" if n < 60 else None)
        used = instructions.usage(self.storage, ME, self.ins)
        self.assertEqual((50, 3, 53), (len(used["conversations"]), used["omitted"], used["usageCount"]))

    def test_never_used_is_zero_and_an_unknown_instruction_is_not_found(self):
        self.assertEqual({"usageCount": 0, "lastUsedAt": None, "conversations": [], "omitted": 0},
                         instructions.usage(self.storage, ME, self.ins))
        with self.assertRaises(Refused) as caught:
            instructions.usage(self.storage, ME, "INS-nope")
        self.assertEqual((404, "INSTRUCTION_NOT_FOUND"), (caught.exception.status, caught.exception.code))

    def test_a_use_is_recorded_once_per_conversation_and_recent_goes_by_it(self):
        other = instructions.create(self.storage, ME, {"instruction": "Other."})["id"]
        self.assertTrue(instructions.record_use(self.storage, ME, "c1", self.ins))
        self.assertFalse(instructions.record_use(self.storage, ME, "c1", self.ins))
        self.storage.put_item(ME, "Message", {"messageId": "m", "conversationId": "c9", "role": "user",
                                              "instructionId": other, "createdAt": "2000-01-01T00:00:00Z"})
        self.assertEqual([self.ins, other], [i["id"] for i in instructions.recent(self.storage, ME, "5")["instructions"]])
        self.assertEqual([self.ins], [i["id"] for i in instructions.recent(self.storage, ME, "1")["instructions"]])


class TemplatesTest(unittest.TestCase):
    def test_the_templates_are_the_bundled_and_system_instructions_newest_first_read_only(self):
        storage = MemoryStorage()
        self.assertIsNotNone(templates.version())
        storage.put_item(instructions.SYSTEM, instructions.TABLE, {
            "instructionKey": instructions.row_key("INS-sys", 2), "instructionId": "INS-sys", "creator": "System",
            "name": "Analyst", "instructions": "Be an analyst.", "version": 2, "createdAt": "2026-01-02T00:00:00Z"})
        [shown] = [t for t in templates.templates(storage, ME)["instructions"] if t["id"] == "INS-sys"]
        self.assertEqual((2, "VIEW", [text("Be an analyst.")]), (shown["version"], shown["role"], shown["blocks"]))
        self.assertEqual(RESPONSE_KEYS, set(shown))
        self.assertEqual("Be an analyst.", instructions.get_version(storage, ME, "INS-sys", "2")["instruction"])
        copy = instructions.create(storage, ME, {"instruction": "Be an analyst.", "existingInstructionId": "INS-sys"})
        self.assertNotEqual("INS-sys", copy["id"])


if __name__ == "__main__":
    unittest.main()
