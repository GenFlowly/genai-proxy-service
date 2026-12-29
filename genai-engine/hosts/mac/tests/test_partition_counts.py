"""What a partition holds, as the attach offer counts it (UA-630): by each
kind's listing rules, over the sidecar's storage alone."""
import os
import shutil
import tempfile
import unittest


class PartitionCountsTest(unittest.TestCase):
    def setUp(self):
        from hosts.mac import db, use_mac_bindings
        from hosts.mac.storage import SqliteStorage

        use_mac_bindings()
        self.dir = tempfile.mkdtemp(prefix="engc")
        self.addCleanup(shutil.rmtree, self.dir, True)
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database)

    def test_an_empty_partition_counts_nothing(self):
        from hosts.mac import partitions

        self.assertEqual(partitions.counts(self.store, "local"),
                         {"conversations": 0, "projects": 0, "agents": 0, "instructions": 0, "parts": 0, "connectors": 0, "jobs": 0})

    def test_live_rows_count_once_each_by_the_listing_rules(self):
        from hosts.mac import partitions

        put = self.store.put_item
        put("local", "Conversation", {"conversationId": "c1", "space": "chat"})
        put("local", "Conversation", {"conversationId": "c2", "space": "build"})
        put("local", "Conversation", {"conversationId": "c3", "archivedAt": "2026-01-01T00:00:00Z"})
        put("local", "CustomerProjects", {"projectId": "p1", "name": "Site"})
        put("local", "CustomerGraphs", {"graphId": "g1", "name": "Mine"})
        put("local", "CustomerGraphs", {"graphId": "g2", "name": "Gone", "deletedAt": "2026-01-01T00:00:00Z"})
        put("local", "Instructions", {"instructionKey": "i1#0000000001", "instructionId": "i1", "version": 1})
        put("local", "Instructions", {"instructionKey": "i1#0000000002", "instructionId": "i1", "version": 2})
        put("local", "Instructions", {"instructionKey": "i2#0000000001", "instructionId": "i2", "version": 1})
        put("local", "Parts", {"partKey": "p1#0000000001", "partId": "p1", "version": 1, "creator": "local"})
        put("local", "Parts", {"partKey": "p1#0000000002", "partId": "p1", "version": 2, "creator": "local"})
        put("local", "Parts", {"partKey": "p2#0000000001", "partId": "p2", "version": 1, "creator": "someone", "role": "VIEW"})
        put("local", "CustomerTools", {"toolId": "t1", "name": "github", "provider": "mcp", "originRef": "https://mcp.example.com"})
        put("local", "CustomerTools", {"toolId": "t2", "name": "pets_list", "origin": "openapi", "originRef": "https://api.example.com/spec.json"})
        put("local", "CustomerTools", {"toolId": "t3", "name": "pets_get", "origin": "openapi", "originRef": "https://api.example.com/spec.json"})
        put("local", "CustomerLocalMcpServers", {"serverId": "files", "name": "Files", "command": "/bin/echo"})
        put("cust-1", "Conversation", {"conversationId": "c9"})

        self.assertEqual(partitions.counts(self.store, "local"),
                         {"conversations": 2, "projects": 1, "agents": 1, "instructions": 2, "parts": 1, "connectors": 3, "jobs": 0})
        self.assertEqual(partitions.counts(self.store, "cust-1")["conversations"], 1)
