"""This Mac's instructions and parts move from the TypeScript Build store into
the engine's items once (items.instructions/items.parts import_build_store,
UA-612), on the fixture the real store wrote."""
import sqlite3
import unittest

from hosts.mac.tests.test_build_import import BuildImportCase, fixture_rows

TONE = "5ab12bc7-1bee-4a47-96ab-1ca2e74600e4"
REVIEWER = "7e6a469a-46ec-492f-9625-02bbe4e62f76"
CAREFUL = "d9cbbfbb-f452-4e79-a3f1-281410d87074"
HALF_DONE = "d34998a7-12db-4423-91c9-e2e2dde5045a"
PLAIN = "41166aff-e2d2-433f-94f5-6beeb082d6f7"


class InstructionImportTest(BuildImportCase):
    def write_snapshot(self):
        super().write_snapshot()
        conn = sqlite3.connect(self.snapshot)
        conn.execute("INSERT INTO build_instruction_usage VALUES ('local', ?, 'conv-1', '2026-12-22T13:00:00.000Z')",
                     (PLAIN,))
        conn.execute("INSERT INTO build_part_drafts VALUES (?, 'local', ?, '2026-12-22T14:00:00.000Z')",
                     (TONE, '{"baseVersion":1,"rev":2,"snapshot":{"name":"Tone","text":"Be kinder."},"restoredFrom":null}'))
        conn.commit()
        conn.close()

    def test_instructions_parts_followers_drafts_and_usage_keep_their_ids_and_versions(self):
        counts = self.run_import()
        self.assertEqual((1, 3), (counts["parts"], counts["instructions"]))
        from items import instructions, parts, versions

        part = parts.get(self.store, "local", TONE)
        self.assertEqual((1, "Tone", "Be brief and kind.", "OWNER", "local"),
                         (part["version"], part["name"], part["text"], part["role"], part["creatorId"]))
        [v1] = versions.history(self.store, "local", parts.TYPE, TONE)["versions"]
        self.assertEqual(("CREATED", "This Mac"), (v1["reason"], v1["authorName"]))
        draft = versions.draft(self.store, "local", parts.TYPE, TONE)
        self.assertEqual((2, 1, {"name": "Tone", "text": "Be kinder."}),
                         (draft["draft"]["rev"], draft["draft"]["baseVersion"], draft["snapshot"]))

        listed = {i["id"]: i for i in instructions.listing(self.store, "local")["instructions"]}
        self.assertEqual({REVIEWER, CAREFUL, HALF_DONE, PLAIN}, set(listed))
        self.assertEqual((0, "Half done"), (listed[HALF_DONE]["version"], listed[HALF_DONE]["name"]))
        reviewer = listed[REVIEWER]
        self.assertEqual(("Reviewer", 1, "Review the diff.\n\nBe brief and kind."),
                         (reviewer["name"], reviewer["version"], reviewer["instruction"]))
        self.assertEqual([TONE], [p["partId"] for p in reviewer["parts"]])
        self.assertEqual((1, "2026-12-22T13:00:00.000Z"), (listed[PLAIN]["usageCount"], listed[PLAIN]["lastUsedAt"]))
        self.assertEqual("Answer in French.", self.store.instruction_text(PLAIN, None))
        self.assertEqual("CREATED", versions.history(self.store, "local", instructions.TYPE, REVIEWER)["versions"][0]["reason"])

        follows = parts.followers(self.store, "local", TONE)["followers"]
        self.assertEqual([(REVIEWER, "latest"), (CAREFUL, "latest")], [(f["instructionId"], f["mode"]) for f in follows])

    def test_an_imported_parts_commit_rerenders_its_imported_followers(self):
        self.run_import()
        from items import instructions, versions

        self.assertEqual({"version": 2}, versions.commit_draft(self.store, "local", "parts", TONE, {"rev": 2}))
        self.assertEqual("Review the diff.\n\nBe kinder.", self.store.instruction_text(REVIEWER, None))
        self.assertEqual("Review the diff carefully.\n\nBe kinder.", self.store.instruction_text(CAREFUL, None))
        self.assertEqual(2, instructions.latest_row(self.store, "local", REVIEWER)["version"])

    def test_a_row_the_engine_already_has_is_never_overwritten(self):
        from items import instructions

        self.store.put_item("local", instructions.TABLE, {"instructionKey": instructions.row_key(PLAIN, 1),
                                                          "instructionId": PLAIN, "creator": "local", "name": "Kept",
                                                          "instructions": "Here.", "version": 1})
        self.run_import()
        self.assertEqual("Kept", instructions.latest_row(self.store, "local", PLAIN)["name"])
        self.assertEqual(len(fixture_rows("build_instructions")), 4)


if __name__ == "__main__":
    unittest.main()
