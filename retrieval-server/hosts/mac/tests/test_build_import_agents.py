"""This Mac's Build store agents, their versions and drafts into the engine's
rows, once (items.agents.import_build_store)."""
import json
import sqlite3

from hosts.mac.tests.test_build_import import BuildImportCase, fixture_rows

AGENT_ID = "8566c4ec-16c4-4ce6-bb6e-d1aae1e4becd"


class BuildImportAgentsTest(BuildImportCase):
    def add_rows(self):
        conn = sqlite3.connect(self.snapshot)
        snapshot = json.loads(fixture_rows("build_agent_versions")[-1]["spec_json"])["snapshot"]
        conn.execute("INSERT INTO build_agent_drafts VALUES (?, 'local', ?, '2026-12-24T07:00:00.000Z')",
                     (AGENT_ID, json.dumps({"baseVersion": 2, "rev": 3, "restoredFrom": 1,
                                            "snapshot": {**snapshot, "name": "Fix the build, v3"}})))
        conn.execute("INSERT INTO build_agents VALUES ('gone-1', 'local', '{}', 'local', '2026-12-01T00:00:00Z',"
                     " '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z', 1)")
        conn.commit()
        conn.close()

    def test_an_agent_keeps_its_id_partition_versions_and_draft(self):
        from items import agents, versions

        self.add_rows()
        counts = self.run_import()
        self.assertEqual(counts["agents"], 4)
        agent = agents.get_agent(self.store, "local", AGENT_ID)
        self.assertEqual((agent["name"], agent["version"], agent["category"], agent["isSystem"]),
                         ("Fix the build, v2", 2, "CODE", False))
        self.assertEqual(agent["nodes"][0]["nodeId"], "NOD5EE8EADDA29C")
        history = versions.history(self.store, "local", "agents", AGENT_ID)
        self.assertEqual([(v["version"], v["reason"], v["authorName"]) for v in history["versions"]],
                         [(2, "COMMITTED", "This Mac"), (1, "CREATED", "This Mac")])
        self.assertEqual((history["draft"]["rev"], history["draft"]["baseVersion"], history["draft"]["restoredFrom"]),
                         (3, 2, 1))
        draft = versions.draft(self.store, "local", "agents", AGENT_ID)
        self.assertEqual(draft["snapshot"]["name"], "Fix the build, v3")
        self.assertIsNotNone(self.store.get_item("local", "ItemTombstones", {"tombstoneKey": "CustomerGraphs#gone-1"}))
        from ports import partition

        with partition.use("local"):
            record, nodes = self.store.graph_by_id(AGENT_ID)
        self.assertEqual((record["entryPoint"], nodes[0]["nodeType"]), ("NOD5EE8EADDA29C", "CODING_AGENT"))

    def test_a_row_the_engine_already_has_stays(self):
        from items import agents

        self.store.put_item("local", agents.TABLE, {"graphId": AGENT_ID, "name": "Mine", "nodeIds": [], "nodes": [],
                                                    "entryPoint": "x", "edges": "{}", "latestVersion": 9})
        self.run_import()
        self.assertEqual(self.store.get_item("local", agents.TABLE, {"graphId": AGENT_ID})["name"], "Mine")
