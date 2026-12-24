"""The Mac app's Build store into the engine's items, once (build_import.py),
on a fixture the TypeScript BuildStore wrote (fixtures/build_store_v5.sql)."""
import json
import os
import shutil
import sqlite3
import tempfile
import unittest

FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "build_store_v5.sql")


def fixture_rows(table: str) -> list[dict]:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    with open(FIXTURE) as f:
        conn.executescript(f.read())
    return [dict(r) for r in conn.execute(f"SELECT * FROM {table}")]


class BuildImportCase(unittest.TestCase):
    """A fresh engine.sqlite and the fixture copied where the app puts it."""

    def setUp(self):
        from hosts.mac import build_import, db, use_mac_bindings
        from hosts.mac.storage import SqliteStorage

        use_mac_bindings()
        self.dir = tempfile.mkdtemp(prefix="engb")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database)
        self.snapshot = build_import.snapshot_path(self.dir)
        self.write_snapshot()

    def write_snapshot(self):
        os.makedirs(os.path.dirname(self.snapshot), exist_ok=True)
        conn = sqlite3.connect(self.snapshot)
        with open(FIXTURE) as f:
            conn.executescript(f.read())
        conn.close()

    def run_import(self):
        from hosts.mac import build_import

        return build_import.run(self.database, self.store, self.snapshot)


class BuildImportTest(BuildImportCase):
    def test_conversations_messages_and_projects_keep_their_ids_partitions_and_space(self):
        counts = self.run_import()
        self.assertEqual((counts["projects"], counts["conversations"], counts["messages"]), (1, 3, 6))
        from items import conversations, projects

        source = {r["title"]: r for r in fixture_rows("build_conversations")}
        fixed = source["Fix the build"]
        listed = conversations.listing(self.store, "local", space="build")["conversations"]
        self.assertEqual({c["conversationId"] for c in listed},
                         {fixed["id"], source[None]["id"]})
        row = next(c for c in listed if c["conversationId"] == fixed["id"])
        self.assertEqual((row["title"], row["projectName"], row["space"], row["vendors"]),
                         ("Fix the build", "Engine work", "build", ["codex"]))
        self.assertTrue(row["pinnedAt"])
        self.assertEqual(conversations.pinned(self.store, "local", space="build")["conversations"][0]["conversationId"],
                         fixed["id"])
        history = conversations.history(self.store, "local", fixed["id"])
        pairs = history["promptAndResponseList"]
        self.assertEqual([p["prompt"]["prompt"] for p in pairs], ["Fix the build please", "And the tests?"])
        self.assertEqual(pairs[0]["prompt"]["instructionId"], "ins-x")
        self.assertEqual(pairs[0]["responses"][0]["text"], "Done: the import was missing.")
        self.assertEqual(pairs[0]["responses"][0]["activity"][0]["type"], "step.start")
        self.assertEqual(pairs[1]["responses"][0]["error"]["code"], "CODING_AGENT_DISCONNECTED")
        source_messages = {m["id"]: m for m in fixture_rows("build_messages")}
        for message in self.store.conversation_messages("local", fixed["id"]):
            self.assertEqual(message["previousMessageId"], source_messages[message["messageId"]]["previous_message_id"] or "")
        self.assertEqual(projects.listing(self.store, "local", space="build")["projects"][0]["name"], "Engine work")
        their = conversations.listing(self.store, "cus_1", space="build")["conversations"]
        self.assertEqual([c["title"] for c in their], ["Signed-in Build chat"])

    def test_deleted_rows_become_tombstones_and_their_messages_stay_out(self):
        self.run_import()
        deleted = next(r for r in fixture_rows("build_conversations") if r["deleted_at"])
        from items import common, conversations

        self.assertIsNone(conversations.get(self.store, "local", deleted["id"]))
        self.assertEqual(self.store.conversation_messages("local", deleted["id"]), [])
        stones = {(s["table"], s["itemId"]) for s in self.store.query("local", common.TOMBSTONES)}
        self.assertIn(("Conversation", deleted["id"]), stones)
        old_project = next(r for r in fixture_rows("build_projects") if r["deleted_at"])
        self.assertIn(("CustomerProjects", old_project["id"]), stones)

    def test_it_runs_once_and_removes_the_copy(self):
        self.assertIsNotNone(self.run_import())
        self.assertFalse(os.path.exists(self.snapshot))
        self.write_snapshot()
        self.assertIsNone(self.run_import())
        self.assertTrue(os.path.exists(self.snapshot))

    def test_a_row_the_engine_already_has_is_never_overwritten(self):
        fixed = next(r for r in fixture_rows("build_conversations") if r["title"] == "Fix the build")
        self.store.put_item("local", "Conversation", {"conversationId": fixed["id"], "title": "Renamed here"})
        self.run_import()
        self.assertEqual(self.store.get_item("local", "Conversation", {"conversationId": fixed["id"]})["title"],
                         "Renamed here")

    def test_a_failed_step_writes_nothing_and_leaves_it_for_the_next_launch(self):
        from hosts.mac import build_import

        def broken(src, storage):
            raise RuntimeError("boom")

        steps = list(build_import.STEPS)
        build_import.STEPS.append(("broken", broken))
        self.addCleanup(lambda: build_import.STEPS.__setitem__(slice(None), steps))
        with self.assertRaises(RuntimeError):
            self.run_import()
        self.assertEqual(self.store.query("local", "Conversation"), [])
        self.assertIsNone(self.database.meta(build_import.IMPORTED_KEY))
        build_import.STEPS[:] = steps
        self.assertIsNotNone(self.run_import())

    def test_no_copy_is_nothing_to_do(self):
        os.remove(self.snapshot)
        self.assertIsNone(self.run_import())

    def test_message_rows_are_the_turns_shape(self):
        self.run_import()
        rows = self.store.query("local", "Message")
        reply = next(r for r in rows if r["text"] == "Done: the import was missing.")
        self.assertEqual(reply["aiConfig"], [{"aiVendor": "codex", "model": "gpt-5-codex"}])
        self.assertEqual(json.loads(reply["activityJson"])[1]["type"], "step.end")
        self.assertEqual((reply["customerId"], reply["role"], reply["client"]), ("local", "assistant", "MAC_APP"))


