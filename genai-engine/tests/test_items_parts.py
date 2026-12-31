"""Parts (engine/items/parts.py, UA-612) against the storage port in memory.
The cases are the proxy's PartVersionsTest and PartRoutesTest on one
partition.

Run with `python -m unittest tests.test_items_parts`.
"""
import uuid
import unittest

from items import instructions, parts, versions
from items.common import TOMBSTONES, Refused
from tests.items_support import MemoryStorage

ME = "local"
PART_KEYS = {"id", "version", "name", "text", "role", "creatorId", "creatorName", "visibility", "createdAt",
             "updatedAt", "draft"}


class PartsTest(unittest.TestCase):
    def setUp(self):
        self.storage = MemoryStorage()

    def refused(self, fn, *args, **kwargs) -> Refused:
        with self.assertRaises(Refused) as caught:
            fn(*args, **kwargs)
        return caught.exception

    def create(self, name="Tone", text="Be kind.", **extra):
        return parts.create(self.storage, ME, {"name": name, "text": text, **extra})

    def commit(self, part_id, name, text, base):
        saved = versions.save_draft(self.storage, ME, parts.TYPE, part_id,
                                    {"baseVersion": base, "snapshot": {"name": name, "text": text}})
        return versions.commit_draft(self.storage, ME, parts.TYPE, part_id, {"rev": saved["draft"]["rev"]})

    def test_a_new_part_gets_a_prt_id_v1_and_its_created_version(self):
        made = self.create(name="  Tone ", fromInstructionId="INS-1")
        self.assertEqual(uuid.UUID(made["id"]).version, 4)
        self.assertEqual(PART_KEYS, set(made))
        self.assertEqual((1, "Tone", "OWNER", ME, "private", None), (made["version"], made["name"], made["role"],
                                                                     made["creatorId"], made["visibility"], made["draft"]))
        [v1] = versions.history(self.storage, ME, parts.TYPE, made["id"])["versions"]
        self.assertEqual(("CREATED", {"fromInstruction": "INS-1"}), (v1["reason"], v1["details"]))

    def test_a_part_needs_a_name_of_at_most_200_characters_and_some_text(self):
        self.assertEqual("PART_NAME_BLANK", self.refused(self.create, name=" ").code)
        e = self.refused(self.create, name="x" * 201)
        self.assertEqual(("PART_NAME_TOO_LONG", {"max": "200"}), (e.code, e.params))
        self.assertEqual("PART_TEXT_BLANK", self.refused(self.create, text="\n").code)
        self.assertEqual("INVALID_REQUEST_FORMAT", self.refused(parts.create, self.storage, ME, {"name": "x"}).code)

    def test_a_draft_commits_as_the_next_row_and_both_versions_stay_readable(self):
        made = self.create()
        self.assertEqual({"version": 2}, self.commit(made["id"], "Tone", "Be very kind.", 1))
        self.assertEqual((2, "Be very kind."), (parts.get(self.storage, ME, made["id"])["version"],
                                                parts.get(self.storage, ME, made["id"])["text"]))
        old = parts.get_version(self.storage, ME, made["id"], "1")
        self.assertEqual((1, "Be kind.", "OWNER"), (old["version"], old["text"], old["role"]))
        self.assertEqual("PART_NOT_FOUND", self.refused(parts.get_version, self.storage, ME, made["id"], "7").code)
        self.assertEqual("MISSING_PARAMETER", self.refused(parts.get_version, self.storage, ME, made["id"], None).code)

    def test_blank_text_and_an_over_long_name_cant_be_committed(self):
        made = self.create()
        self.assertEqual("PART_TEXT_BLANK", self.refused(self.commit, made["id"], "Tone", " ", 1).code)
        e = self.refused(versions.save_draft, self.storage, ME, parts.TYPE, made["id"],
                         {"baseVersion": 1, "snapshot": {"name": "x" * 201, "text": "t"}})
        self.assertEqual("PART_NAME_TOO_LONG", e.code)

    def test_each_draft_from_before_the_latest_commit_is_refused(self):
        made = self.create()
        self.commit(made["id"], "Tone", "Two.", 1)
        e = self.refused(self.commit, made["id"], "Tone", "Stale.", 1)
        self.assertEqual("VERSION_CHANGED_SINCE_DRAFT", e.code)

    def test_a_viewer_reads_it_but_cant_draft_and_a_stranger_cant_see_it(self):
        self.storage.put_item(ME, parts.TABLE, {"partKey": parts.row_key("PRT-theirs", 2), "partId": "PRT-theirs",
                                                "version": 2, "creator": "other", "role": "VIEW", "name": "Theirs",
                                                "text": "Hi.", "visibility": "shared", "creatorName": "Ana"})
        shown = parts.get(self.storage, ME, "PRT-theirs")
        self.assertEqual(("VIEW", "shared", "Ana", "other"), (shown["role"], shown["visibility"], shown["creatorName"],
                                                              shown["creatorId"]))
        self.assertEqual("VERSION_NOT_EDITABLE", self.refused(self.commit, "PRT-theirs", "x", "y", 2).code)
        self.assertEqual(404, self.refused(parts.get, self.storage, "stranger", "PRT-theirs").status)
        self.assertEqual("PART_DELETE_FORBIDDEN", self.refused(parts.delete, self.storage, ME, "PRT-theirs").code)
        self.assertEqual([], parts.listing(self.storage, ME)["parts"])

    def test_the_list_is_mine_newest_first_with_drafts_and_pages_with_its_cursor(self):
        first = self.create(name="First")
        second = self.create(name="Second")
        for made, stamp in ((first, "2000-01-01T00:00:00Z"), (second, "2001-01-01T00:00:00Z")):
            self.storage.update_item(ME, parts.TABLE, {"partKey": parts.row_key(made["id"], 1)}, {"updatedAt": stamp})
        started = parts.start_draft(self.storage, ME, {"name": "New"})
        versions.save_draft(self.storage, ME, parts.TYPE, first["id"],
                            {"baseVersion": 1, "snapshot": {"name": "First", "text": "edit"}})
        page = parts.listing(self.storage, ME, limit="2")
        self.assertEqual([started["id"], second["id"]], [p["id"] for p in page["parts"]])
        self.assertEqual("2", page["nextCursor"])
        self.assertEqual((0, "New", {"baseVersion", "updatedAt"}),
                         (page["parts"][0]["version"], page["parts"][0]["name"], set(page["parts"][0]["draft"])))
        self.assertEqual(PART_KEYS, set(page["parts"][0]))
        rest = parts.listing(self.storage, ME, limit="2", cursor=page["nextCursor"])
        self.assertEqual(([first["id"]], None), ([p["id"] for p in rest["parts"]], rest["nextCursor"]))
        self.assertEqual(1, rest["parts"][0]["draft"]["baseVersion"])
        self.assertEqual("INVALID_REQUEST", self.refused(parts.listing, self.storage, ME, cursor="x").code)

    def test_an_unknown_scope_is_refused_and_the_clouds_lists_are_left_to_the_app(self):
        e = self.refused(parts.listing, self.storage, ME, scope="everything")
        self.assertEqual((400, "PART_SCOPE_UNKNOWN", {"scope": "everything"}), (e.status, e.code, e.params))
        self.assertEqual((404, "ENGINE_ROUTE_UNKNOWN"), (lambda r: (r.status, r.code))(
            self.refused(parts.listing, self.storage, ME, scope="library")))
        self.assertEqual([], parts.listing(self.storage, ME, scope="MINE")["parts"])

    def test_a_new_part_is_its_authors_draft_alone_until_its_first_commit(self):
        started = parts.start_draft(self.storage, ME, {"name": "New"})
        self.assertEqual(404, self.refused(parts.get, self.storage, ME, started["id"]).status)
        rev = versions.draft(self.storage, ME, parts.TYPE, started["id"])["draft"]["rev"]
        e = self.refused(versions.commit_draft, self.storage, ME, parts.TYPE, started["id"], {"rev": rev})
        self.assertEqual("PART_TEXT_BLANK", e.code)
        saved = versions.save_draft(self.storage, ME, parts.TYPE, started["id"],
                                    {"baseVersion": 0, "rev": rev, "snapshot": {"name": "New", "text": "Body."}})
        self.assertEqual({"version": 1}, versions.commit_draft(self.storage, ME, parts.TYPE, started["id"],
                                                               {"rev": saved["draft"]["rev"]}))
        self.assertEqual("CREATED", versions.history(self.storage, ME, parts.TYPE, started["id"])["versions"][0]["reason"])

    def test_discarding_a_new_parts_draft_deletes_it(self):
        started = parts.start_draft(self.storage, ME, {})
        rev = versions.draft(self.storage, ME, parts.TYPE, started["id"])["draft"]["rev"]
        versions.discard_draft(self.storage, ME, parts.TYPE, started["id"], str(rev))
        self.assertEqual([], parts.listing(self.storage, ME)["parts"])

    def test_its_creator_deletes_every_version_draft_and_followers_row(self):
        made = self.create()
        self.commit(made["id"], "Tone", "Two.", 1)
        versions.save_draft(self.storage, ME, parts.TYPE, made["id"],
                            {"baseVersion": 2, "snapshot": {"name": "Tone", "text": "draft"}})
        parts.delete(self.storage, ME, made["id"])
        self.assertEqual([], parts.rows_of(self.storage, ME, made["id"]))
        self.assertEqual([], self.storage.query(ME, versions.TABLE, prefix=f"parts#{made['id']}#"))
        self.assertIn(f"Parts#{made['id']}", {r["tombstoneKey"] for r in self.storage.query(ME, TOMBSTONES)})
        self.assertEqual(404, self.refused(parts.delete, self.storage, ME, made["id"]).status)

    def test_followers_name_the_instructions_that_place_it_and_how(self):
        made = self.create()
        follows = instructions.create(self.storage, ME, {"instructionName": "Follows", "blocks": [
            {"type": "part", "partId": made["id"]}]})
        pins = instructions.create(self.storage, ME, {"instructionName": "Pins", "blocks": [
            {"type": "part", "partId": made["id"], "version": 1}]})
        answer = parts.followers(self.storage, ME, made["id"])
        self.assertEqual({"followers": [
            {"instructionId": follows["id"], "name": "Follows", "mode": "latest", "pinnedVersion": None},
            {"instructionId": pins["id"], "name": "Pins", "mode": "pinned", "pinnedVersion": 1}],
            "hidden": 0, "failed": []}, answer)
        self.assertEqual(404, self.refused(parts.followers, self.storage, ME, "PRT-nope").status)


if __name__ == "__main__":
    unittest.main()