if __name__ == "__main__":
    unittest.main()


class BuildImportSettingsTest(BuildImportCase):
    def test_servers_connectors_and_preferences_come_in_as_the_engine_keeps_them(self):
        counts = self.run_import()
        self.assertEqual((counts["local_mcp_servers"], counts["coding_preferences"]), (1, 2))
        from items import coding_preferences, connectors, mcp_servers

        [server] = mcp_servers.listing(self.store, "local")["servers"]
        source = fixture_rows("build_local_mcp_servers")[0]
        self.assertEqual((server["id"], server["name"], server["secretNames"], server["tools"][0]["name"]),
                         (source["id"], "files", ["GITHUB_TOKEN"], "read_file"))
        listed = {c["id"]: c for c in connectors.listing(self.store, "local")["connectors"]}
        self.assertEqual((listed["conn-1"]["kind"], listed["conn-1"]["toolCount"], listed["conn-1"]["credentialRef"]),
                         ("mcp", 1, "linear_key"))
        self.assertEqual(json.loads(self.store.get_item("local", "CustomerTools", {"toolId": "conn-1"})["request"])["headers"],
                         {"Authorization": "Bearer {{credential.linear_key}}"})
        self.assertIn(server["id"], listed)
        self.assertEqual(self.store.get_item("local", "CustomerTools", {"toolId": "getPet"})["origin"], "openapi")
        fixed = next(r for r in fixture_rows("build_conversations") if r["title"] == "Fix the build")
        resolved = coding_preferences.resolve(self.store, "local", fixed["id"], None, False)
        self.assertEqual((resolved["level"], resolved["source"]), ("edit", "chat"))
